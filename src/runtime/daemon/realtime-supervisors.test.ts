import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { openCuedDatabase } from "../../db/database.js";
import * as sessions from "./realtime-sessions.js";
import { createRealtimeSupervisors } from "./realtime-supervisors.js";
import { AutoSyncPacing } from "./sync-pacing.js";

function supervisors(running = () => true) {
  const db = openCuedDatabase();
  onTestFinished(() => db.close());
  return createRealtimeSupervisors({
    db,
    schedulers: { wakeIngest: vi.fn() },
    autoSyncPacing: new AutoSyncPacing(),
    shouldRunRealtimePlatform: (platform) => running() && platform !== "signal",
    signalReconnectSyncCooldownMs: 0,
    handleSlackRealtimeEvent: vi.fn(),
    handleDiscordRealtimeEvent: vi.fn(),
    ingestLinkedInRealtimeEnvelope: vi.fn(),
    ingestSignalRealtimeMessages: vi.fn(),
    handleWhatsAppRealtimeEvent: vi.fn(),
  });
}

describe("realtime session reconciliation", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lets WhatsApp recovery await the active read and collapses a burst into one fresh pass", async () => {
    const desired = [{ accountKey: "new", storeDir: "store", helperPath: "helper" }];
    const collect = vi
      .spyOn(sessions, "collectDesiredWhatsAppSessions")
      .mockResolvedValueOnce({ desired: [], degraded: [] })
      .mockResolvedValue({ desired, degraded: [] });
    const { reconcileRealtime, whatsAppRealtime } = supervisors();
    const apply = vi.spyOn(whatsAppRealtime, "reconcile").mockImplementation(() => {});

    const first = reconcileRealtime.whatsapp();
    expect(first).toBeInstanceOf(Promise);
    const recovery = whatsAppRealtime.waitForConnected("new", 0);
    expect(reconcileRealtime.whatsapp()).toBe(first);
    expect(collect).toHaveBeenCalledTimes(1);

    await first;
    await recovery;
    expect(collect).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls).toEqual([
      [[], []],
      [desired, []],
    ]);
  });

  it("drops in-flight results and queued reads once shutdown starts", async () => {
    const collect = vi
      .spyOn(sessions, "collectDesiredSlackSessions")
      .mockResolvedValue({ desired: [], degraded: [] });
    let running = true;
    const { reconcileRealtime, slackRealtime } = supervisors(() => running);
    const apply = vi.spyOn(slackRealtime, "reconcile");
    const pending = reconcileRealtime.slack();
    reconcileRealtime.slack();
    running = false;
    slackRealtime.stopAll();
    await pending;
    expect(collect).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("reconciles enabled platforms independently and retries queued work after a failed read", async () => {
    const slack = vi
      .spyOn(sessions, "collectDesiredSlackSessions")
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue({ desired: [], degraded: [] });
    const signal = vi.spyOn(sessions, "collectDesiredSignalSessions");
    const discord = vi.spyOn(sessions, "collectDesiredDiscordSessions");
    const linkedin = vi.spyOn(sessions, "collectDesiredLinkedInSessions");
    const whatsapp = vi.spyOn(sessions, "collectDesiredWhatsAppSessions");
    const realtime = supervisors();
    const stop = vi.spyOn(realtime.signalRealtime, "stopAll");
    const apply = vi.spyOn(realtime.slackRealtime, "reconcile");

    realtime.requestAllRealtimeReconciles();
    expect(stop).toHaveBeenCalledOnce();
    expect(signal).not.toHaveBeenCalled();
    for (const read of [slack, discord, linkedin, whatsapp]) expect(read).toHaveBeenCalledOnce();
    await realtime.reconcileRealtime.slack();
    await setImmediate();
    expect(slack).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledOnce();
  });
});
