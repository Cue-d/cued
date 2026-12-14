import type { SyncProofFilter } from "../../core/types/provider.js";
import { safeParseJsonRecord } from "../../db/codecs.js";
import { normalizeConversationUrn } from "../linkedin/sync/events.js";
import type { AdapterPlatform } from "./types.js";

type AdapterInvocationProofRow = {
  scope_kind: string;
  scope_key: string;
  proof_kind: string;
  status: string;
  resume_cursor_json: string | null;
  coverage_json: string | null;
  stats_json: string | null;
  last_observed_at: number;
};

type ReadProofs = (filter?: SyncProofFilter) => AdapterInvocationProofRow[];

export function buildAdapterInvocationEnv(input: {
  platform: AdapterPlatform;
  checkpointSourceCursorJson?: string | null;
  readProofs: ReadProofs;
}): Record<string, string> {
  const env: Record<string, string> = {};
  const platformEnvPrefix = `CUED_${input.platform.toUpperCase()}_`;
  const sourceCursor = safeParseJsonRecord(
    input.checkpointSourceCursorJson ?? null,
    "sync_checkpoints.source_cursor_json",
  );

  if (input.checkpointSourceCursorJson) {
    env.CUED_SYNC_SOURCE_CURSOR = input.checkpointSourceCursorJson;
    env[`${platformEnvPrefix}SOURCE_CURSOR`] = input.checkpointSourceCursorJson;
  }
  const proofs = selectAdapterInvocationProofs(
    input.platform,
    sourceCursor?.scan,
    input.readProofs,
  );
  if (proofs.length > 0) {
    const proofsJson = JSON.stringify(proofs.map(serializeInvocationProof));
    env.CUED_SYNC_PROOFS = proofsJson;
    if (input.platform === "discord") {
      env.CUED_DISCORD_SYNC_PROOFS = proofsJson;
    }
  }

  if (input.platform === "imessage" && typeof sourceCursor?.rowId === "number") {
    env.CUED_IMESSAGE_LAST_ROWID = String(sourceCursor.rowId);
  }
  if (input.platform === "slack" && typeof sourceCursor?.lastSyncAt === "number") {
    env.CUED_SLACK_LAST_SYNC_AT = String(sourceCursor.lastSyncAt);
  }
  if (input.platform === "linkedin") {
    if (typeof sourceCursor?.lastSyncAt === "number") {
      env.CUED_LINKEDIN_LAST_SYNC_AT = String(sourceCursor.lastSyncAt);
    }
    if (typeof sourceCursor?.syncToken === "string" && sourceCursor.syncToken.length > 0) {
      env.CUED_LINKEDIN_SYNC_TOKEN = sourceCursor.syncToken;
    }
  }
  if (input.platform === "signal" && typeof sourceCursor?.lastSyncAt === "number") {
    env.CUED_SIGNAL_LAST_SYNC_AT = String(sourceCursor.lastSyncAt);
  }

  return env;
}

function selectAdapterInvocationProofs(
  platform: AdapterPlatform,
  scan: unknown,
  readProofs: ReadProofs,
): AdapterInvocationProofRow[] {
  if (platform === "slack") {
    const activeConversationId = readField(scan, "activeConversationId");
    if (typeof activeConversationId !== "string" || !activeConversationId) {
      return [];
    }
    // Resuming replies also needs the completed messages proof for this conversation.
    return readProofs({ scope: { kind: "conversation", key: activeConversationId } }).filter(
      (proof) => proof.proof_kind === "messages" || proof.proof_kind === "replies",
    );
  }

  if (platform === "linkedin") {
    const conversations = [readField(scan, "activeConversation")];
    // Incremental scans fetch threads concurrently. Every unfinished thread has a cursor.
    const pending = readField(scan, "pendingConversations");
    if (readField(scan, "mode") === "incremental" && Array.isArray(pending)) {
      conversations.push(...pending);
    }
    const scopeKeys = new Set<string>();
    for (const conversation of conversations) {
      const urn = readField(conversation, "entityURN");
      if (typeof urn === "string" && urn) scopeKeys.add(normalizeConversationUrn(urn));
    }
    return readProofs({ status: "running" }).filter((proof) => {
      if (proof.scope_kind === "account" && proof.proof_kind === "discovery") {
        return true;
      }
      return (
        proof.scope_kind === "conversation" &&
        proof.proof_kind === "messages" &&
        scopeKeys.has(proof.scope_key)
      );
    });
  }

  if (platform === "discord") {
    return readProofs().filter(
      (proof) => proof.proof_kind === "latest_messages" || proof.proof_kind === "messages",
    );
  }

  return readProofs({ status: "running" });
}

export function readAdapterInvocationEnv(
  platform: AdapterPlatform,
  env: NodeJS.ProcessEnv = process.env,
): {
  sourceCursor?: unknown;
  syncProofs?: unknown;
} {
  const platformEnvPrefix = `CUED_${platform.toUpperCase()}_`;
  return {
    sourceCursor: parseOptionalJsonEnv(
      env[`${platformEnvPrefix}SOURCE_CURSOR`] ?? env.CUED_SYNC_SOURCE_CURSOR,
    ),
    syncProofs: parseOptionalJsonEnv(
      env[`${platformEnvPrefix}SYNC_PROOFS`] ?? env.CUED_SYNC_PROOFS,
    ),
  };
}

function serializeInvocationProof(proof: AdapterInvocationProofRow): Record<string, unknown> {
  return {
    scopeKind: proof.scope_kind,
    scopeKey: proof.scope_key,
    proofKind: proof.proof_kind,
    status: proof.status,
    resumeCursor: safeParseJsonRecord(proof.resume_cursor_json, "sync_proofs.resume_cursor_json"),
    coverage: safeParseJsonRecord(proof.coverage_json, "sync_proofs.coverage_json"),
    stats: safeParseJsonRecord(proof.stats_json, "sync_proofs.stats_json"),
    lastObservedAt: proof.last_observed_at,
  };
}

function parseOptionalJsonEnv(value: string | undefined): unknown {
  return value ? JSON.parse(value) : undefined;
}

function readField(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}
