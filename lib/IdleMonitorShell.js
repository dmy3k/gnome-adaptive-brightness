import Meta from 'gi://Meta';

/**
 * In-process idle monitor for the keyboard backlight: Mutter's core MetaIdleMonitor, with an UNINHIBITABLE idle
 * watch.
 *
 * The org.gnome.Mutter.IdleMonitor D-Bus API (IdleMonitorDbus.js) only creates inhibitable idle watches: while any
 * session inhibitor holds the IDLE flag (Caffeine, a playing video, a browser tab), Mutter disarms them and they
 * never fire. An idle inhibitor keeps the screen awake; it is not keyboard activity, so the keyboard backlight still
 * goes off after the idle timeout, as ChromeOS powerd does (its keyboard backlight controller ignores wake locks).
 *
 * Same interface as IdleMonitorDbus: connect(), startMonitoring(timeoutMs, callback), isMonitoring, stopMonitoring(),
 * destroy(). callback(true) when the user goes idle, callback(false) at the next user activity.
 */
export class IdleMonitorShell {
  constructor() {
    this._monitor = null;
    this._idleWatchId = 0;
    this._activeWatchId = 0;
    this._callback = null;
  }

  /**
   * Get the core idle monitor of the Shell's backend (the same one the Shell's break manager uses)
   * @returns {Promise<void>}
   */
  async connect() {
    this._monitor = global.backend.get_core_idle_monitor();
  }

  /**
   * Start monitoring for idle state with the specified timeout
   * Can only be called once. To change timeout, call stopMonitoring() first.
   * @param {number} timeoutMs - Idle timeout in milliseconds
   * @param {Function} callback - Called when idle state changes (isIdle: boolean)
   * @returns {Promise<void>}
   */
  async startMonitoring(timeoutMs, callback) {
    if (!this._monitor) {
      throw new Error('Idle monitor not connected');
    }
    if (this.isMonitoring) {
      throw new Error('Idle monitoring already active. Call stopMonitoring() first.');
    }

    this._callback = callback;
    // Counted from the last input event, like AddIdleWatch: a user already idle past the timeout is reported at once.
    // Mutter re-arms an idle watch after each activity, so this one watch serves the whole monitoring session.
    this._idleWatchId = this._monitor.add_idle_watch_full(timeoutMs, () => this._onIdle(),
      Meta.IdleMonitorWatchFlags.UNINHIBITABLE);
  }

  /**
   * Check if idle monitoring is currently active
   * @returns {boolean}
   */
  get isMonitoring() {
    return this._idleWatchId !== 0;
  }

  /** @private */
  _onIdle() {
    if (!this._callback || this._activeWatchId) {
      return;
    }
    // A user-active watch fires once, at the next input event, and Mutter removes it after the callback.
    this._activeWatchId = this._monitor.add_user_active_watch(() => this._onActive());
    this._notify(true);
  }

  /** @private */
  _onActive() {
    this._activeWatchId = 0;
    if (this._callback) {
      this._notify(false);
    }
  }

  /** @private */
  _notify(isIdle) {
    Promise.resolve(this._callback(isIdle))
      .catch((e) => console.error(`[IdleMonitorShell] Error in ${isIdle ? 'idle' : 'active'} transition:`, e));
  }

  /**
   * Stop monitoring for idle state and remove all watches
   * @returns {Promise<void>}
   */
  async stopMonitoring() {
    if (this._monitor) {
      if (this._idleWatchId) {
        this._monitor.remove_watch(this._idleWatchId);
      }
      if (this._activeWatchId) {
        this._monitor.remove_watch(this._activeWatchId);
      }
    }
    this._idleWatchId = 0;
    this._activeWatchId = 0;
    this._callback = null;
  }

  /**
   * Clean up resources
   */
  destroy() {
    this.stopMonitoring();
    this._monitor = null;
  }
}
