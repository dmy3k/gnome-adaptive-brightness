import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import GLib from 'gi://GLib';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';
import { NotificationService } from './lib/NotificationService.js';
import { DisplayBrightnessService } from './lib/DisplayBrightnessService.js';
import { SensorProxyService } from './lib/SensorProxyService.js';
import { BucketMapper } from './lib/BucketMapper.js';
import { KeyboardBacklightService } from './lib/KeyboardBacklightService.js';
import { VideoPlaybackMonitor } from './lib/VideoPlaybackMonitor.js';

// Safety net: a manual-adjustment pause is only resumed when the user dismisses
// its notification, which is non-transient and can sit unnoticed in the
// notification list forever. Auto-resume after this long so the extension
// can't stay silently inert indefinitely.
const MANUAL_PAUSE_AUTO_RESUME_SEC = 15 * 60;

export default class AdaptiveBrightnessExtension extends Extension {
  enable() {
    this.settings = this.getSettings();

    // Guards against a stale startup completion wiring handlers after a
    // disable() (or disable() + re-enable()) happened while the service
    // promises were still pending.
    this._generation = (this._generation ?? 0) + 1;
    const generation = this._generation;

    const buckets = this._loadBucketsFromSettings();
    this.bucketMapper = new BucketMapper(buckets);

    this.notifications = new NotificationService(_);
    this.displayBrightness = new DisplayBrightnessService();
    this.keyboardBacklight = new KeyboardBacklightService(this.settings);
    this.videoMonitor = new VideoPlaybackMonitor(this.settings);
    this.videoOverrideBrightness = null;

    // Pass bucket boundary filter to sensor service for efficient event filtering
    this.sensorProxy = new SensorProxyService(
      this.bucketMapper.crossesBucketBoundary.bind(this.bucketMapper)
    );

    // Set up sleep/resume handling using GNOME Shell's LoginManager
    // When resuming from sleep, check light level immediately
    // This handles scenarios where we wake up in different lighting conditions
    // and might not receive ALS events (e.g., waking in darkness)
    this.loginManager = LoginManager.getLoginManager();

    Promise.allSettled([
      this.displayBrightness.start(),
      this.keyboardBacklight.start(),
      this.sensorProxy.start(),
      this.videoMonitor.start(),
    ]).then((results) => {
      if (generation !== this._generation) {
        return;
      }

      if (results.some((r) => r.status === 'rejected')) {
        console.log('Some required services failed to start', results);
        return;
      }
      this.setupHandlers();

      // Set initial brightness based on current light level
      this.adjustBrightnessForLightLevel(this.sensorProxy.dbus.lightLevel, true);
    });
  }

  _loadBucketsFromSettings() {
    const bucketsVariant = this.settings.get_value('brightness-buckets');
    const buckets = [];

    for (let i = 0; i < bucketsVariant.n_children(); i++) {
      const tuple = bucketsVariant.get_child_value(i);
      buckets.push({
        min: tuple.get_child_value(0).get_uint32(),
        max: tuple.get_child_value(1).get_uint32(),
        brightness: tuple.get_child_value(2).get_double(),
      });
    }

    return buckets;
  }

  setupHandlers() {
    this.sleepResumeSignalId = this.loginManager?.connect(
      'prepare-for-sleep',
      (lm, aboutToSuspend) => {
        // Pause processing brightness during transitions from/to suspend
        // Force an update on resume to handle lighting changes during sleep
        this.displayBrightness.paused = aboutToSuspend;
        if (aboutToSuspend) {
          this.sensorProxy.dbus.releaseLight();
        } else {
          this.sensorProxy.dbus.claimLight();
        }
      }
    );

    this.displayBrightness.onDisplayIsActiveChanged.add(() => {
      this.adjustBrightnessForLightLevel(this.sensorProxy.lastLuxValue, true);
    });
    this.displayBrightness.backend.onUserPreferenceChange.add(
      this.handleManualAdjustment.bind(this)
    );
    this.displayBrightness.onAmbientEnabledChanged.add(
      this.handleGSDAmbientEnableChanged.bind(this)
    );
    this.handleGSDAmbientEnableChanged(this.displayBrightness.isGSDambientEnabled);

    this.sensorProxy.onLightLevelChanged.add((x) => this.adjustBrightnessForLightLevel(x));
    this.sensorProxy.onSensorAvailableChanged.add(this.handleSensorAvailableChanged.bind(this));

    this.bucketSettingsChangedId = this.settings.connect('changed::brightness-buckets', () => {
      const buckets = this._loadBucketsFromSettings();
      this.bucketMapper = new BucketMapper(buckets);
      this.videoOverrideBrightness = this._getVideoOverrideBrightness();
      this.adjustBrightnessForLightLevel(this.sensorProxy.dbus.lightLevel, true);
    });

    // Video monitor may already have evaluated before this handler was registered
    this.videoOverrideBrightness = this._getVideoOverrideBrightness();
    this.videoMonitor.onActiveChanged.add(() => this.updateVideoOverride());
    this.videoBucketSettingChangedId = this.settings.connect(
      'changed::fullscreen-brightness-bucket',
      () => this.updateVideoOverride()
    );
  }

  // Returns the brightness to force while fullscreen video plays, or null for automatic control.
  _getVideoOverrideBrightness() {
    if (!this.videoMonitor?.active) {
      return null;
    }
    const index = this.settings.get_int('fullscreen-brightness-bucket');
    return this.bucketMapper.buckets[index]?.brightness ?? null;
  }

  updateVideoOverride() {
    const target = this._getVideoOverrideBrightness();
    if (target === this.videoOverrideBrightness) {
      return;
    }
    this.videoOverrideBrightness = target;
    this.adjustBrightnessForLightLevel(this.sensorProxy.dbus.lightLevel);
  }

  handleSensorAvailableChanged(val) {
    if (val === false) {
      this.notifications.showNotification(
        _('Adaptive Brightness Extension'),
        _('Ambient Light Sensor is not available. Extension will not function'),
        { transient: false }
      );
    }
  }

  handleGSDAmbientEnableChanged(val) {
    if (val) {
      this.notifications.showNotification(
        _('Adaptive Brightness Extension'),
        _(
          "GNOME's automatic brightness feature is enabled. Press to disable it in Settings → Power, allowing the extension to work properly."
        ),
        {
          transient: true,
          onActivate: () => {
            GLib.spawn_command_line_async('gnome-control-center power');
          },
        }
      );
    }
  }

  handleManualAdjustment(manualBrightness) {
    if (
      !this.displayBrightness.displayIsActive ||
      this.displayBrightness._settingBrightness ||
      manualBrightness === null ||
      this.sensorProxy.dbus.lightLevel === null ||
      this.displayBrightness.paused
    ) {
      return;
    }

    // Pause automatic brightness management
    this._pauseAutomaticBrightness();
  }

  /**
   * Pause automatic brightness management and show the resume notification.
   *
   * A non-transient notification is the only way back to automatic control,
   * so arm a safety net in case the user never dismisses it.
   * @private
   */
  _pauseAutomaticBrightness() {
    this.displayBrightness.paused = true;

    if (this._manualPauseTimeout) {
      GLib.source_remove(this._manualPauseTimeout);
    }
    this._manualPauseTimeout = GLib.timeout_add_seconds(
      GLib.PRIORITY_LOW,
      MANUAL_PAUSE_AUTO_RESUME_SEC,
      () => {
        this._manualPauseTimeout = null;
        // Destroy our own notification, so its onDestroy handler can't cancel
        // a later pause. NotificationService.showNotification() destroys the
        // previous notification, which would otherwise resume automatic
        // brightness right after _pauseAutomaticBrightness() paused it again.
        this.notifications?.clearNotification();
        this._resumeAutomaticBrightness();
        return GLib.SOURCE_REMOVE;
      }
    );

    // Show notification with resume on dismiss
    this.notifications.showNotification(
      _('Adaptive Brightness'),
      _('Automatic brightness management is paused. Dismiss this notification to resume.'),
      {
        transient: false,
        onDestroy: () => this._resumeAutomaticBrightness(),
        action: {
          label: _('Settings'),
          callback: () => this.openPreferences(),
        },
      }
    );
  }

  /**
   * Resume automatic brightness management and disarm the safety net.
   * @private
   */
  _resumeAutomaticBrightness() {
    if (this._manualPauseTimeout) {
      GLib.source_remove(this._manualPauseTimeout);
      this._manualPauseTimeout = null;
    }
    if (this.displayBrightness) {
      this.displayBrightness.paused = false;
    }
  }

  adjustBrightnessForLightLevel(luxValue, immediate = false) {
    if (!this.displayBrightness || !this.keyboardBacklight) return;
    if (!this.displayBrightness.displayIsActive) {
      this.keyboardBacklight.handleDisplayInactive().catch((e) => console.error(e));
      return;
    }

    if (this.videoOverrideBrightness !== null) {
      this._applyBrightness(this.videoOverrideBrightness, immediate);
      return;
    }

    if (luxValue === null) {
      return;
    }

    const targetBucket = this.bucketMapper.mapLuxToBrightness(luxValue);

    if (targetBucket) {
      this._applyBrightness(targetBucket.brightness, immediate);

      this.keyboardBacklight
        .updateForBrightnessBucket(this.bucketMapper.currentBucketIndex)
        .catch((e) => console.error(e));
    }
  }

  _applyBrightness(targetBrightness, immediate) {
    if (immediate) {
      this.displayBrightness.backend.brightness = targetBrightness;
    } else {
      this.displayBrightness.animateBrightness(targetBrightness).catch((e) => console.error(e));
    }
  }

  disable() {
    // Invalidate any startup completion still in flight
    this._generation = (this._generation ?? 0) + 1;

    if (this._manualPauseTimeout) {
      GLib.source_remove(this._manualPauseTimeout);
      this._manualPauseTimeout = null;
    }

    // "unlock-dialog" session mode is used to be able to listen for 'prepare-for-sleep' signal from LoginManager
    // in order to check light level immediately after resuming from suspend (with lock screen being shown).
    // This handles scenarios where resuming in dark environment does not trigger ALS event
    // and user might be exposed to very high brighness level causing discomfort for eyes.
    if (this.sleepResumeSignalId) {
      this.loginManager?.disconnect(this.sleepResumeSignalId);
      this.sleepResumeSignalId = null;
    }
    this.loginManager = null;

    if (this.bucketSettingsChangedId) {
      this.settings?.disconnect(this.bucketSettingsChangedId);
      this.bucketSettingsChangedId = null;
    }

    if (this.videoBucketSettingChangedId) {
      this.settings?.disconnect(this.videoBucketSettingChangedId);
      this.videoBucketSettingChangedId = null;
    }

    if (this.videoMonitor) {
      this.videoMonitor.destroy();
      this.videoMonitor = null;
    }
    this.videoOverrideBrightness = null;

    if (this.sensorProxy) {
      this.sensorProxy.destroy();
      this.sensorProxy = null;
    }

    if (this.displayBrightness) {
      this.displayBrightness.destroy();
      this.displayBrightness = null;
    }

    if (this.keyboardBacklight) {
      const kb = this.keyboardBacklight;
      this.keyboardBacklight = null;
      kb.destroy().catch((e) => console.error(e));
    }

    if (this.notifications) {
      this.notifications.destroy();
      this.notifications = null;
    }

    this.bucketMapper = null;
    this.settings = null;
  }
}
