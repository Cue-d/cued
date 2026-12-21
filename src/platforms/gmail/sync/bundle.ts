import { mapWithConcurrency } from "../../../core/utils/async.js";
import type { SyncBundle } from "../../core/sync.js";
import {
  GmailClient,
  type GmailHistoryListPage,
  type GmailHistoryMessageRef,
  type GmailMessage,
  type GmailProfile,
  isGmailNotFoundError,
} from "../api/client.js";
import { buildGmailRawEvents } from "./events.js";

const DEFAULT_PAGE_SIZE = Number(process.env.CUED_GMAIL_PAGE_SIZE ?? "50");
const DEFAULT_PAGE_BUDGET = Number(process.env.CUED_GMAIL_PAGE_BUDGET ?? "5");
const DEFAULT_FETCH_CONCURRENCY = Number(process.env.CUED_GMAIL_FETCH_CONCURRENCY ?? "8");

export interface GmailSourceCursor {
  emailAddress?: string;
  historyId?: string | null;
  pageToken?: string | null;
  phase?: "historical" | "incremental";
  historicalSyncComplete?: boolean;
  listedMessageCount?: number;
  fetchedMessageCount?: number;
  pageCount?: number;
  startedAt?: number;
  lastSyncAt?: number;
  oldestMessageInternalDate?: number | null;
  newestMessageInternalDate?: number | null;
}

function positiveInt(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function parseCursor(raw: unknown): GmailSourceCursor {
  return raw && typeof raw === "object" ? (raw as GmailSourceCursor) : {};
}

function internalDate(message: GmailMessage): number | null {
  const parsed = Number(message.internalDate);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function collectMessageDateBounds(
  messages: GmailMessage[],
  bounds: {
    oldestMessageInternalDate: number | null;
    newestMessageInternalDate: number | null;
  },
): { oldestMessageInternalDate: number | null; newestMessageInternalDate: number | null } {
  let { oldestMessageInternalDate, newestMessageInternalDate } = bounds;
  for (const message of messages) {
    const value = internalDate(message);
    if (value == null) continue;
    oldestMessageInternalDate =
      oldestMessageInternalDate == null ? value : Math.min(oldestMessageInternalDate, value);
    newestMessageInternalDate =
      newestMessageInternalDate == null ? value : Math.max(newestMessageInternalDate, value);
  }
  return { oldestMessageInternalDate, newestMessageInternalDate };
}

function extractAddedMessageRefs(history: Awaited<ReturnType<GmailClient["listHistory"]>>) {
  const refs = new Map<string, GmailHistoryMessageRef>();
  for (const record of history.history ?? []) {
    for (const added of record.messagesAdded ?? []) {
      refs.set(added.message.id, added.message);
    }
  }
  return [...refs.values()];
}

async function fetchExistingMessages(
  client: GmailClient,
  refs: Array<{ id: string }>,
  concurrency: number,
): Promise<GmailMessage[]> {
  const fetched = await mapWithConcurrency(refs, concurrency, async (entry) => {
    try {
      return await client.getMessage(entry.id);
    } catch (error) {
      if (isGmailNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  });
  return fetched.filter((message): message is GmailMessage => message !== null);
}

export async function buildGmailSyncBundle(
  input: {
    accountKey?: string;
    sourceCursor?: unknown;
    pageBudget?: number;
    pageSize?: number;
    fetchConcurrency?: number;
  } = {},
): Promise<SyncBundle> {
  const accountKey = input.accountKey ?? process.env.CUED_ACCOUNT_KEY ?? "default";
  const cursor = parseCursor(input.sourceCursor);
  const pageBudget = positiveInt(input.pageBudget ?? DEFAULT_PAGE_BUDGET, 5);
  const pageSize = positiveInt(input.pageSize ?? DEFAULT_PAGE_SIZE, 50);
  const fetchConcurrency = positiveInt(input.fetchConcurrency ?? DEFAULT_FETCH_CONCURRENCY, 8);
  const observedAt = Date.now();
  const client = GmailClient.fromKeychain(accountKey);
  const profile = await client.getProfile();
  return buildPageBundle(
    { client, profile, accountKey, observedAt, pageSize, fetchConcurrency },
    // A page token without the original snapshot cannot be resumed safely.
    cursor.historyId?.trim() ? cursor : {},
    pageBudget,
  );
}

async function buildPageBundle(
  context: {
    client: GmailClient;
    profile: GmailProfile;
    accountKey: string;
    observedAt: number;
    pageSize: number;
    fetchConcurrency: number;
  },
  cursor: GmailSourceCursor,
  pageBudget: number,
): Promise<SyncBundle> {
  const { client, profile, accountKey, observedAt, pageSize, fetchConcurrency } = context;
  const startedAt = cursor.startedAt ?? observedAt;
  const emailAddress = profile.emailAddress;
  const incremental = cursor.historicalSyncComplete === true && cursor.phase === "incremental";
  const syncMode = incremental ? "incremental" : "full";
  // Keep the snapshot from before the first messages.list page so that the
  // next incremental run can pick up mail that arrived during the full sync.
  const startHistoryId = cursor.historyId?.trim() || profile.historyId?.trim();
  if (!startHistoryId) throw new Error("Gmail sync is missing a start historyId");
  let latestHistoryId = startHistoryId;
  let pageToken = cursor.pageToken ?? null;
  let hasMore = false;
  let listedMessageCount = cursor.listedMessageCount ?? 0;
  let pageCount = cursor.pageCount ?? 0;
  const messages: GmailMessage[] = [];

  for (let pageIndex = 0; pageIndex < pageBudget; pageIndex += 1) {
    const options = { pageToken, maxResults: pageSize };
    let refs: GmailHistoryMessageRef[];
    if (incremental) {
      let page: GmailHistoryListPage;
      try {
        page = await client.listHistory({ ...options, startHistoryId });
      } catch (error) {
        if (!isGmailNotFoundError(error)) throw error;
        // Gmail requires a full sync on history.list 404. A fresh cursor drops
        // stale page tokens and coverage, and cannot enter this branch again.
        return buildPageBundle(context, {}, pageBudget - pageIndex);
      }
      if (!page || typeof page !== "object" || Array.isArray(page)) {
        throw new Error("Invalid Gmail history response");
      }
      latestHistoryId = page.historyId ?? latestHistoryId;
      refs = extractAddedMessageRefs(page);
      pageToken = page.nextPageToken ?? null;
    } else {
      const page = await client.listMessages(options);
      refs = page.messages ?? [];
      pageToken = page.nextPageToken ?? null;
    }

    listedMessageCount += refs.length;
    pageCount += 1;
    messages.push(...(await fetchExistingMessages(client, refs, fetchConcurrency)));
    hasMore = Boolean(pageToken);
    if (!hasMore) break;
  }

  const rawEvents = buildGmailRawEvents({ accountKey, emailAddress, messages, observedAt });
  const fetchedMessageCount = (cursor.fetchedMessageCount ?? 0) + messages.length;
  const bounds = collectMessageDateBounds(messages, {
    oldestMessageInternalDate: cursor.oldestMessageInternalDate ?? null,
    newestMessageInternalDate: cursor.newestMessageInternalDate ?? null,
  });
  // Gmail history page tokens must be paired with the original history ID.
  const historyId = incremental && hasMore ? startHistoryId : latestHistoryId;
  const historicalSyncComplete = incremental || !hasMore;
  const sourceCursor: GmailSourceCursor = {
    ...(incremental ? cursor : { startedAt }),
    emailAddress,
    historyId,
    pageToken: incremental || hasMore ? pageToken : null,
    phase: historicalSyncComplete ? "incremental" : "historical",
    historicalSyncComplete,
    listedMessageCount,
    fetchedMessageCount,
    pageCount,
    ...bounds,
  };
  if (!hasMore) sourceCursor.lastSyncAt = observedAt;

  return {
    sourceAccounts: [{ platform: "gmail", accountKey, displayName: emailAddress }],
    rawEvents,
    sourceCursor,
    syncMode,
    hasMore,
    continuation: hasMore
      ? {
          reason: "account_pagination",
          detail: incremental
            ? "Gmail incremental history page token remains"
            : "Gmail historical message page token remains",
        }
      : undefined,
    proofs: [
      {
        scope: {
          kind: "account",
          key: "all_mail_except_spam_trash",
          displayName: "All Gmail mail except spam and trash",
          metadata: { emailAddress },
        },
        proofKind: "messages",
        status: hasMore ? "running" : "complete",
        syncMode,
        observedAt,
        runStartedAt: startedAt,
        completedAt: hasMore ? null : observedAt,
        resumeCursor: hasMore ? sourceCursor : null,
        coverage: {
          emailAddress,
          historyId,
          historicalSyncComplete,
          ...bounds,
        },
        stats: {
          listedMessageCount,
          fetchedMessageCount,
          rawEventCount: rawEvents.length,
          pageCount,
          pageSize,
          fetchConcurrency,
          messagesTotal: profile.messagesTotal ?? null,
          threadsTotal: profile.threadsTotal ?? null,
        },
      },
    ],
  };
}
