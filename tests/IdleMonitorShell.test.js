/**
 * Tests for IdleMonitorShell
 * In-process idle monitor on the Shell's core MetaIdleMonitor with an uninhibitable idle watch
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const { IdleMonitorShell } = await import('../lib/IdleMonitorShell.js');

describe('IdleMonitorShell', () => {
  let monitor;
  let coreMonitor;
  let idleHandler;
  let activeHandler;

  beforeEach(() => {
    idleHandler = null;
    activeHandler = null;
    coreMonitor = {
      add_idle_watch_full: jest.fn((timeout, handler) => {
        idleHandler = handler;
        return 11;
      }),
      add_user_active_watch: jest.fn((handler) => {
        activeHandler = handler;
        return 22;
      }),
      remove_watch: jest.fn(),
    };
    globalThis.global.backend = { get_core_idle_monitor: () => coreMonitor };
    monitor = new IdleMonitorShell();
  });

  afterEach(() => {
    delete globalThis.global.backend;
  });

  it('should refuse to start before connect()', async () => {
    await expect(monitor.startMonitoring(1000, jest.fn())).rejects.toThrow('not connected');
  });

  it('should add an UNINHIBITABLE idle watch so an idle inhibitor cannot disarm it', async () => {
    await monitor.connect();
    await monitor.startMonitoring(10000, jest.fn());

    expect(coreMonitor.add_idle_watch_full).toHaveBeenCalledWith(10000, expect.any(Function), 2);
    expect(monitor.isMonitoring).toBe(true);
  });

  it('should refuse a second concurrent session', async () => {
    await monitor.connect();
    await monitor.startMonitoring(10000, jest.fn());

    await expect(monitor.startMonitoring(10000, jest.fn())).rejects.toThrow('already active');
  });

  it('should report idle, then active at the next user activity', async () => {
    const callback = jest.fn();
    await monitor.connect();
    await monitor.startMonitoring(10000, callback);

    idleHandler();
    expect(callback).toHaveBeenLastCalledWith(true);
    expect(coreMonitor.add_user_active_watch).toHaveBeenCalledTimes(1);

    activeHandler();
    expect(callback).toHaveBeenLastCalledWith(false);
  });

  it('should not add a second active watch while one is pending', async () => {
    await monitor.connect();
    await monitor.startMonitoring(10000, jest.fn());

    idleHandler();
    idleHandler();

    expect(coreMonitor.add_user_active_watch).toHaveBeenCalledTimes(1);
  });

  it('should remove its watches and stop reporting when stopped', async () => {
    const callback = jest.fn();
    await monitor.connect();
    await monitor.startMonitoring(10000, callback);
    idleHandler();

    await monitor.stopMonitoring();

    expect(coreMonitor.remove_watch).toHaveBeenCalledWith(11);
    expect(coreMonitor.remove_watch).toHaveBeenCalledWith(22);
    expect(monitor.isMonitoring).toBe(false);
  });
});
