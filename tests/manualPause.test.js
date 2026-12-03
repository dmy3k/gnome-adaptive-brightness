/**
 * Tests for the manual-adjustment pause safety net.
 *
 * Uses the real NotificationService (backed by the MessageTray mock) so that
 * destroying a notification behaves like GNOME Shell: showNotification()
 * destroys the previous notification, which fires its onDestroy handler.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import GLib from 'gi://GLib';

const mockDisplayBrightnessService = jest.fn();
const mockSensorProxyService = jest.fn();
const mockBucketMapper = jest.fn();
const mockKeyboardBacklightService = jest.fn();
const mockVideoPlaybackMonitor = jest.fn();

jest.unstable_mockModule('../lib/DisplayBrightnessService.js', () => ({
  DisplayBrightnessService: mockDisplayBrightnessService,
}));
jest.unstable_mockModule('../lib/SensorProxyService.js', () => ({
  SensorProxyService: mockSensorProxyService,
}));
jest.unstable_mockModule('../lib/BucketMapper.js', () => ({
  BucketMapper: mockBucketMapper,
}));
jest.unstable_mockModule('../lib/KeyboardBacklightService.js', () => ({
  KeyboardBacklightService: mockKeyboardBacklightService,
}));
jest.unstable_mockModule('../lib/VideoPlaybackMonitor.js', () => ({
  VideoPlaybackMonitor: mockVideoPlaybackMonitor,
}));

const { default: AdaptiveBrightnessExtension } = await import('../extension.js');

const AUTO_RESUME_MS = 15 * 60 * 1000;

function createSettingsMock() {
  return {
    get_value: jest.fn((key) => {
      if (key !== 'brightness-buckets') {
        return undefined;
      }
      return {
        n_children: () => 1,
        get_child_value: () => ({
          get_child_value: (field) => {
            if (field === 0) return { get_uint32: () => 0 };
            if (field === 1) return { get_uint32: () => 100000 };
            return { get_double: () => 0.5 };
          },
        }),
      };
    }),
    connect: jest.fn().mockReturnValue(1),
    disconnect: jest.fn(),
    get_int: jest.fn().mockReturnValue(0),
  };
}

describe('manual brightness pause', () => {
  let extension;

  beforeEach(async () => {
    jest.clearAllMocks();

    const displayBrightness = {
      start: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn(),
      paused: false,
      _settingBrightness: false,
      displayIsActive: true,
      isGSDambientEnabled: false,
      animateBrightness: jest.fn().mockResolvedValue(undefined),
      backend: {
        brightness: 0.5,
        onUserPreferenceChange: { add: jest.fn(), remove: jest.fn() },
      },
      onDisplayIsActiveChanged: { add: jest.fn(), remove: jest.fn() },
      onAmbientEnabledChanged: { add: jest.fn(), remove: jest.fn() },
    };

    const sensorProxy = {
      start: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn(),
      lastLuxValue: 100,
      dbus: {
        lightLevel: 100,
        releaseLight: jest.fn(),
        claimLight: jest.fn().mockResolvedValue(undefined),
      },
      onLightLevelChanged: { add: jest.fn(), remove: jest.fn() },
      onSensorAvailableChanged: { add: jest.fn(), remove: jest.fn() },
    };

    const keyboardBacklight = {
      start: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockResolvedValue(undefined),
      handleDisplayInactive: jest.fn().mockResolvedValue(undefined),
      updateForBrightnessBucket: jest.fn().mockResolvedValue(undefined),
    };

    const bucketMapper = {
      mapLuxToBrightness: jest.fn(() => ({ brightness: 0.5 })),
      crossesBucketBoundary: jest.fn(() => true),
      currentBucketIndex: 0,
      buckets: [{ brightness: 0.5 }],
    };

    const videoMonitor = {
      active: false,
      start: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn(),
      onActiveChanged: { add: jest.fn(), remove: jest.fn() },
    };

    mockDisplayBrightnessService.mockImplementation(() => displayBrightness);
    mockSensorProxyService.mockImplementation(() => sensorProxy);
    mockBucketMapper.mockImplementation(() => bucketMapper);
    mockKeyboardBacklightService.mockImplementation(() => keyboardBacklight);
    mockVideoPlaybackMonitor.mockImplementation(() => videoMonitor);

    extension = new AdaptiveBrightnessExtension({
      uuid: 'adaptive-brightness@test.com',
      path: '/test/path',
    });
    extension.getSettings = jest.fn().mockReturnValue(createSettingsMock());

    extension.enable();
    await new Promise((resolve) => setImmediate(resolve));
  });

  afterEach(() => {
    jest.useRealTimers();
    extension?.disable();
    GLib.clearAllTimeouts();
  });

  it('should pause and show a persistent notification', () => {
    extension.handleManualAdjustment(0.6);

    expect(extension.displayBrightness.paused).toBe(true);
    expect(extension._manualPauseTimeout).not.toBeNull();
    expect(extension.notifications._currentNotification).not.toBeNull();
    expect(extension.notifications._currentNotification.isTransient).toBe(false);
  });

  it('should resume when the notification is dismissed', () => {
    extension.handleManualAdjustment(0.6);

    extension.notifications._currentNotification.destroy();

    expect(extension.displayBrightness.paused).toBe(false);
    expect(extension._manualPauseTimeout).toBeNull();
  });

  it('should auto-resume after the safety-net timeout', () => {
    jest.useFakeTimers();

    extension.handleManualAdjustment(0.6);
    expect(extension.displayBrightness.paused).toBe(true);

    jest.advanceTimersByTime(AUTO_RESUME_MS);

    expect(extension.displayBrightness.paused).toBe(false);
    expect(extension._manualPauseTimeout).toBeNull();
    expect(extension.notifications._currentNotification).toBeNull();
  });

  it('should not let the auto-resumed notification cancel the next pause', () => {
    jest.useFakeTimers();

    extension.handleManualAdjustment(0.6);
    const firstNotification = extension.notifications._currentNotification;

    jest.advanceTimersByTime(AUTO_RESUME_MS);
    expect(extension.displayBrightness.paused).toBe(false);

    // Showing the next pause notification destroys the previous one. If the
    // auto-resumed notification were still alive, its onDestroy handler would
    // resume brightness immediately after the new pause was set.
    extension.handleManualAdjustment(0.7);

    expect(extension.displayBrightness.paused).toBe(true);
    expect(extension.notifications._currentNotification).not.toBe(firstNotification);
    expect(extension._manualPauseTimeout).not.toBeNull();
  });
});
