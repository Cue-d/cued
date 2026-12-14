import { describe, expect, it } from "vitest";
import { SlackHelperError } from "../helper/client.js";
import type { SlackTransport } from "../transport.js";
import { buildSlackSyncBundle, type SlackSourceCursor } from "./bundle.js";

function createClient(
  overrides: Pick<SlackTransport, "listConversations" | "getHistory">,
): SlackTransport {
  return {
    async testAuth() {
      return { ok: true, team_id: "T", user_id: "SELF" };
    },
    async listUsers() {
      return { users: [] };
    },
    async getConversationMembers() {
      return { members: [] };
    },
    async getReplies() {
      return { messages: [], hasMore: false };
    },
    ...overrides,
  };
}

describe("Slack durable initial history coverage", () => {
  it("repairs legacy empty-window proofs across pages and never repeats empty backfills", async () => {
    const calls: Array<{ channel: string; oldest?: string }> = [];
    const client = createClient({
      async listConversations(types, cursor) {
        if (!types.includes("im")) return { conversations: [] };
        return cursor
          ? { conversations: [{ id: "D3", is_im: true }] }
          : {
              conversations: [
                { id: "D1", is_im: true },
                { id: "D2", is_im: true },
              ],
              nextCursor: "page2",
            };
      },
      async getHistory(channel, options) {
        calls.push({ channel, oldest: options?.oldest });
        return {
          messages:
            channel === "D2" || options?.oldest
              ? []
              : [
                  {
                    type: "message",
                    subtype: "bot_message",
                    bot_id: "BOT",
                    text: "old fixture",
                    ts: "1700000000.000001",
                  },
                ],
          hasMore: false,
        };
      },
    });
    let sourceCursor: SlackSourceCursor = {
      teamId: "T",
      selfUserId: "SELF",
      lastSyncAt: 1_780_000_000_000,
      knownConversationIds: ["D1", "D2", "D3"],
    };
    const durable = new Set<string>();
    let imported = 0;
    for (let run = 0; run < 8; run++) {
      const bundle = await buildSlackSyncBundle({
        client,
        sourceCursor,
        apiPageBudget: 1,
        syncProofs: ["D1", "D2", "D3"].map((scopeKey) => ({
          scopeKind: "conversation",
          scopeKey,
          proofKind: "messages",
          status: "complete",
          coverage: null,
        })),
      });
      sourceCursor = bundle.sourceCursor as SlackSourceCursor;
      imported += bundle.rawEvents.filter((event) => event.entityKind === "message").length;
      for (const proof of bundle.proofs ?? [])
        if (proof.proofKind === "history") durable.add(proof.scope.key);
      if (!bundle.hasMore) break;
    }
    expect(imported).toBe(2);
    expect([...durable].sort()).toEqual(["D1", "D2", "D3"]);
    expect(sourceCursor.hydratedConversationIds).toEqual(["D1", "D2", "D3"]);
    expect(calls.filter((call) => !call.oldest).map((call) => call.channel)).toEqual([
      "D1",
      "D2",
      "D3",
    ]);
    const next = await buildSlackSyncBundle({ client, sourceCursor });
    expect(next.syncMode).toBe("incremental");
    expect(next.proofs?.some((proof) => proof.proofKind === "history")).toBe(false);
    expect(calls.filter((call) => !call.oldest)).toHaveLength(3);
  });
  it("preserves the incremental watermark while repairing another channel", async () => {
    const checkpoint = 1_710_000_000_000;
    const missedMessageTs = "1710000600.000001";
    const client = createClient({
      async listConversations(types) {
        return {
          conversations: types.includes("im")
            ? [
                { id: "A", is_im: true },
                { id: "B", is_im: true },
              ]
            : [],
        };
      },
      async getHistory(channel, options) {
        return {
          messages:
            channel === "A" && Number(options?.oldest ?? 0) < Number(missedMessageTs)
              ? [{ type: "message", user: "U", text: "catchup", ts: missedMessageTs }]
              : [],
          hasMore: false,
        };
      },
    });
    let sourceCursor: SlackSourceCursor = {
      teamId: "T",
      selfUserId: "SELF",
      lastSyncAt: checkpoint,
      knownConversationIds: ["A", "B"],
      hydratedConversationIds: ["A"],
    };
    for (let run = 0; run < 5; run++) {
      const repair = await buildSlackSyncBundle({ client, sourceCursor });
      sourceCursor = repair.sourceCursor as SlackSourceCursor;
      expect(sourceCursor.lastSyncAt).toBe(checkpoint);
      if (!repair.hasMore) break;
    }
    expect(sourceCursor.scan).toBeUndefined();
    expect(sourceCursor.hydratedConversationIds).toEqual(["A", "B"]);
    const catchup = await buildSlackSyncBundle({ client, sourceCursor });
    expect(catchup.syncMode).toBe("incremental");
    expect(catchup.rawEvents.filter((event) => event.entityKind === "message")).toHaveLength(1);
    expect((catchup.sourceCursor as SlackSourceCursor).lastSyncAt).toBeGreaterThan(checkpoint);
  });

  it("restarts an expired repair page without applying stale conversation positions", async () => {
    const checkpoint = 1710000000000;
    let expired = false;
    const client = createClient({
      async listConversations(types, cursor) {
        if (types.includes("im")) return { conversations: [] };
        if (expired && cursor)
          throw new SlackHelperError("expired", { slackCode: "invalid_cursor" });
        if (expired) return { conversations: [{ id: "C0" }, { id: "C3" }] };
        if (!cursor) return { conversations: [{ id: "C1" }], nextCursor: "page-two" };
        return { conversations: [{ id: "C2" }, { id: "C3" }] };
      },
      async getHistory(id) {
        if (id === "C3" && !expired) return { messages: [], hasMore: true, nextCursor: "history" };
        return { messages: [], hasMore: false };
      },
    });
    const first = await buildSlackSyncBundle({
      client,
      sourceCursor: { lastSyncAt: checkpoint, hydratedConversationIds: ["C1", "C2"] },
    });
    const repair = await buildSlackSyncBundle({
      client,
      sourceCursor: first.sourceCursor,
      apiPageBudget: 1,
    });
    expect(repair.sourceCursor).toMatchObject({
      lastSyncAt: checkpoint,
      scan: {
        mode: "full",
        conversationCursor: "page-two",
        conversationIndex: 1,
        activeConversationId: "C3",
      },
    });
    expired = true;
    const restarted = await buildSlackSyncBundle({ client, sourceCursor: repair.sourceCursor });
    expect(restarted.sourceCursor).toMatchObject({
      lastSyncAt: checkpoint,
      scan: { conversationCursor: null },
      hydratedConversationIds: ["C0", "C1", "C2"],
    });
    const final = await buildSlackSyncBundle({ client, sourceCursor: restarted.sourceCursor });
    expect(final.sourceCursor).toMatchObject({
      lastSyncAt: checkpoint,
      hydratedConversationIds: ["C0", "C1", "C2", "C3"],
    });
  });

  it("catches up past an inaccessible channel, then retries its history on a later poll", async () => {
    const lastSyncAt = 1710000000000;
    const history: string[] = [];
    let blocked = true;
    const client = createClient({
      async listConversations(types, cursor) {
        if (types.includes("im")) return { conversations: [] };
        const id = cursor ?? "C1";
        return {
          conversations: [{ id }],
          nextCursor: id === "C1" ? "C2" : id === "C2" ? "C3" : undefined,
        };
      },
      async getHistory(id) {
        history.push(id);
        if (id === "C2" && blocked)
          throw new SlackHelperError("blocked", { slackCode: "not_in_channel" });
        return { messages: [], hasMore: false };
      },
    });
    let sourceCursor: unknown = { lastSyncAt, hydratedConversationIds: ["C1", "C3"] };
    for (let run = 0; run < 9 && !history.includes("C3"); run++) {
      sourceCursor = (await buildSlackSyncBundle({ client, sourceCursor })).sourceCursor;
    }
    expect(history.filter((id) => id === "C2")).toHaveLength(1);
    expect(sourceCursor).toMatchObject({ hydratedConversationIds: ["C1", "C3"] });
    expect((sourceCursor as SlackSourceCursor).lastSyncAt).toBeGreaterThan(lastSyncAt);
    blocked = false;
    for (let run = 0; run < 2; run++)
      sourceCursor = (await buildSlackSyncBundle({ client, sourceCursor })).sourceCursor;
    expect(sourceCursor).toMatchObject({ hydratedConversationIds: ["C1", "C2", "C3"] });
  });

  it("restarts only the expired family and bounds repeating continuations", async () => {
    const calls: string[] = [];
    const client = createClient({
      async listConversations(types, cursor) {
        calls.push(cursor ?? types);
        if (types.includes("im")) return { conversations: [] };
        if (cursor === "expired" && calls.length === 3)
          throw new SlackHelperError("expired", { slackCode: "invalid_cursor" });
        return {
          conversations: [],
          nextCursor: cursor === "expired" ? "other" : "expired",
        };
      },
      async getHistory() {
        return { messages: [], hasMore: false };
      },
    });
    const lastSyncAt = 1710000000000;
    const first = await buildSlackSyncBundle({ client, lastSyncAt });
    const retried = await buildSlackSyncBundle({ client, sourceCursor: first.sourceCursor });
    expect(calls).toEqual([
      "im,mpim",
      "public_channel,private_channel",
      "expired",
      "public_channel,private_channel",
    ]);
    expect(retried.sourceCursor).toMatchObject({ lastSyncAt });
    const continued = await buildSlackSyncBundle({ client, sourceCursor: retried.sourceCursor });
    expect(continued.sourceCursor).toMatchObject({ lastSyncAt });
    const later = await buildSlackSyncBundle({ client, sourceCursor: continued.sourceCursor });
    expect(later.sourceCursor).toMatchObject({ lastSyncAt });
    await expect(
      buildSlackSyncBundle({ client, sourceCursor: later.sourceCursor }),
    ).rejects.toThrow("stopped making progress");
  });

  it("advances discovery only after the repair page finishes and rejects a looping next page", async () => {
    const lastSyncAt = 1710000000000;
    const client = createClient({
      async listConversations(types, cursor) {
        if (types.includes("im")) return { conversations: [] };
        if (!cursor) return { conversations: [{ id: "C1" }], nextCursor: "page2" };
        if (cursor === "page2")
          return { conversations: [{ id: "C2" }, { id: "C2b" }], nextCursor: "page3" };
        return { conversations: [{ id: "C3" }], nextCursor: "page3" };
      },
      async getHistory() {
        return { messages: [], hasMore: false };
      },
    });
    let sourceCursor: unknown = { lastSyncAt, hydratedConversationIds: ["C1", "C3"] };
    for (const cursor of ["page2", "page2", "page3"]) {
      const bundle = await buildSlackSyncBundle({ client, sourceCursor });
      sourceCursor = bundle.sourceCursor;
      expect(sourceCursor).toMatchObject({
        lastSyncAt,
        scan: { discovery: { channels: { cursor } } },
      });
    }
    expect(sourceCursor).toMatchObject({ hydratedConversationIds: ["C1", "C2", "C2b", "C3"] });
    await expect(buildSlackSyncBundle({ client, sourceCursor })).rejects.toThrow(
      "stopped making progress",
    );
  });

  it("fails closed when a reissued cursor expires again", async () => {
    const client = createClient({
      async listConversations(types, cursor) {
        if (types.includes("im")) return { conversations: [] };
        if (cursor) throw new SlackHelperError("expired", { slackCode: "invalid_cursor" });
        return { conversations: [], nextCursor: "same" };
      },
      async getHistory() {
        return { messages: [], hasMore: false };
      },
    });
    const lastSyncAt = 1710000000000;
    const first = await buildSlackSyncBundle({ client, lastSyncAt });
    const retry = await buildSlackSyncBundle({ client, sourceCursor: first.sourceCursor });
    expect(retry.sourceCursor).toMatchObject({ lastSyncAt });
    await expect(
      buildSlackSyncBundle({ client, sourceCursor: retry.sourceCursor }),
    ).rejects.toThrow("expired");
  });
});
