import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as FileUtils from 'resource:///org/gnome/shell/misc/fileUtils.js';
import { CallbackManager } from './CallbackManager.js';

const BUS_NAME = 'org.gnome.SettingsDaemon.Power';
const OBJECT_PATH = '/org/gnome/SettingsDaemon/Power';

// Window after a monitor topology change during which a brightness change
// from GSD is treated as system-driven, not as a user preference adjustment.
const MONITOR_CHANGE_SUPPRESS_MS = 1000;

// How long a self-initiated brightness write is remembered when matching
// against GSD's echoed g-properties-changed. Must comfortably exceed the time
// a full animateBrightness() ramp plus D-Bus round trips can take, since GSD
// may echo an early animation step only after later steps have been written.
const PENDING_REQUEST_TTL_MS = 2000;

// Cap on remembered writes, so a runaway animation can't grow the list.
const MAX_PENDING_REQUESTS = 16;

function roundTo(value, decimals) {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

// Brightness management wrapper for GNOME 46-48
export class BrightnessDbus {
  constructor(powerSettings) {
    this._dimmingTarget = powerSettings?.get_int('idle-brightness') || 0;
    this._proxy = null;
    this._onChangeSignalId = null;
    // Recent self-initiated writes ({value, time}), so GSD's echo of an
    // earlier write can still be recognized after a newer write has landed.
    this._pendingRequests = [];
    this._suppressUserPrefUntil = 0;
    this._monitorsChangedId = null;
    this.onBrightnessChange = new CallbackManager();
    this.onUserPreferenceChange = new CallbackManager();
  }

  async connect() {
    const BrightnessInterface = FileUtils.loadInterfaceXML('org.gnome.SettingsDaemon.Power.Screen');
    const BrightnessProxy = Gio.DBusProxy.makeProxyWrapper(BrightnessInterface);

    this._proxy = await new Promise((resolve, reject) => {
      new BrightnessProxy(Gio.DBus.session, BUS_NAME, OBJECT_PATH, (proxy, error) => {
        if (error) {
          reject(error);
        } else {
          resolve(proxy);
        }
      });
    });

    this._onChangeSignalId = this._proxy.connect('g-properties-changed', (proxy, changed) => {
      const brightnessVariant = changed.lookup_value('Brightness', null);

      if (brightnessVariant) {
        const brightness = brightnessVariant.get_int32();
        const normalizedValue = roundTo(brightness / 100, 2);
        const now = Date.now();

        this._pendingRequests = this._pendingRequests.filter(
          (request) => now - request.time <= PENDING_REQUEST_TTL_MS
        );
        const isOwnRequest = this._pendingRequests.some(
          (request) => request.value === brightness
        );

        if (
          !isOwnRequest &&
          brightness > 0 &&
          !this.isDimming &&
          now >= this._suppressUserPrefUntil
        ) {
          this.onUserPreferenceChange.invoke(normalizedValue);
        } else {
          this.onBrightnessChange.invoke(normalizedValue);
        }
      }
    });

    // Mutter republishes brightness when the monitor set changes; without
    // this guard the next g-properties-changed would be misclassified as a
    // manual user adjustment and pause the extension.
    this._monitorsChangedId =
      Main.layoutManager?.connect('monitors-changed', () => {
        this._suppressUserPrefUntil = Date.now() + MONITOR_CHANGE_SUPPRESS_MS;
      }) ?? null;
  }

  get brightness() {
    try {
      const brightness = this._proxy.Brightness;
      return typeof brightness === 'number' && brightness >= 0
        ? roundTo(brightness / 100, 2)
        : null;
    } catch (error) {
      console.error('[BrightnessDbus] Failed to get brightness:', error);
      return null;
    }
  }

  set brightness(value) {
    if (this._proxy) {
      const clampedValue = Math.max(0, Math.min(1, value));
      const percentValue = Math.round(clampedValue * 100);

      if (Math.abs(percentValue - this._dimmingTarget) < 1) {
        return;
      }
      this._appendPendingRequest(percentValue);
      this._proxy.Brightness = percentValue;
    }
  }

  /**
   * Remember a self-initiated write so GSD's echo isn't mistaken for a user
   * adjustment. Expired entries are pruned on every write and the list is
   * capped, so a long animation can't grow it without bound.
   * @param {number} percentValue - Brightness percentage written to GSD
   * @private
   */
  _appendPendingRequest(percentValue) {
    const now = Date.now();
    this._pendingRequests = this._pendingRequests
      .filter((request) => now - request.time <= PENDING_REQUEST_TTL_MS)
      .slice(-(MAX_PENDING_REQUESTS - 1));
    this._pendingRequests.push({ value: percentValue, time: now });
  }

  get isDimming() {
    return this._proxy?.Brightness === this._dimmingTarget;
  }

  destroy() {
    this.onBrightnessChange.clear();
    this.onUserPreferenceChange.clear();

    if (this._onChangeSignalId) {
      this._proxy?.disconnect(this._onChangeSignalId);
      this._onChangeSignalId = null;
    }
    if (this._monitorsChangedId) {
      Main.layoutManager?.disconnect(this._monitorsChangedId);
      this._monitorsChangedId = null;
    }
    this._proxy = null;
    this._dimmingTarget = null;
    this._pendingRequests = [];
  }
}
