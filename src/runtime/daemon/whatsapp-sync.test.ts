import { afterEach, describe, expect, it, vi } from "vitest";
import { IngestRunSupersededError } from "./ingest-run.js";
import { buildWhatsAppRealtimeSnapshotFromEvent, ingestWhatsAppHistory } from "./whatsapp-sync.js";

describe("whatsapp realtime event routing", () => {
  it("preserves authenticated identity aliases for projection", () => {
    const identityAliases = [{ lid: "123@lid", pn: "1555@s.whatsapp.net" }];
    const data = { contacts: [{ jid: "123@lid" }] };
    expect(
      buildWhatsAppRealtimeSnapshotFromEvent({ event: "history_sync", identityAliases, data }),
    ).toEqual({ identityAliases, ...data });
  });
  it("turns call_upsert events into ingestible realtime snapshots", () => {
    const data = {
      callID: "call-1",
      chatJID: "12016824050@s.whatsapp.net",
      remoteJID: "12016824050@s.whatsapp.net",
      fromMe: true,
      timestamp: 1_710_000_000_000,
      durationSeconds: 61,
      status: "completed",
      medium: "audio",
    };
    expect(buildWhatsAppRealtimeSnapshotFromEvent({ event: "call_upsert", data })).toEqual({
      calls: [data],
    });
  });
});

function historyInput() {
  return {
    accountKey: "default",
    ingestStartedAt: 200,
    checkpoint: {
      source_cursor_json: '{"lastSyncAt":100}',
      sync_mode: "incremental" as const,
      last_success_at: 100,
      raw_ingest_watermark: 0,
      last_error_summary: null,
    },
    session: {
      resync: vi.fn().mockResolvedValue({
        hasMore: false,
        completedAt: 400,
        contacts: [{ jid: "123@s.whatsapp.net" }],
      }),
      requestHistoryBackfill: vi
        .fn()
        .mockResolvedValue({ requested: 1, failed: 0, queuedHistorySyncCount: 1 }),
    },
    listAnchors: () => [
      { chatJID: "123@s.whatsapp.net", messageID: "m", timestamp: 80, fromMe: false },
    ],
    assertRunStillOwned: vi.fn(),
    insertPage: vi.fn(),
  };
}

describe("WhatsApp helper history", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("resumes at the page limit without advancing the watermark or repeating backfill", async () => {
    vi.stubEnv("CUED_WHATSAPP_RESYNC_PAGE_BUDGET", "1");
    const input = historyInput();
    input.session.resync.mockResolvedValueOnce({
      hasMore: true,
      nextCursor: "next",
      completedAt: 300,
      contacts: [{ jid: "456@s.whatsapp.net" }],
    });
    const first = await ingestWhatsAppHistory(input);
    expect(first.lastSuccessAt).toBe(100);
    expect(first.bundle.sourceCursor).toMatchObject({
      lastSyncAt: 100,
      resyncCursor: "next",
      historyBackfillRequestedAt: expect.any(Number),
    });
    const next = await ingestWhatsAppHistory({
      ...input,
      ingestStartedAt: 350,
      checkpoint: {
        ...input.checkpoint,
        sync_mode: "full",
        source_cursor_json: JSON.stringify(first.bundle.sourceCursor),
      },
    });
    expect(input.session.resync).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: "next", sinceMs: 100 }),
    );
    expect(input.insertPage.mock.calls).toMatchObject([
      [[{ externalEntityId: "456@s.whatsapp.net" }]],
      [[{ externalEntityId: "123@s.whatsapp.net" }]],
    ]);
    expect(input.session.requestHistoryBackfill).toHaveBeenCalledOnce();
    expect(next.bundle.sourceCursor).toEqual({
      lastSyncAt: 400,
      historyBackfillRequestedAt: first.bundle.sourceCursor.historyBackfillRequestedAt,
    });
    expect(next.bundle.proofs[0]).toMatchObject({
      status: "complete",
      runStartedAt: 200,
      syncMode: "incremental",
      stats: { pageCount: 2, contactCount: 2, rawEventCount: 2 },
    });
  });

  it("leaves a failed backfill retryable while processing the history page", async () => {
    const input = historyInput();
    input.session.requestHistoryBackfill.mockRejectedValue(new Error("helper timed out"));
    const { bundle } = await ingestWhatsAppHistory(input);
    expect(bundle.sourceCursor).toEqual({ lastSyncAt: 400 });
    expect(bundle.diagnostics?.historyBackfill).toMatchObject({
      requested: 0,
      failed: 1,
      error: "helper timed out",
    });
    expect(input.insertPage).toHaveBeenCalledOnce();
  });

  it("never inserts a page returned after a source reset", async () => {
    const input = historyInput();
    input.session.resync.mockImplementationOnce(async () => {
      input.assertRunStillOwned.mockImplementation(() => {
        throw new IngestRunSupersededError("run");
      });
      return { hasMore: false, completedAt: 400, contacts: [{ jid: "123@s.whatsapp.net" }] };
    });
    await expect(ingestWhatsAppHistory(input)).rejects.toBeInstanceOf(IngestRunSupersededError);
    expect(input.insertPage).not.toHaveBeenCalled();
  });
});
