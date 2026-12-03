/**
 * Tests for IdleMonitorDbus
 * Focus: watch bookkeeping, especially watches whose D-Bus Add* call resolves
 * after monitoring was stopped or the service destroyed.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { IdleMonitorDbus } from '../lib/IdleMonitorDbus.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('IdleMonitorDbus', () => {
  let monitor;
  let addIdleWatch;
  let addActiveWatch;
  let removeWatch;

  beforeEach(async () => {
    monitor = new IdleMonitorDbus();
    await monitor.connect();

    // The shared Gio mock does not forward method arguments to its callbacks,
    // so provide realistic implementations here.
    addIdleWatch = jest.fn((interval, callback) => callback(101, null));
    addActiveWatch = jest.fn((callback) => callback(202, null));
    removeWatch = jest.fn((watchId, callback) => callback(null, null));

    monitor._proxy.AddIdleWatchAsync = addIdleWatch;
    monitor._proxy.AddUserActiveWatchAsync = addActiveWatch;
    monitor._proxy.RemoveWatchAsync = removeWatch;
  });

  afterEach(() => {
    monitor?.destroy();
    jest.restoreAllMocks();
  });

  it('should add an idle watch when monitoring starts', async () => {
    await monitor.startMonitoring(1000, jest.fn());

    expect(addIdleWatch).toHaveBeenCalledWith(1000, expect.any(Function));
    expect(monitor._watchId).toBe(101);
    expect(monitor.isMonitoring).toBe(true);
  });

  it('should remove the idle watch when monitoring stops', async () => {
    await monitor.startMonitoring(1000, jest.fn());

    await monitor.stopMonitoring();

    expect(removeWatch).toHaveBeenCalledWith(101, expect.any(Function));
    expect(monitor._watchId).toBeNull();
    expect(monitor.isMonitoring).toBe(false);
  });

  it('should remove an idle watch that arrives after monitoring was stopped', async () => {
    let finishAdd;
    monitor._proxy.AddIdleWatchAsync = (interval, callback) => {
      finishAdd = (watchId) => callback(watchId, null);
    };

    const startPromise = monitor.startMonitoring(1000, jest.fn());
    await monitor.stopMonitoring();

    // The AddIdleWatch reply arrives only now, after stopMonitoring()
    finishAdd(42);
    await startPromise;

    expect(removeWatch).toHaveBeenCalledWith(42, expect.any(Function));
    expect(monitor._watchId).toBeNull();
    expect(monitor.isMonitoring).toBe(false);
  });

  it('should remove registered watches during destroy', async () => {
    await monitor.startMonitoring(1000, jest.fn());
    expect(monitor._watchId).toBe(101);

    monitor.destroy();

    expect(removeWatch).toHaveBeenCalledWith(101, expect.any(Function));
    expect(monitor._proxy).toBeNull();
  });

  it('should remove an idle watch that arrives after destroy()', async () => {
    let finishAdd;
    monitor._proxy.AddIdleWatchAsync = (interval, callback) => {
      finishAdd = (watchId) => callback(watchId, null);
    };

    const startPromise = monitor.startMonitoring(1000, jest.fn());
    monitor.destroy();
    expect(monitor._proxy).toBeNull();

    // The AddIdleWatch reply arrives only now, after the proxy was dropped
    finishAdd(7);
    await startPromise;

    expect(removeWatch).toHaveBeenCalledWith(7, expect.any(Function));
    expect(monitor._watchId).toBeNull();
  });

  it('should cycle to an active watch when the idle watch fires', async () => {
    const callback = jest.fn();
    await monitor.startMonitoring(1000, callback);

    monitor._proxy.emit('g-signal', null, 'WatchFired', [101]);
    await flush();

    expect(callback).toHaveBeenCalledWith(true);
    expect(addActiveWatch).toHaveBeenCalled();
    expect(monitor._activeWatchId).toBe(202);
    expect(monitor.isMonitoring).toBe(true);
  });
});
