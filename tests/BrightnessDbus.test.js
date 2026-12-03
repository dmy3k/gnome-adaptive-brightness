/**
 * Tests for BrightnessDbus
 * Focus: telling GSD's echo of our own brightness writes apart from genuine
 * user adjustments (the source of spurious "paused" notifications).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Main from 'resource:///org/gnome/shell/ui/main.js';
import { BrightnessDbus } from '../lib/BrightnessDbus.js';

function brightnessChanged(percent) {
  return {
    lookup_value: (key) => (key === 'Brightness' ? { get_int32: () => percent } : null),
  };
}

describe('BrightnessDbus', () => {
  let dbus;
  let now;
  let dateSpy;
  let userPreference;
  let brightnessChanges;

  function emitBrightness(percent) {
    // The Gio mock's emit() prepends the proxy as the first handler argument
    dbus._proxy.emit('g-properties-changed', brightnessChanged(percent));
  }

  beforeEach(async () => {
    jest.clearAllMocks();

    now = 1_000_000;
    dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    // idle-brightness = 30, so isDimming is only true for 30%
    dbus = new BrightnessDbus({ get_int: () => 30 });
    await dbus.connect();

    userPreference = jest.fn();
    brightnessChanges = jest.fn();
    dbus.onUserPreferenceChange.add(userPreference);
    dbus.onBrightnessChange.add(brightnessChanges);
  });

  afterEach(() => {
    dbus?.destroy();
    dateSpy.mockRestore();
  });

  it('should treat the echo of its own write as a system brightness change', () => {
    dbus.brightness = 0.6;
    now += 50;

    emitBrightness(60);

    expect(userPreference).not.toHaveBeenCalled();
    expect(brightnessChanges).toHaveBeenCalledWith(0.6);
  });

  it('should recognize a late echo of an earlier animation step', () => {
    // animateBrightness() writes several values in quick succession; GSD can
    // echo an early step only after a later one has already been written.
    dbus.brightness = 0.4;
    now += 400;
    dbus.brightness = 0.6;
    now += 400; // older than the old 250ms grace window, within the TTL

    emitBrightness(40);

    expect(userPreference).not.toHaveBeenCalled();
  });

  it('should report a brightness change it did not request as a user adjustment', () => {
    dbus.brightness = 0.6;
    now += 500;

    emitBrightness(45);

    expect(userPreference).toHaveBeenCalledWith(0.45);
  });

  it('should forget writes once the TTL has expired', () => {
    dbus.brightness = 0.6;
    now += 2500;

    emitBrightness(60);

    expect(userPreference).toHaveBeenCalledWith(0.6);
  });

  it('should never report brightness 0 as a user adjustment', () => {
    emitBrightness(0);

    expect(userPreference).not.toHaveBeenCalled();
    expect(brightnessChanges).toHaveBeenCalledWith(0);
  });

  it('should suppress user-preference detection around monitor changes', () => {
    Main.layoutManager.emit('monitors-changed');
    now += 500;

    emitBrightness(55);

    expect(userPreference).not.toHaveBeenCalled();
  });

  it('should cap the number of remembered writes', () => {
    for (let percent = 40; percent <= 90; percent++) {
      dbus.brightness = percent / 100;
      now += 10;
    }

    expect(dbus._pendingRequests.length).toBeLessThanOrEqual(16);
  });

  it('should clear remembered writes on destroy', () => {
    dbus.brightness = 0.6;
    expect(dbus._pendingRequests).toHaveLength(1);

    dbus.destroy();

    expect(dbus._pendingRequests).toEqual([]);
  });
});
