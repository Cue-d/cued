import { createLogger } from "../../core/logging.js";
import { safeParseJsonRecord } from "../../db/codecs.js";
import type { CuedDatabase } from "../../db/database.js";
import type { SyncBundle } from "../../platforms/core/sync.js";
import type { WhatsAppRealtimeSessionLike } from "../../platforms/whatsapp/realtime/session.js";
import { buildWhatsAppRawEventsFromSnapshot } from "../../platforms/whatsapp/sync/events.js";
import {
  addWhatsAppResyncStats,
  buildWhatsAppMessagesProof,
  emptyWhatsAppResyncStats,
  mergeWhatsAppResyncCoverage,
  parseWhatsAppSourceCursor,
  selectWhatsAppHelperSinceMs,
  summarizeWhatsAppMessageCoverage,
} from "../../platforms/whatsapp/sync/proof.js";
import type {
  WhatsAppHelperEventEnvelope,
  WhatsAppHistoryBackfillAnchor,
  WhatsAppSnapshot,
} from "../../platforms/whatsapp/types.js";
import { getWhatsAppResyncPageBudget, now } from "./settings.js";

const whatsAppLogger = createLogger("whatsapp");

export function buildWhatsAppRealtimeSnapshotFromEvent(
  event: WhatsAppHelperEventEnvelope,
): WhatsAppSnapshot | null {
  switch (event.event) {
    case "contact_upsert":
      return {
        identityAliases: event.identityAliases,
        contacts: [event.data as WhatsAppHelperEventEnvelope<"contact_upsert">["data"]],
      };
    case "chat_upsert":
      return {
        identityAliases: event.identityAliases,
        chats: [event.data as WhatsAppHelperEventEnvelope<"chat_upsert">["data"]],
      };
    case "message_upsert":
      return {
        identityAliases: event.identityAliases,
        messages: [event.data as WhatsAppHelperEventEnvelope<"message_upsert">["data"]],
      };
    case "call_upsert":
      return {
        identityAliases: event.identityAliases,
        calls: [event.data as WhatsAppHelperEventEnvelope<"call_upsert">["data"]],
      };
    case "history_sync":
      return {
        ...(event.data as WhatsAppHelperEventEnvelope<"history_sync">["data"]),
        identityAliases: event.identityAliases,
      };
    default:
      return null;
  }
}

type HistoryInput = {
  session: Pick<WhatsAppRealtimeSessionLike, "resync" | "requestHistoryBackfill">;
  accountKey: string;
  checkpoint: ReturnType<CuedDatabase["getCheckpoint"]>;
  ingestStartedAt: number;
  listAnchors: () => WhatsAppHistoryBackfillAnchor[];
  assertRunStillOwned: () => void;
  insertPage: (events: SyncBundle["rawEvents"]) => Promise<void>;
};

async function requestBackfill({ session, listAnchors, accountKey }: HistoryInput) {
  const anchors = listAnchors();
  if (anchors.length === 0) return;
  const requestedAt = now();
  try {
    const result = await session.requestHistoryBackfill({ anchors, limit: 50, waitMs: 10_000 });
    return {
      requestedAt,
      diagnostics: {
        requested: result.requested,
        failed: result.failed,
        queuedHistorySyncCount: result.queuedHistorySyncCount,
        lastHistorySyncAt: result.lastHistorySyncAt ?? null,
        lastHistoryNotificationAt: result.lastHistoryNotificationAt ?? null,
        errors: result.errors?.slice(0, 5) ?? [],
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    whatsAppLogger.warn("history backfill request failed", { accountKey, error: message });
    return { diagnostics: { requested: 0, failed: anchors.length, error: message } };
  }
}

/** Stream pages into the sliced writer. The daemon commits proof and checkpoint
 * metadata only after checking ownership again. */
export async function ingestWhatsAppHistory(input: HistoryInput) {
  const { accountKey, session, checkpoint, assertRunStillOwned } = input;
  const previous = parseWhatsAppSourceCursor(
    safeParseJsonRecord(checkpoint?.source_cursor_json, "sync_checkpoints.source_cursor_json"),
  );
  let cursor = previous.resyncCursor ?? null;
  const syncMode = cursor
    ? (previous.resyncSyncMode ?? checkpoint?.sync_mode ?? "full")
    : checkpoint?.source_cursor_json
      ? "incremental"
      : "full";
  const sinceMs = selectWhatsAppHelperSinceMs({
    cursor,
    sourceCursor: previous,
    syncMode,
    checkpointLastSuccessAt: checkpoint?.last_success_at,
  });
  const resyncStartedAt = previous.resyncStartedAt ?? input.ingestStartedAt;
  const pageBudget = getWhatsAppResyncPageBudget();
  let stats = previous.resyncStats ?? emptyWhatsAppResyncStats();
  let coverage = previous.resyncCoverage ?? { oldestMessageAt: null, newestMessageAt: null };
  const backfill =
    !cursor && previous.historyBackfillRequestedAt == null
      ? await requestBackfill(input)
      : undefined;
  const historyBackfillRequestedAt = previous.historyBackfillRequestedAt ?? backfill?.requestedAt;

  let adapterFetchMs = 0;
  let pageCount = 0;
  let hasMore: boolean;
  let completedAt: number;
  do {
    // The run can be reclaimed during a helper call or between insert slices.
    // Check before requesting another page and before writing any fetched rows.
    assertRunStillOwned();
    const started = now();
    const page = await session.resync({ cursor, sinceMs, limit: 1000 });
    assertRunStillOwned();
    adapterFetchMs += now() - started;
    pageCount++;
    const events = buildWhatsAppRawEventsFromSnapshot({ accountKey, snapshot: page });
    stats = addWhatsAppResyncStats(stats, {
      pageCount: 1,
      contactCount: page.contacts?.length ?? 0,
      chatCount: page.chats?.length ?? 0,
      messageCount: page.messages?.length ?? 0,
      rawEventCount: events.length,
    });
    coverage = mergeWhatsAppResyncCoverage(
      coverage,
      summarizeWhatsAppMessageCoverage(page.messages ?? []),
    );
    completedAt = page.completedAt ?? now();
    hasMore = page.hasMore;
    cursor = page.nextCursor ?? null;
    await input.insertPage(events);
  } while (hasMore && pageCount < pageBudget);

  const bundle = {
    sourceAccounts: [{ platform: "whatsapp", accountKey, displayName: "WhatsApp" }],
    syncMode,
    hasMore,
    diagnostics: backfill ? { historyBackfill: backfill.diagnostics } : undefined,
    continuation: hasMore
      ? {
          reason: "account_pagination",
          detail: "WhatsApp helper resync page remains",
          scope: { kind: "account", key: "messages", proofKind: "messages" },
        }
      : undefined,
    sourceCursor: {
      ...(previous.desktopDb ? { desktopDb: previous.desktopDb } : {}),
      ...(historyBackfillRequestedAt != null ? { historyBackfillRequestedAt } : {}),
      lastSyncAt: hasMore ? (previous.lastSyncAt ?? checkpoint?.last_success_at) : completedAt,
      ...(hasMore
        ? {
            resyncCursor: cursor,
            resyncSinceMs: sinceMs,
            resyncStartedAt,
            resyncSyncMode: syncMode,
            resyncStats: stats,
            resyncCoverage: coverage,
          }
        : {}),
    },
    proofs: [
      buildWhatsAppMessagesProof({
        accountKey,
        syncMode,
        observedAt: now(),
        runStartedAt: resyncStartedAt,
        hasMore,
        nextCursor: cursor,
        sinceMs,
        completedAt,
        stats,
        coverage,
      }),
    ],
  } satisfies Omit<SyncBundle, "rawEvents">;
  return {
    bundle,
    adapterFetchMs,
    lastSuccessAt: hasMore ? (checkpoint?.last_success_at ?? completedAt) : completedAt,
  };
}
