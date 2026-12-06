import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import { CallbackManager } from './CallbackManager.js';

// Window after a monitor topology change during which a globalScale value
// change is treated as system-driven, not as a user preference adjustment.
const MONITOR_CHANGE_SUPPRESS_MS = 1000;

// GNOME49 introduces new interface to manage brightness
// https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/gnome-49/js/misc/brightnessManager.js?ref_type=heads
export class BrightnessManager {
  constructor(brightnessManager) {
    const [major, minor] = Config.PACKAGE_VERSION.split('.').map((x) => Number.parseInt(x));

    // gnome 49.2 introduced new behavour of brightness slider in auto-brightness mode
    // slider adjusts user preference (bias) for automatic brightness value
    // https://gitlab.gnome.org/GNOME/gnome-shell/-/commit/30645802ef3282fe1e24bb73cb9fcf23586d593f
    this._supportsBiasSlider = major > 49 || (major === 49 && minor >= 2);

    this._manager = brightnessManager;
    this._changedSignalId = null;
    this._globalScaleSignalId = null;
    this._currentGlobalScale = null; // Keep reference for cleanup
    this._monitorScaleSignalIds = [];
    this._suppressUserPrefUntil = 0;
    this.onBrightnessChange = new CallbackManager();
    this.onUserPreferenceChange = new CallbackManager();
  }

  connect() {
    // Listen to the 'changed' signal for major state changes (monitors added/removed)
    this._changedSignalId = this._manager.connect('changed', () => this._onMonitorChange());
    this._onMonitorChange();
  }

  _onMonitorChange() {
    // A monitor topology change causes Mutter to republish brightness via
    // globalScale; without this guard the next notify::value would be
    // misclassified as a manual user adjustment and pause the extension.
    this._suppressUserPrefUntil = Date.now() + MONITOR_CHANGE_SUPPRESS_MS;

    // Disconnect old monitor scale listeners
    // Important: Keep references to the old scale objects because this._manager.scales
    // returns a new array with potentially new objects when monitors change
    for (const { scale, signalId } of this._monitorScaleSignalIds) {
      scale?.disconnect(signalId);
    }
    this._monitorScaleSignalIds = [];

    // Disconnect old globalScale listener if it exists
    if (this._globalScaleSignalId !== null && this._currentGlobalScale) {
      this._currentGlobalScale.disconnect(this._globalScaleSignalId);
      this._globalScaleSignalId = null;
      this._currentGlobalScale = null;
    }

    if (this._manager?.globalScale) {
      // Listen to globalScale changes to capture user preference (e.g., hotkeys)
      // This fires even during dimming when user tries to adjust brightness
      this._currentGlobalScale = this._manager.globalScale;

      if (!this._supportsBiasSlider) {
        this._globalScaleSignalId = this._currentGlobalScale.connect('notify::value', () => {
          if (Date.now() < this._suppressUserPrefUntil) {
            return;
          }
          const userPreference = this._manager?.globalScale?.value ?? null;
          this.onUserPreferenceChange.invoke(userPreference);
        });
      }

      // Listen to monitor backlight changes to detect actual brightness changes
      // This includes: manual changes, dimming, and system-initiated changes
      // Store references to the scale objects for proper cleanup
      const scales = this._manager.scales || [];
      for (const scale of scales) {
        if (this._supportsBiasSlider) {
          scale.value = 0.5; // set neutral bias on monitor change
        }

        const signalId = scale.connect('backlights-changed', () => {
          this.onBrightnessChange.invoke(this.brightness);
        });
        // Store both the scale object reference AND the signal ID
        this._monitorScaleSignalIds.push({ scale, signalId });
      }
    }

    this.onBrightnessChange.invoke(this.brightness);
  }

  get brightness() {
    if (!this._manager?.globalScale) {
      return null;
    }

    const target = this._manager.autoBrightnessTarget;
    if (target >= 0) {
      return target;
    }

    // No automatic target yet (session start, or control released): the
    // brightness on the screen, as a target, so a ramp starts from there
    // rather than from -1 (clamped to 1 % on the way).
    return this._screenBrightnessAsTarget() ?? target;
  }

  // The Shell shows abTarget + bias - 0.5 (bias = the scale's value): the
  // target that gives what the first backlit scale shows now.
  _screenBrightnessAsTarget() {
    for (const scale of this._manager.scales || []) {
      const backlight = scale.monitor?.get_monitors()
        .find((m) => m.get_backlight() && m.is_active())
        ?.get_backlight();
      if (!backlight || backlight.brightnessMax <= backlight.brightnessMin) {
        continue;
      }

      const { brightness, brightnessMin: min, brightnessMax: max } = backlight;
      const shown = (brightness - min) / (max - min);
      const bias = this._supportsBiasSlider ? scale.value - 0.5 : 0;
      return Math.max(0, Math.min(1, shown - bias));
    }
    return null;
  }

  set brightness(val) {
    // This tells the BrightnessManager that we want to control brightness
    if (this._manager) {
      const clampedValue = Math.max(0.01, Math.min(1.0, val));
      this._manager.autoBrightnessTarget = clampedValue;
    }
  }

  get isDimming() {
    return this._manager?.dimming;
  }

  releaseControl() {
    // Release automatic brightness control
    if (this._manager) {
      this._manager.autoBrightnessTarget = -1.0;
    }
  }

  destroy() {
    this.onBrightnessChange.clear();
    this.onUserPreferenceChange.clear();
    this.releaseControl();

    if (this._changedSignalId !== null) {
      this._manager?.disconnect(this._changedSignalId);
      this._changedSignalId = null;
    }

    if (this._globalScaleSignalId !== null && this._currentGlobalScale) {
      this._currentGlobalScale.disconnect(this._globalScaleSignalId);
      this._globalScaleSignalId = null;
      this._currentGlobalScale = null;
    }

    // Disconnect monitor scale listeners
    for (const { scale, signalId } of this._monitorScaleSignalIds) {
      scale?.disconnect(signalId);
    }
    this._monitorScaleSignalIds = [];

    this._manager = null;
  }
}
