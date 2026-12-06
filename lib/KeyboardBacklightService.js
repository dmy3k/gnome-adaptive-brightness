import GLib from 'gi://GLib';
import { KeyboardBacklightDbus } from './KeyboardBacklightDbus.js';
import { IdleMonitorShell } from './IdleMonitorShell.js';

/**
 * Service layer for managing keyboard backlight with idle detection
 * Handles the coordination between keyboard backlight hardware and idle monitoring
 *
 * Business Logic:
 * - Set backlight to configured level for each brightness bucket
 * - Monitor for user idle state when backlight is on
 * - Disable backlight when user goes idle (only if auto-enabled)
 * - Re-enable backlight when user becomes active in enabled buckets
 */
export class KeyboardBacklightService {
  constructor(settings) {
    this._settings = settings;
    this._dbus = new KeyboardBacklightDbus();
    // In-process, uninhibitable: an idle inhibitor (Caffeine, a video) keeps the screen on, not the keyboard backlight
    this._idleMonitor = new IdleMonitorShell();
    this._isInLowLight = false;
    this._currentBacklightLevel = 0; // Track target backlight level for current bucket
    this._userIsIdle = false; // Track whether user is currently idle
    this._settingsSignalId = null;
    this._monitoringSessionId = 0; // Track monitoring sessions to ignore stale callbacks
    this._startingMonitoring = false; // startMonitoring() is in progress
    this._backlightLevels = null;
    this._lastRequest = null; // Last bucket or display-inactive request, replayed when gsd-power appears
  }

  _getBacklightLevels() {
    const levelsVariant = this._settings.get_value('keyboard-backlight-levels');
    const levels = [];

    for (let i = 0; i < levelsVariant.n_children(); i++) {
      levels.push(levelsVariant.get_child_value(i).get_uint32());
    }

    return levels;
  }

  // One-time recovery: an earlier prefs bug could write GTK_INVALID_LIST_POSITION
  // (0xFFFFFFFF) into keyboard-backlight-levels during window close. Replace any
  // such sentinels with the schema's default for that index (or 0 past its length)
  // and persist. Idempotent — no-op once gsettings is clean.
  _migrateCorruptedLevels() {
    if (!this._backlightLevels?.some((l) => l === 0xffffffff)) return;

    const defaultVariant = this._settings.get_default_value('keyboard-backlight-levels');
    const defaults = [];
    for (let i = 0; i < defaultVariant.n_children(); i++) {
      defaults.push(defaultVariant.get_child_value(i).get_uint32());
    }

    const cleaned = this._backlightLevels.map((l, i) =>
      l === 0xffffffff ? (defaults[i] ?? 0) : l
    );

    this._backlightLevels = cleaned;
    this._settings.set_value('keyboard-backlight-levels', new GLib.Variant('au', cleaned));
  }

  /**
   * Initialize the service
   * @returns {Promise<boolean>} True if keyboard backlight is available
   */
  async start() {
    try {
      await this._dbus.connect();
      // At login the Shell can enable extensions before gsd-power owns its bus name, so Steps can still be unknown
      // here. Set everything up anyway and replay the last request once gsd-power publishes its keyboard.
      this._dbus.onStepsChanged = () => {
        if (this._dbus.Steps >= 2) {
          this._lastRequest?.().catch((e) => console.error(e));
        }
      };

      await this._idleMonitor.connect();

      // Listen for settings changes
      this._settingsSignalId = this._settings.connect(
        'changed',
        this._onSettingsChanged.bind(this)
      );

      this._backlightLevels = this._getBacklightLevels();
      this._migrateCorruptedLevels();

      return this._dbus.Steps >= 2;
    } catch (error) {
      console.error('[KeyboardBacklightService] Failed to start:', error);
      // Clean up partial state on error
      this._dbus.destroy();
      this._idleMonitor.destroy();
      if (this._settingsSignalId) {
        this._settings.disconnect(this._settingsSignalId);
        this._settingsSignalId = null;
      }
      return false;
    }
  }

  /**
   * Update keyboard backlight based on current ambient light conditions
   * @param {number} currentBucketIndex - Current bucket index
   * @returns {Promise<void>}
   */
  async updateForBrightnessBucket(currentBucketIndex) {
    this._currentBucket = currentBucketIndex;
    this._lastRequest = () => this.updateForBrightnessBucket(currentBucketIndex);
    if (this._dbus.Steps < 2) {
      return;
    }

    // Get the configured backlight level for this bucket
    const targetLevel = this._backlightLevels?.[currentBucketIndex] ?? 0;
    this._currentBacklightLevel = targetLevel;
    this._isInLowLight = targetLevel > 0;

    if (this._isInLowLight) {
      // Enable backlight at specified level ONLY if user is not idle
      if (!this._userIsIdle) {
        await this._setBacklight(targetLevel);
      }
    } else {
      // Disable backlight - always disable regardless of idle state
      await this._disableBacklight();
    }
  }

  /**
   * Handle display state changes (active/inactive)
   * Turns off keyboard backlight when display is dimmed or off
   * @returns {Promise<void>}
   */
  async handleDisplayInactive() {
    this._lastRequest = () => this.handleDisplayInactive();
    if (this._dbus.Steps < 2) {
      return;
    }

    await this._disableBacklight();
  }

  /**
   * Set keyboard backlight to a specific level and start monitoring for idle state
   * @private
   */
  async _setBacklight(level) {
    try {
      this._dbus.BrightnessLevel = level;
      await this._startIdleMonitoring();
    } catch (error) {
      console.error('[KeyboardBacklightService] Error setting backlight:', error);
    }
  }

  /**
   * Disable keyboard backlight and stop idle monitoring
   * @private
   */
  async _disableBacklight() {
    try {
      this._dbus.BrightnessLevel = 0;
      await this._stopIdleMonitoring();
      // Reset idle state when disabling - ensures clean state
      this._userIsIdle = false;
    } catch (error) {
      console.error('[KeyboardBacklightService] Error disabling backlight:', error);
    }
  }

  /**
   * Start monitoring for user idle state
   * @private
   */
  async _startIdleMonitoring() {
    // Already monitoring (or about to be): keep the current session. Bumping the session ID here
    // would orphan the registered callback and drop every idle/active notification.
    if (this._idleMonitor.isMonitoring || this._startingMonitoring) {
      return;
    }

    // New session: invalidates any pending callbacks from previous sessions
    const sessionId = ++this._monitoringSessionId;
    this._startingMonitoring = true;

    try {
      const idleTimeout = this._settings.get_uint('keyboard-idle-timeout') * 1000;

      await this._idleMonitor.startMonitoring(idleTimeout, async (isIdle) => {
        // Ignore callbacks from old monitoring sessions
        if (sessionId !== this._monitoringSessionId) {
          return;
        }

        try {
          if (isIdle) {
            await this._handleIdle();
          } else {
            await this._handleActive();
          }
        } catch (error) {
          console.error('[KeyboardBacklightService] Error in idle/active handler:', error);
          // Reset to clean state on error to prevent stuck watches
          this._stopIdleMonitoring().catch(() => { });
        }
      });
    } catch (error) {
      console.error('[KeyboardBacklightService] Error starting idle monitoring:', error);
    } finally {
      this._startingMonitoring = false;
    }
  }

  /**
   * Handle user becoming idle - turn off backlight
   * Note: the idle monitor will automatically add active watch
   * @private
   */
  async _handleIdle() {
    this._userIsIdle = true;

    try {
      if (this._dbus.Steps >= 2) {
        this._dbus.BrightnessLevel = 0;
      }
    } catch (error) {
      console.error('[KeyboardBacklightService] Error handling idle state:', error);
    }
  }

  /**
   * Handle user becoming active after being idle
   * Called by the idle monitor when user activity is detected
   * @private
   */
  async _handleActive() {
    this._userIsIdle = false;

    try {
      // Re-enable backlight at configured level if still in low light conditions
      if (this._isInLowLight && this._idleMonitor.isMonitoring) {
        this._dbus.BrightnessLevel = this._currentBacklightLevel;
        // The idle watch stays armed: Mutter re-arms it after each activity
        // Monitoring continues automatically
      } else {
        // User came back but it's no longer dark, or monitoring was stopped externally
        // Stop monitoring to clean up any remaining watches
        await this._stopIdleMonitoring();
      }
    } catch (error) {
      console.error('[KeyboardBacklightService] Error handling active state:', error);
      // On error, attempt cleanup
      this._stopIdleMonitoring().catch(() => { });
    }
  }

  /**
   * Stop idle monitoring
   * @private
   */
  async _stopIdleMonitoring() {
    try {
      await this._idleMonitor.stopMonitoring();
    } catch (error) {
      console.error('[KeyboardBacklightService] Error stopping idle monitoring:', error);
    }
  }

  /**
   * Handle settings changes
   * @param {Gio.Settings} settings - Settings object
   * @param {string} key - The key that changed
   * @private
   */
  async _onSettingsChanged(settings, key) {
    if (key === 'keyboard-idle-timeout') {
      if (this._idleMonitor.isMonitoring) {
        // Stop current monitoring
        await this._stopIdleMonitoring();
        // Restart with new timeout if backlight is still enabled
        if (this._isInLowLight) {
          await this._startIdleMonitoring();
        }
      }
    } else if (key === 'keyboard-backlight-levels') {
      this._backlightLevels = this._getBacklightLevels();
      this.updateForBrightnessBucket(this._currentBucket);
    }
  }

  async destroy() {
    if (this._settingsSignalId) {
      this._settings.disconnect(this._settingsSignalId);
      this._settingsSignalId = null;
    }

    this._lastRequest = null;
    await this._stopIdleMonitoring();
    this._idleMonitor.destroy();
    this._dbus.destroy();

    this._backlightLevels = null;
    this._currentBucket = null;
  }
}
