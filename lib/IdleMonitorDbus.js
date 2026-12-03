import Gio from 'gi://Gio';

/**
 * D-Bus interface for GNOME Mutter's IdleMonitor
 * Monitors user idle/active state changes
 *
 * The IdleMonitor emits signals when the user becomes idle or active again.
 * This is useful for power management features like dimming displays or
 * disabling keyboard backlight when the user is away.
 */

const INTERFACE_XML = `<node>
<interface name="org.gnome.Mutter.IdleMonitor">
    <method name="AddIdleWatch">
        <arg name="interval" type="t" direction="in"/>
        <arg name="id" type="u" direction="out"/>
    </method>
    <method name="AddUserActiveWatch">
        <arg name="id" type="u" direction="out"/>
    </method>
    <method name="RemoveWatch">
        <arg name="id" type="u" direction="in"/>
    </method>
    <signal name="WatchFired">
        <arg name="id" type="u"/>
    </signal>
</interface>
</node>`;

export class IdleMonitorDbus {
  constructor() {
    this._proxy = null;
    this._watchId = null;
    this._activeWatchId = null;
    this._signalId = null;
    this._destroyed = false;
    // Bumped by stopMonitoring()/destroy() to invalidate any AddIdleWatch or
    // AddUserActiveWatch call already in flight, so its result can't resurrect
    // a watch ID after monitoring was told to stop.
    this._generation = 0;
  }

  /**
   * Connect to the D-Bus idle monitor service
   * @returns {Promise<void>}
   */
  async connect() {
    const IdleMonitorProxy = Gio.DBusProxy.makeProxyWrapper(INTERFACE_XML);
    this._proxy = await new Promise((resolve, reject) => {
      new IdleMonitorProxy(
        Gio.DBus.session,
        'org.gnome.Mutter.IdleMonitor',
        '/org/gnome/Mutter/IdleMonitor/Core',
        (proxy, error) => {
          if (error) {
            reject(error);
          } else {
            resolve(proxy);
          }
        }
      );
    });

    // Set up the signal handler once during connection
    this._signalId = this._proxy.connectSignal('WatchFired', (proxy, sender, [watchIdRaw]) => {
      // Convert watchId to number in case it's a GVariant
      const watchId = typeof watchIdRaw === 'number' ? watchIdRaw : Number(watchIdRaw);

      // Ignore signals if we're destroyed or already processing a transition
      if (this._destroyed || this._processingTransition) {
        return;
      }

      // Ignore signals from watches that aren't ours
      if (watchId !== this._watchId && watchId !== this._activeWatchId) {
        return;
      }

      // Handle idle transition (idle watch fired, no active watch exists)
      if (watchId === this._watchId && !this._activeWatchId) {
        this._processingTransition = true;
        this._handleIdleTransition()
          .catch((e) => console.error('[IdleMonitor] Error in idle transition:', e))
          .finally(() => {
            this._processingTransition = false;
          });
      }
      // Handle active transition (active watch fired)
      else if (watchId === this._activeWatchId && this._activeWatchId > 0) {
        this._processingTransition = true;
        this._handleActiveTransition()
          .catch((e) => console.error('[IdleMonitor] Error in active transition:', e))
          .finally(() => {
            this._processingTransition = false;
          });
      }
    });
  }

  /**
   * Start monitoring for idle state with the specified timeout
   * Can only be called once. To change timeout, call stopMonitoring() first.
   * @param {number} timeoutMs - Idle timeout in milliseconds
   * @param {Function} callback - Called when idle state changes (isIdle: boolean)
   * @returns {Promise<void>}
   */
  async startMonitoring(timeoutMs, callback) {
    if (!this._proxy) {
      throw new Error('D-Bus proxy not connected');
    }
    if (this.isMonitoring) {
      throw new Error('Idle monitoring already active. Call stopMonitoring() first.');
    }

    this._timeoutMs = timeoutMs;
    this._callback = callback;
    this._processingTransition = false;

    await this._addIdleWatchOnly();
  }

  /**
   * Check if idle monitoring is currently active
   * @returns {boolean}
   */
  get isMonitoring() {
    return this._watchId !== null || this._activeWatchId !== null;
  }

  /**
   * Handle transition to idle state
   * @private
   */
  async _handleIdleTransition() {
    if (this._destroyed) {
      return;
    }

    this._callback(true);
    await this._addActiveWatch();
  }

  /**
   * Handle transition to active state
   * @private
   */
  async _handleActiveTransition() {
    if (this._destroyed) {
      return;
    }

    // Clear active watch ID before calling callback
    const oldActiveId = this._activeWatchId;
    this._activeWatchId = null;

    // Call user callback
    this._callback(false);

    // Remove the old active watch (MUST await to ensure it's removed before re-adding idle watch)
    if (oldActiveId && oldActiveId > 0) {
      await this._removeWatchById(oldActiveId);
    }

    // Re-add idle watch for next cycle
    await this._addIdleWatchOnly();
  }

  /**
   * Internal helper to add a watch.
   *
   * The ID is only stored if monitoring wasn't stopped while the D-Bus call
   * was in flight: stopMonitoring()/destroy() bump `_generation`, and a watch
   * that arrives after that is removed again instead of resurrecting a watch
   * nobody is waiting for.
   *
   * @param {Function} addWatch - (proxy, callback) => void
   * @param {string} field - Instance field that stores the watch ID
   * @private
   */
  async _addWatch(addWatch, field) {
    if (this._destroyed) {
      return;
    }

    // Remove old watch before adding new one (skip temporary markers)
    if (this[field] !== null && this[field] > 0) {
      await this._removeWatchById(this[field]);
    }

    const proxy = this._proxy;
    if (!proxy) {
      return;
    }
    const generation = this._generation;

    const watchId = await new Promise((resolve, reject) => {
      addWatch(proxy, (result, error) => {
        if (error) {
          reject(error);
        } else {
          // The result might be a GVariant, convert to number
          resolve(typeof result === 'number' ? result : Number(result));
        }
      });
    });

    // stopMonitoring()/destroy() ran while this call was in flight - don't
    // resurrect a watch that was just told to go away.
    if (this._destroyed || generation !== this._generation) {
      this._removeWatchById(watchId, proxy).catch((e) =>
        console.warn('[IdleMonitorDbus] Failed to remove stale watch:', e)
      );
      return;
    }

    this[field] = watchId;
  }

  /**
   * Internal method to add just the idle watch
   * @private
   */
  async _addIdleWatchOnly() {
    await this._addWatch(
      (proxy, callback) => proxy.AddIdleWatchAsync(this._timeoutMs, callback),
      '_watchId'
    );
  }

  /**
   * Internal method to add active watch
   * @private
   */
  async _addActiveWatch() {
    await this._addWatch(
      (proxy, callback) => proxy.AddUserActiveWatchAsync(callback),
      '_activeWatchId'
    );
  }

  /**
   * Internal helper to remove a watch by ID
   * @param {number} watchId - Watch ID to remove
   * @param {Object|null} proxy - Proxy to remove the watch through; defaults to
   *   the live one. destroy() passes the proxy it is about to drop.
   * @private
   */
  async _removeWatchById(watchId, proxy = this._proxy) {
    if (!proxy || !watchId) {
      return;
    }

    await new Promise((resolve, reject) => {
      proxy.RemoveWatchAsync(watchId, (result, error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  /**
   * Drop every watch we know about and invalidate in-flight adds.
   * @param {Object|null} proxy - Proxy to remove the watches through
   * @private
   */
  async _removeAllWatches(proxy = this._proxy) {
    this._generation++;

    const watchIds = [this._watchId, this._activeWatchId].filter(
      (watchId) => watchId !== null && watchId > 0
    );
    this._watchId = null;
    this._activeWatchId = null;

    for (const watchId of watchIds) {
      await this._removeWatchById(watchId, proxy);
    }
  }

  /**
   * Stop monitoring for idle state and remove all watches
   * @returns {Promise<void>}
   */
  async stopMonitoring() {
    if (!this._proxy) {
      return;
    }

    await this._removeAllWatches();
  }

  /**
   * Clean up resources
   * Note: destroy() is synchronous but we fire off async watch removal
   * and catch any errors to prevent unhandled rejections.
   */
  destroy() {
    this._destroyed = true;

    // Disconnect signal handler first to prevent new signals during cleanup
    if (this._signalId !== null && this._proxy) {
      this._proxy.disconnectSignal(this._signalId);
      this._signalId = null;
    }

    // Capture the proxy before dropping it: watch removal is asynchronous and
    // nulling _proxy first used to leak every watch still registered.
    const proxy = this._proxy;
    this._proxy = null;
    this._callback = null;

    // Fire off async watch removal (don't await - destroy must be synchronous)
    this._removeAllWatches(proxy).catch((e) => {
      console.warn(`[IdleMonitorDbus] Failed to remove watches during destroy:`, e);
    });
  }
}
