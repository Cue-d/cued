import { describe, expect, it, vi } from "vitest";
import {
  buildAdapterInvocationEnv,
  readAdapterInvocationEnv,
  selectAdapterInvocationProofs,
} from "../../core/invocation.js";
import type { Conversation, Message, MessagesResult } from "../api/index.js";
import { LinkedInRequestError } from "../api/request.js";
import { buildLinkedInSyncBundle } from "./bundle.js";

const lastSyncAt = 1_700_000_000_000;
const sourceCursor = { lastSyncAt, syncToken: "old" };
const self = { entityURN: "urn:li:fsd_profile:SELF", participantType: {} };

function message(conversationURN: string, index: number): Message {
  return {
    entityURN: `urn:li:fsd_message:${conversationURN}-${index}`,
    conversationURN,
    body: { text: "Hello" },
    sender: self,
    deliveredAt: lastSyncAt + 100 - index,
    messageBodyRenderFormat: "DEFAULT",
  };
}

function fixture(...names: string[]) {
  const conversations: Conversation[] = names.map((name) => ({
    title: name,
    entityURN: `urn:li:fsd_conversation:${name}`,
    conversationParticipants: [self],
    categories: ["PRIMARY_INBOX"],
    read: true,
    groupChat: false,
    lastReadAt: lastSyncAt,
    lastActivityAt: lastSyncAt + 99,
  }));
  const client = {
    fetchSelf: async () => self.entityURN,
    getConnections: async () => ({ connections: [] }),
    getConversations: vi.fn(async () => ({ conversations, syncToken: "next" })),
    getConversationsBefore: async () => ({ conversations: [] }),
    getMessages: vi.fn(async (id: string) => ({ messages: [message(id, 1)], prevCursor: "2" })),
    getMessagesWithPrevCursor: vi.fn<(id: string, cursor: string) => Promise<MessagesResult>>(),
    getMessagesBefore: vi.fn(async () => {
      throw new Error("Unexpected anchor request");
    }),
    getReactors: async () => [],
  };
  return { client, sourceCursor, loadProjectedReactions: () => new Map() };
}

function resume(bundle: Awaited<ReturnType<typeof buildLinkedInSyncBundle>>) {
  const proofs = selectAdapterInvocationProofs({
    platform: "linkedin",
    sourceCursor: bundle.sourceCursor,
    proofs: (bundle.proofs ?? []).map((proof) => ({
      scope_kind: proof.scope.kind,
      scope_key: proof.scope.key,
      proof_kind: proof.proofKind,
      status: proof.status,
      resume_cursor_json: JSON.stringify(proof.resumeCursor),
      coverage_json: null,
      stats_json: null,
      last_observed_at: proof.observedAt,
    })),
  });
  return readAdapterInvocationEnv(
    "linkedin",
    buildAdapterInvocationEnv({
      platform: "linkedin",
      checkpointSourceCursorJson: JSON.stringify(bundle.sourceCursor),
      proofs,
    }),
  );
}

describe("LinkedIn incremental catch-up", () => {
  it("follows cursors past empty pages, deduplicates overlap and stops at the cutoff", async () => {
    const options = fixture("One");
    const older = options.client.getMessagesWithPrevCursor;
    older
      .mockResolvedValueOnce({ messages: [], prevCursor: "3" })
      .mockResolvedValueOnce({
        messages: [{ ...message("placeholder", 0), deliveredAt: 0 }],
        prevCursor: "4",
      })
      .mockImplementationOnce(async (id) => ({
        messages: [message(id, 1), message(id, 2), message(id, 400_000)],
        prevCursor: "outside-window",
      }));
    const bundle = await buildLinkedInSyncBundle(options);
    expect(older).toHaveBeenCalledTimes(3);
    expect(
      bundle.rawEvents.filter((e) => e.entityKind === "message").map((e) => e.occurredAt),
    ).toEqual([lastSyncAt + 98, lastSyncAt + 99]);
    expect(bundle.sourceCursor).toMatchObject({ syncToken: "next" });
    expect(bundle.hasMore).toBe(false);
  });

  it("holds the watermark and token until every page-budgeted conversation resumes", async () => {
    const options = fixture("One", "Two");
    const { client } = options;
    client.getMessagesWithPrevCursor.mockImplementation(async (id, cursor) => ({
      messages: [message(id, Number(cursor))],
      prevCursor: cursor === "11" ? null : String(Number(cursor) + 1),
    }));
    const first = await buildLinkedInSyncBundle(options);
    expect(first.sourceCursor).toMatchObject(sourceCursor);
    expect(first.hasMore).toBe(true);
    expect(first.proofs?.filter((proof) => proof.status === "running")).toHaveLength(2);
    expect(client.getMessagesWithPrevCursor).toHaveBeenCalledTimes(18);
    const next = await buildLinkedInSyncBundle({
      ...options,
      ...resume(first),
    });
    expect(client.getConversations).toHaveBeenCalledOnce();
    expect(client.getMessages).toHaveBeenCalledTimes(2);
    expect(client.getMessagesWithPrevCursor).toHaveBeenCalledTimes(20);
    const messages = [...first.rawEvents, ...next.rawEvents].filter(
      (e) => e.entityKind === "message",
    );
    expect(messages).toHaveLength(22);
    expect(new Set(messages.map((m) => m.id)).size).toBe(22);
    expect(next.sourceCursor).toMatchObject({
      syncToken: "next",
      lastSyncAt: first.proofs?.[0]?.runStartedAt,
    });
    expect(next.hasMore).toBe(false);
    expect(next.proofs?.every((proof) => proof.status === "complete")).toBe(true);
  });

  it("restarts an expired saved cursor once without moving the account token", async () => {
    const options = fixture("One");
    const older = options.client.getMessagesWithPrevCursor;
    older.mockImplementation(async (id, cursor) => ({
      messages: [message(id, Number(cursor))],
      prevCursor: String(Number(cursor) + 1),
    }));
    const partial = await buildLinkedInSyncBundle(options);
    older.mockRejectedValueOnce(new LinkedInRequestError("expired", 400));
    const restart = await buildLinkedInSyncBundle({ ...options, ...resume(partial) });
    expect(restart.sourceCursor).toMatchObject(sourceCursor);
    expect(restart.hasMore).toBe(true);
    const retry = await buildLinkedInSyncBundle({ ...options, ...resume(restart) });
    expect(options.client.getMessages).toHaveBeenCalledTimes(2);
    older.mockRejectedValueOnce(new LinkedInRequestError("expired again", 400));
    await expect(buildLinkedInSyncBundle({ ...options, ...resume(retry) })).rejects.toThrow(
      "expired again",
    );
  });

  it("stops a cursor cycle spanning multiple workers without advancing the token", async () => {
    const options = fixture("One");
    // Eleven distinct cursors never repeat within the ten-page request budget.
    options.client.getMessagesWithPrevCursor.mockImplementation(async (_, cursor) => ({
      messages: [],
      prevCursor: String((Number(cursor) % 11) + 1),
    }));
    const first = await buildLinkedInSyncBundle(options);
    const stalled = await buildLinkedInSyncBundle({ ...options, ...resume(first) });
    expect(stalled.sourceCursor).toMatchObject(sourceCursor);
    await expect(buildLinkedInSyncBundle({ ...options, ...resume(stalled) })).rejects.toThrow(
      "stopped making progress",
    );
  });

  it("never returns an advanced checkpoint after a rejected or looping cursor", async () => {
    const options = fixture("One");
    const older = options.client.getMessagesWithPrevCursor;
    older.mockRejectedValueOnce(new LinkedInRequestError("invalid cursor", 400));
    await expect(buildLinkedInSyncBundle(options)).rejects.toThrow("invalid cursor");
    older.mockResolvedValueOnce({ messages: [], prevCursor: "2" });
    await expect(buildLinkedInSyncBundle(options)).rejects.toThrow("did not advance");
    older.mockResolvedValueOnce({ messages: [] });
    const replay = await buildLinkedInSyncBundle(options);
    expect(replay.sourceCursor).toMatchObject({ syncToken: "next" });
    expect(options.client.getConversations.mock.calls).toEqual([["old"], ["old"], ["old"]]);
  });
});
