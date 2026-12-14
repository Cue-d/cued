import { afterEach, describe, expect, it, vi } from "vitest";

const { readFile } = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock("node:fs", () => ({ readFileSync: readFile }));

import {
  readHostPowerState,
  readHostSleepState,
  readHostState,
  SleepInterruptionDetector,
  shouldDeferSyncForSleep,
} from "./system-sleep.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  readFile.mockReset();
});

function publish(sleeping: boolean, lastWakeAt = 0) {
  readFile.mockReturnValue(JSON.stringify({ pid: process.pid, sleeping, lastWakeAt }));
}

describe("system sleep", () => {
  it("defers while sleeping and until the wake settling period ends", () => {
    vi.useFakeTimers();
    publish(true);
    expect(shouldDeferSyncForSleep()).toBe(true);
    publish(false, Date.now());
    expect(shouldDeferSyncForSleep()).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(shouldDeferSyncForSleep()).toBe(false);
  });

  it("detects a missed sleep notification from a new wake and stays interrupted", () => {
    publish(false);
    const detector = new SleepInterruptionDetector();
    expect(detector.check()).toBe(false);
    publish(false, Date.now());
    expect(detector.check()).toBe(true);
    expect(detector.check()).toBe(true);
  });

  it("shares one poll across active syncs while isolating their sleep histories", () => {
    vi.useFakeTimers();
    publish(false);
    const early = new SleepInterruptionDetector();
    const onTransition = vi.fn();
    const stopEarly = early.watch(onTransition);
    publish(true);
    vi.advanceTimersByTime(1000);
    publish(false, Date.now());
    const late = new SleepInterruptionDetector();
    const stopLate = late.watch();
    readFile.mockClear();
    vi.advanceTimersByTime(3000);
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(onTransition).toHaveBeenCalledTimes(2);
    expect(early.check()).toBe(true);
    expect(late.check()).toBe(false);
    stopEarly();
    expect(vi.getTimerCount()).toBe(1);
    stopLate();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not defer for an absent or dead host", () => {
    readFile.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect(shouldDeferSyncForSleep()).toBe(false);
    publish(true);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    expect(readHostSleepState()).toBeNull();
    expect(shouldDeferSyncForSleep()).toBe(false);
  });

  it("does not confuse an awake host's slow event loop with sleep", () => {
    vi.useFakeTimers();
    publish(false);
    const detector = new SleepInterruptionDetector();
    vi.setSystemTime(Date.now() + 60_000);
    expect(detector.check()).toBe(false);
  });

  it("detects suspension without a native host but allows normal watchdog ticks", () => {
    vi.useFakeTimers();
    const detector = new SleepInterruptionDetector();
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(1_000);
      expect(detector.check()).toBe(false);
    }
    vi.setSystemTime(Date.now() + 60_000);
    expect(detector.check()).toBe(true);
  });
});

describe("host power state", () => {
  it("reads battery and Low Power Mode from a live host's file", () => {
    readFile.mockReturnValue(
      JSON.stringify({
        pid: process.pid,
        sleeping: false,
        lastWakeAt: 5,
        onBattery: true,
        lowPowerMode: false,
      }),
    );
    expect(readHostPowerState()).toEqual({ onBattery: true, lowPowerMode: false });
    expect(readHostState()).toEqual({
      sleep: { sleeping: false, lastWakeAt: 5 },
      power: { onBattery: true, lowPowerMode: false },
    });
  });

  it("treats an older host, a stopped host or a missing file as unknown power", () => {
    publish(false);
    expect(readHostPowerState()).toBeNull();
    expect(readHostSleepState()).toEqual({ sleeping: false, lastWakeAt: 0 });
    readFile.mockReturnValue(
      JSON.stringify({
        pid: 123,
        sleeping: false,
        lastWakeAt: 0,
        onBattery: true,
        lowPowerMode: true,
      }),
    );
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    expect(readHostPowerState()).toBeNull();
    readFile.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect(readHostState()).toEqual({ sleep: null, power: null });
  });
});
