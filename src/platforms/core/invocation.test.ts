import { describe, expect, it, vi } from "vitest";
import { buildAdapterInvocationEnv, readAdapterInvocationEnv } from "./invocation.js";

describe("adapter invocation env", () => {
  it("preserves legacy cursor env vars while adding generic cursor env", () => {
    const env = buildAdapterInvocationEnv({
      platform: "linkedin",
      readProofs: () => [],
      checkpointSourceCursorJson: JSON.stringify({
        lastSyncAt: 123,
        syncToken: "sync-token",
      }),
    });

    expect(env).toEqual({
      CUED_SYNC_SOURCE_CURSOR: JSON.stringify({
        lastSyncAt: 123,
        syncToken: "sync-token",
      }),
      CUED_LINKEDIN_SOURCE_CURSOR: JSON.stringify({
        lastSyncAt: 123,
        syncToken: "sync-token",
      }),
      CUED_LINKEDIN_LAST_SYNC_AT: "123",
      CUED_LINKEDIN_SYNC_TOKEN: "sync-token",
    });
  });

  it("serializes proof rows for generic and Discord legacy proof env", () => {
    const env = buildAdapterInvocationEnv({
      platform: "discord",
      readProofs: () => [
        {
          scope_kind: "conversation",
          scope_key: "dm-1",
          proof_kind: "messages",
          status: "running",
          resume_cursor_json: JSON.stringify({ before: "100" }),
          coverage_json: JSON.stringify({ newestMessageId: "200" }),
          stats_json: JSON.stringify({ threadRootCount: 3 }),
          last_observed_at: 456,
        },
      ],
    });

    const parsed = JSON.parse(env.CUED_SYNC_PROOFS ?? "[]");
    expect(parsed).toEqual([
      {
        scopeKind: "conversation",
        scopeKey: "dm-1",
        proofKind: "messages",
        status: "running",
        resumeCursor: { before: "100" },
        coverage: { newestMessageId: "200" },
        stats: { threadRootCount: 3 },
        lastObservedAt: 456,
      },
    ]);
    expect(env.CUED_DISCORD_SYNC_PROOFS).toBe(env.CUED_SYNC_PROOFS);
  });

  it("reads generic invocation env when platform legacy env is absent", () => {
    expect(
      readAdapterInvocationEnv("slack", {
        CUED_SYNC_SOURCE_CURSOR: JSON.stringify({ lastSyncAt: 123 }),
        CUED_SYNC_PROOFS: JSON.stringify([{ scopeKey: "C1", proofKind: "messages" }]),
      }),
    ).toEqual({
      sourceCursor: { lastSyncAt: 123 },
      syncProofs: [{ scopeKey: "C1", proofKind: "messages" }],
    });
  });

  it("skips Slack proof reads except when resuming a specific conversation", () => {
    const readProofs = vi.fn(() => [
      proofRow("conversation", "C1", "messages", "complete"),
      proofRow("conversation", "C1", "replies", "running"),
      proofRow("conversation", "C1", "participants", "complete"),
    ]);
    const platform = "slack";
    expect(buildAdapterInvocationEnv({ platform, readProofs }).CUED_SYNC_PROOFS).toBeUndefined();
    expect(readProofs).not.toHaveBeenCalled();

    const env = buildAdapterInvocationEnv({
      platform,
      readProofs,
      checkpointSourceCursorJson: JSON.stringify({ scan: { activeConversationId: "C1" } }),
    });
    expect(readProofs).toHaveBeenCalledWith({ scope: { kind: "conversation", key: "C1" } });
    expect(readAdapterInvocationEnv(platform, env).syncProofs).toMatchObject([
      { proofKind: "messages", status: "complete" },
      { proofKind: "replies", status: "running" },
    ]);
  });

  it("bounds LinkedIn invocation proofs to active account and message resume state", () => {
    const proofs = [
      proofRow("account", "default", "discovery", "running"),
      proofRow("conversation", "urn:li:fs_conversation:CONV_LONG", "messages", "running"),
      proofRow("conversation", "urn:li:fs_conversation:OTHER", "messages", "running"),
      proofRow("conversation", "urn:li:fs_conversation:CONV_LONG", "discovery", "complete"),
    ];

    const readProofs = vi.fn(() => proofs);
    const activeConversation = { entityURN: "urn:li:fsd_conversation:CONV_LONG" };
    const resume = (scan: object) => {
      const env = buildAdapterInvocationEnv({
        platform: "linkedin",
        readProofs,
        checkpointSourceCursorJson: JSON.stringify({ scan }),
      });
      return readAdapterInvocationEnv("linkedin", env).syncProofs;
    };
    expect(resume({ activeConversation })).toMatchObject([
      { scopeKey: "default" },
      { scopeKey: "urn:li:fs_conversation:CONV_LONG" },
    ]);
    expect(readProofs).toHaveBeenCalledWith({ status: "running" });
    expect(
      resume({
        mode: "incremental",
        activeConversation,
        pendingConversations: [{ entityURN: "urn:li:msg_conversation:OTHER" }],
      }),
    ).toMatchObject([
      { scopeKey: "default" },
      { scopeKey: "urn:li:fs_conversation:CONV_LONG" },
      { scopeKey: "urn:li:fs_conversation:OTHER" },
    ]);
  });
});

function proofRow(scopeKind: string, scopeKey: string, proofKind: string, status: string) {
  return {
    scope_kind: scopeKind,
    scope_key: scopeKey,
    proof_kind: proofKind,
    status,
    resume_cursor_json: null,
    coverage_json: null,
    stats_json: null,
    last_observed_at: 1,
  };
}
