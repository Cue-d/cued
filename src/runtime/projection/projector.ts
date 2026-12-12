import { createHash } from "node:crypto";
import type Database from "better-sqlite3-multiple-ciphers";
import { eq, type SQL, sql } from "drizzle-orm";
import type {
  CallPayload,
  ContactObservationPayload,
  ConversationObservationPayload,
  MessagePayload,
  ParticipantPayload,
  Platform,
  RawEventEntityKind,
  RawEventPayload,
  ReactionPayload,
  TimelineEventPayload,
} from "../../core/types/provider.js";
import { normalizePhone, toE164 } from "../../core/utils/phone.js";
import type { CuedDatabase, LocalDrizzleDatabase } from "../../db/database.js";
import {
  isHumanDisplayName,
  nonEmpty,
  refreshMessageNamesStatement,
} from "../../db/message-names.js";
import {
  contactHandles,
  contactSources,
  contacts,
  conversationParticipants,
  conversations,
  messageAttachments,
  messageReactions,
  messages,
  projectionState,
  timelineEvents,
} from "../../db/schema.js";
import { isSqliteStorageError } from "../../db/sqlite-errors.js";
import { normalizeStoredRawEventForProjection } from "./events.js";
import { canonicalizeWhatsAppPayload, projectWhatsAppIdentityAlias } from "./identity-alias.js";
import {
  createProjectionCacheOverlay,
  type ProjectionCache,
  ReadThroughLookup,
  type StoredProjectionCache,
} from "./projection-cache.js";

type LocalDbExecutor = Pick<
  LocalDrizzleDatabase,
  "all" | "delete" | "get" | "insert" | "run" | "select" | "update"
>;

type RawEventRow = {
  rowid: number;
  id: string;
  platform: Platform;
  account_key: string;
  entity_kind: string;
  event_kind: string;
  normalized_schema: string | null;
  provenance_json: string | null;
  source_version: string | null;
  observed_at: number;
  payload_json: string;
};

type ProjectionMode = "realtime" | "deferred" | "rebuild";

type ProjectionChangeSet = {
  dirtyContactIds: Set<string>;
  /** Conversations whose names or participants an event may have changed. */
  dirtyConversationIds: Set<string>;
  dirtyConversationSummaryIds: Set<string>;
  dirtyMessageIds: Set<string>;
  /**
   * Each dirty conversation's name fingerprint (see conversationNameFingerprint) from before
   * the first event in the batch touched it. A conversation that ends the batch with the same
   * fingerprint changed nothing its messages carry, however many events observed it.
   */
  conversationNameSnapshots: Map<string, string | null>;
  /** Conversations every message of which must have its names refreshed and be re-indexed. */
  sweepConversationIds: Set<string>;
  touchedAttachments: boolean;
  touchedReactions: boolean;
};

type ProjectableRawEvent = Pick<
  RawEventRow,
  | "platform"
  | "account_key"
  | "entity_kind"
  | "event_kind"
  | "normalized_schema"
  | "observed_at"
  | "payload_json"
>;

type RawEventNormalizationContext = Pick<
  RawEventRow,
  | "rowid"
  | "id"
  | "platform"
  | "account_key"
  | "entity_kind"
  | "event_kind"
  | "normalized_schema"
  | "provenance_json"
  | "source_version"
>;

type ProjectionOverview = {
  contacts: number;
  conversations: number;
  messages: number;
  rawEvents: number;
  appliedRawEvents: number;
  projectionWatermark: number;
};

export type ProjectionRangeResult = ProjectionOverview & {
  completed: boolean;
  nextStartRowId: number | null;
  rangeStartRowId: number | null;
  rangeEndRowId: number | null;
};

const projectionCaches = new WeakMap<CuedDatabase, StoredProjectionCache>();
const SQL_CHUNK_SIZE = 200;
const SIGNAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RAW_PHONE_DISPLAY_NAME_PATTERN = /^\+?[\d\s().-]{6,}$/;

function hashId(prefix: string, value: string): string {
  return `${prefix}_${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

function normalizeHandle(type: string, value: string): string {
  const trimmed = value.trim();
  switch (type) {
    case "email":
      return trimmed.toLowerCase();
    case "phone":
      return normalizePhone(trimmed);
    default:
      return trimmed.toLowerCase();
  }
}

function inferHandleFromSourceEntityKey(
  sourceEntityKey: string | null | undefined,
): { type: string; normalizedValue: string } | null {
  if (!sourceEntityKey || !sourceEntityKey.startsWith("imessage:")) {
    return null;
  }

  const identifier = sourceEntityKey.slice("imessage:".length).trim();
  if (identifier.length === 0) {
    return null;
  }

  const type = identifier.includes("@") ? "email" : "phone";
  return {
    type,
    normalizedValue: normalizeHandle(type, identifier),
  };
}

function inferTimelineSystemKind(payload: TimelineEventPayload): string {
  const systemKind = payload.metadata?.systemKind;
  return typeof systemKind === "string" && systemKind.trim().length > 0
    ? systemKind.trim()
    : "provider_notice";
}

function humanizeCallProvider(provider: string): string {
  switch (provider) {
    case "telephony":
      return "Phone";
    case "facetime":
      return "FaceTime";
    case "whatsapp":
      return "WhatsApp";
    case "signal":
      return "Signal";
    case "slack":
      return "Slack";
    case "linkedin":
      return "LinkedIn";
    default:
      return "";
  }
}

function humanizeCallMedium(medium: string): string {
  switch (medium) {
    case "audio":
      return "";
    case "video":
      return " video";
    case "screen_share":
      return " screen share";
    default:
      return "";
  }
}

function formatCallDuration(durationSeconds: number): string {
  if (durationSeconds < 60) {
    return `${durationSeconds}s`;
  }
  const minutes = Math.floor(durationSeconds / 60);
  const seconds = durationSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function buildCallSummary(payload: CallPayload): string {
  const provider = humanizeCallProvider(payload.provider);
  const mediumSuffix = humanizeCallMedium(payload.medium);
  let base = `${provider}${mediumSuffix} call`.trim();
  if (provider.length === 0 && base.length > 0) {
    base = `${base.charAt(0).toUpperCase()}${base.slice(1)}`;
  }
  switch (payload.status) {
    case "missed":
      return `Missed ${base}`;
    case "declined":
      return `Declined ${base}`;
    case "canceled":
      return `Canceled ${base}`;
    case "blocked":
      return `Blocked ${base}`;
    case "failed":
      return `Failed ${base}`;
    case "ongoing":
      return `Ongoing ${base}`;
    case "completed":
      if (typeof payload.durationSeconds === "number" && payload.durationSeconds > 0) {
        return `${base} • ${formatCallDuration(payload.durationSeconds)}`;
      }
      return base;
    default:
      return base;
  }
}

function findProjectedContactIdBySourceKey(
  conn: LocalDbExecutor,
  sourceEntityKey: string,
): string | null {
  const messageRow = conn.get<{ contact_id: string }>(sql`
    SELECT sender_contact_id AS contact_id
    FROM messages
    WHERE sender_source_key IS NOT NULL
      AND LOWER(sender_source_key) = LOWER(${sourceEntityKey})
      AND sender_contact_id IS NOT NULL
    LIMIT 1
  `);
  if (messageRow?.contact_id) {
    return messageRow.contact_id;
  }

  const participantRow = conn.get<{ contact_id: string }>(sql`
    SELECT contact_id
    FROM conversation_participants
    WHERE source_participant_key IS NOT NULL
      AND LOWER(source_participant_key) = LOWER(${sourceEntityKey})
    LIMIT 1
  `);
  return participantRow?.contact_id ?? null;
}

function findProjectedContactIdByKnownHandleAliases(
  conn: LocalDbExecutor,
  deterministicHandles: Array<{ type: string; normalizedValue: string }>,
): string | null {
  for (const handle of deterministicHandles) {
    if (handle.type !== "phone" && handle.type !== "email") {
      continue;
    }

    const sourceEntityKeys =
      handle.type === "phone"
        ? [...new Set([handle.normalizedValue, toE164(handle.normalizedValue) ?? null])]
            .filter((value): value is string => Boolean(value))
            .map((value) => `imessage:${value}`)
        : [`imessage:${handle.normalizedValue}`];

    for (const sourceEntityKey of sourceEntityKeys) {
      const contactId = findProjectedContactIdBySourceKey(conn, sourceEntityKey);
      if (contactId) {
        return contactId;
      }
    }
  }

  return null;
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRawIdentifierDisplayName(value: string | null | undefined): boolean {
  const normalized = normalizeText(value);
  if (!normalized) {
    return false;
  }

  const lower = normalized.toLowerCase();
  return (
    RAW_PHONE_DISPLAY_NAME_PATTERN.test(normalized) ||
    lower.includes("@") ||
    lower.startsWith("contacts:") ||
    lower.startsWith("imessage:") ||
    lower.startsWith("signal:") ||
    lower.startsWith("whatsapp:") ||
    lower.startsWith("linkedin:") ||
    lower.startsWith("slack:") ||
    lower.startsWith("urn:li:") ||
    SIGNAL_UUID_PATTERN.test(lower)
  );
}

function mergeObservedDisplayName(
  existingName: string | null | undefined,
  incomingName: string | null | undefined,
): string | null {
  const normalizedExisting = normalizeText(existingName);
  const normalizedIncoming = normalizeText(incomingName);
  if (normalizedIncoming == null) {
    return normalizedExisting;
  }
  if (normalizedExisting == null) {
    return normalizedIncoming;
  }
  if (
    !isRawIdentifierDisplayName(normalizedExisting) &&
    isRawIdentifierDisplayName(normalizedIncoming)
  ) {
    return normalizedExisting;
  }
  return normalizedIncoming;
}

function mergeAliasedDisplayName(
  existingName: string | null | undefined,
  incomingName: string | null | undefined,
): string | null {
  const normalizedExisting = normalizeText(existingName);
  const normalizedIncoming = normalizeText(incomingName);
  if (normalizedIncoming == null) {
    return normalizedExisting;
  }
  if (normalizedExisting == null) {
    return normalizedIncoming;
  }
  if (
    isRawIdentifierDisplayName(normalizedExisting) &&
    !isRawIdentifierDisplayName(normalizedIncoming)
  ) {
    return normalizedIncoming;
  }
  return normalizedExisting;
}

function mergeAliasedTextField(
  existingValue: string | null | undefined,
  incomingValue: string | null | undefined,
): string | null {
  const normalizedExisting = normalizeText(existingValue);
  if (normalizedExisting != null) {
    return normalizedExisting;
  }
  return normalizeText(incomingValue);
}

function normalizeInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function boolToInt(value: boolean | undefined | null): number {
  return value ? 1 : 0;
}

function hasStringValue(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

function normalizeAttachmentObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function isGenericAttachmentPlaceholder(value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "[attachment]" || normalized === "[attachments]";
}

function normalizeMimeLabel(value: string | null | undefined): string | null {
  const normalized = normalizeText(value)?.toLowerCase() ?? null;
  if (!normalized) {
    return null;
  }

  if (normalized === "application/pdf") {
    return "pdf";
  }
  if (normalized.startsWith("image/")) {
    return "image";
  }
  if (normalized.startsWith("audio/")) {
    return "audio";
  }
  if (normalized.startsWith("video/")) {
    return "video";
  }
  if (normalized.startsWith("text/")) {
    return "text";
  }

  return null;
}

function normalizeAttachmentLabel(attachment: Record<string, unknown>): string | null {
  const kind = normalizeText(attachment.kind)?.toLowerCase() ?? null;
  if (kind && kind !== "attachment" && kind !== "file") {
    return kind;
  }

  return (
    normalizeMimeLabel(normalizeText(attachment.mime_type) ?? normalizeText(attachment.mimetype)) ??
    (kind === "file" ? "file" : null)
  );
}

function buildAttachmentOnlyContent(
  attachments: MessagePayload["attachments"] | undefined,
): string | null {
  const normalizedAttachments = (attachments ?? [])
    .map((attachment) => normalizeAttachmentObject(attachment))
    .filter((attachment): attachment is Record<string, unknown> => attachment != null);

  if (normalizedAttachments.length === 0) {
    return null;
  }

  if (normalizedAttachments.length > 1) {
    return `[${normalizedAttachments.length} attachments]`;
  }

  const attachment = normalizedAttachments[0]!;
  const filename =
    normalizeText(attachment.filename) ??
    normalizeText(attachment.name) ??
    normalizeText(attachment.title);
  if (filename) {
    return `[attachment: ${filename}]`;
  }

  const label = normalizeAttachmentLabel(attachment);
  return label ? `[${label} attachment]` : "[attachment]";
}

function resolveProjectedMessageContent(payload: MessagePayload): string | null {
  const normalizedContent = normalizeText(payload.content) ?? payload.content;
  if (normalizedContent && !isGenericAttachmentPlaceholder(normalizedContent)) {
    return normalizedContent;
  }

  return buildAttachmentOnlyContent(payload.attachments) ?? normalizedContent;
}

function inferAttachmentProjection(attachment: Record<string, unknown>): {
  localPath: string | null;
  remoteUrl: string | null;
  accessKind: string | null;
  accessRefJson: string | null;
  previewRefJson: string | null;
  availabilityStatus: string | null;
  providerMetadataJson: string | null;
} {
  const localPath =
    normalizeText(attachment.local_path) ??
    normalizeText(attachment.path) ??
    normalizeText(attachment.filename_path);
  const remoteUrl =
    normalizeText(attachment.remote_url) ??
    normalizeText(attachment.url) ??
    normalizeText(attachment.download_url);
  const explicitAccessKind = normalizeText(attachment.access_kind);
  const explicitAccessRef = normalizeAttachmentObject(attachment.access_ref);
  const explicitPreviewRef = normalizeAttachmentObject(attachment.preview_ref);
  const providerFetchRef =
    normalizeAttachmentObject(attachment.provider_fetch) ??
    normalizeAttachmentObject(attachment.download_ref);

  const accessKind =
    explicitAccessKind ??
    (localPath
      ? "local_path"
      : providerFetchRef
        ? "provider_fetch"
        : remoteUrl
          ? "remote_url"
          : null);
  const accessRefJson =
    explicitAccessRef != null
      ? JSON.stringify(explicitAccessRef)
      : accessKind === "local_path" && localPath
        ? JSON.stringify({ path: localPath })
        : accessKind === "provider_fetch" && providerFetchRef
          ? JSON.stringify(providerFetchRef)
          : accessKind === "remote_url" && remoteUrl
            ? JSON.stringify({ url: remoteUrl })
            : null;
  const previewRefJson =
    explicitPreviewRef != null
      ? JSON.stringify(explicitPreviewRef)
      : (normalizeText(attachment.previewUrl) ??
          normalizeText(attachment.preview_url) ??
          normalizeText(attachment.thumb_url) ??
          normalizeText(attachment.image_url))
        ? JSON.stringify({
            url:
              normalizeText(attachment.previewUrl) ??
              normalizeText(attachment.preview_url) ??
              normalizeText(attachment.thumb_url) ??
              normalizeText(attachment.image_url),
          })
        : null;
  const availabilityStatus =
    normalizeText(attachment.availability_status) ?? (accessKind ? "available" : "metadata_only");
  const providerMetadata = normalizeAttachmentObject(attachment.provider_metadata);

  return {
    localPath,
    remoteUrl,
    accessKind,
    accessRefJson,
    previewRefJson,
    availabilityStatus,
    providerMetadataJson: JSON.stringify(providerMetadata ?? attachment),
  };
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function sqlValueList(values: readonly (string | number)[]) {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
}

/** Every way to cut `key` at its colons into `parts` pieces, as the map keys were joined. */
function colonSplits(key: string, parts: number): string[][] {
  if (parts === 1) {
    return [[key]];
  }
  const splits: string[][] = [];
  for (let index = key.indexOf(":"); index >= 0; index = key.indexOf(":", index + 1)) {
    for (const rest of colonSplits(key.slice(index + 1), parts - 1)) {
      splits.push([key.slice(0, index), ...rest]);
    }
  }
  return splits;
}

/**
 * Looks up a key that joins `parts` columns with colons. A colon inside a column makes the
 * split ambiguous, so every split is tried and, as in a map filled from a table scan, the
 * last row wins.
 */
function lookupJoinedKey(statement: Database.Statement, key: string, parts: number) {
  let best: { row: number; value: string } | undefined;
  for (const split of colonSplits(key, parts)) {
    const found = statement.get(...split) as { row: number; value: string } | undefined;
    if (found && (!best || found.row > best.row)) {
      best = found;
    }
  }
  return best?.value;
}

function loadContactMergeAliases(db: CuedDatabase): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const row of db.listContactMergeAliases()) {
    aliases.set(row.contact_id, row.canonical_contact_id);
  }
  return aliases;
}

/**
 * The cache is filled on demand (see ReadThroughLookup): loading it whole cost the first
 * projection after startup seconds on the daemon's thread. Only the merge aliases, a short
 * list every lookup resolves through, are loaded up front.
 */
function createProjectionCache(db: CuedDatabase): StoredProjectionCache {
  const contactMergeAliasMap = loadContactMergeAliases(db);
  for (const row of db
    .orm()
    .all<{ former_contact_id: string; canonical_contact_id: string }>(
      sql`SELECT former_contact_id, canonical_contact_id FROM provider_identity_aliases WHERE former_contact_id IS NOT NULL AND canonical_contact_id IS NOT NULL AND former_contact_id != canonical_contact_id`,
    )) {
    contactMergeAliasMap.set(row.former_contact_id, row.canonical_contact_id);
  }
  const statements = db.projectionCacheStatements();
  const canonical = (contactId: string | undefined) =>
    contactId === undefined
      ? undefined
      : (resolveCanonicalContactId({ contactMergeAliasMap }, contactId) ?? contactId);
  const name = (statement: Database.Statement, id: string) =>
    (statement.get(id) as { value: string | null } | undefined)?.value;
  return {
    contactMergeAliasMap,
    sourceContactMap: new ReadThroughLookup((key) =>
      canonical(lookupJoinedKey(statements.contactSource, key, 3)),
    ),
    deterministicHandleMap: new ReadThroughLookup((key) =>
      canonical(lookupJoinedKey(statements.deterministicHandle, key, 2)),
    ),
    conversationMap: new ReadThroughLookup((key) =>
      lookupJoinedKey(statements.conversation, key, 3),
    ),
    contactNameMap: new ReadThroughLookup((id) => name(statements.contactName, id)),
    conversationNameMap: new ReadThroughLookup((id) => name(statements.conversationName, id)),
  };
}

function getProjectionCache(db: CuedDatabase): StoredProjectionCache {
  let cache = projectionCaches.get(db);
  if (!cache) {
    cache = createProjectionCache(db);
    projectionCaches.set(db, cache);
  }
  return cache;
}

/** A rebuild starts from empty tables, so its cache starts empty and never reads them. */
function resetProjectionCache(db: CuedDatabase): StoredProjectionCache {
  const cache: StoredProjectionCache = {
    contactMergeAliasMap: loadContactMergeAliases(db),
    sourceContactMap: new Map<string, string>(),
    deterministicHandleMap: new Map<string, string>(),
    conversationMap: new Map<string, string>(),
    contactNameMap: new Map<string, string | null>(),
    conversationNameMap: new Map<string, string | null>(),
  };
  projectionCaches.set(db, cache);
  return cache;
}

/** After a rolled-back event: what it read may include rows the rollback removed. */
function forgetLoadedEntries(cache: StoredProjectionCache): void {
  for (const lookup of Object.values(cache)) {
    if (lookup instanceof ReadThroughLookup) {
      lookup.forgetLoaded();
    }
  }
}

function describeRawEventContext(event: RawEventNormalizationContext): string {
  const parts = [
    `row ${event.rowid}`,
    `event ${event.id}`,
    `${event.platform}/${event.account_key}`,
    `${event.entity_kind}:${event.event_kind}`,
  ];
  if (event.normalized_schema) {
    parts.push(`schema ${event.normalized_schema}`);
  }
  if (event.source_version) {
    parts.push(`sourceVersion ${event.source_version}`);
  }

  if (event.provenance_json) {
    try {
      const provenance = JSON.parse(event.provenance_json) as {
        providerApiVersion?: string | null;
        acquisitionMode?: string | null;
      };
      if (provenance.providerApiVersion) {
        parts.push(`providerApiVersion ${provenance.providerApiVersion}`);
      }
      if (provenance.acquisitionMode) {
        parts.push(`acquisitionMode ${provenance.acquisitionMode}`);
      }
    } catch {
      parts.push("invalid provenance");
    }
  }

  return parts.join(", ");
}

function createProjectionChangeSet(): ProjectionChangeSet {
  return {
    dirtyContactIds: new Set<string>(),
    dirtyConversationIds: new Set<string>(),
    dirtyConversationSummaryIds: new Set<string>(),
    dirtyMessageIds: new Set<string>(),
    conversationNameSnapshots: new Map<string, string | null>(),
    sweepConversationIds: new Set<string>(),
    touchedAttachments: false,
    touchedReactions: false,
  };
}

function mergeProjectionChangeSet(target: ProjectionChangeSet, source: ProjectionChangeSet): void {
  for (const id of source.dirtyContactIds) {
    target.dirtyContactIds.add(id);
  }
  for (const id of source.dirtyConversationIds) {
    target.dirtyConversationIds.add(id);
  }
  for (const id of source.dirtyConversationSummaryIds) {
    target.dirtyConversationSummaryIds.add(id);
  }
  for (const id of source.dirtyMessageIds) {
    target.dirtyMessageIds.add(id);
  }
  for (const [id, snapshot] of source.conversationNameSnapshots) {
    // The first snapshot is the state before the batch; later ones are mid-batch.
    if (!target.conversationNameSnapshots.has(id)) {
      target.conversationNameSnapshots.set(id, snapshot);
    }
  }
  for (const id of source.sweepConversationIds) {
    target.sweepConversationIds.add(id);
  }
  target.touchedAttachments ||= source.touchedAttachments;
  target.touchedReactions ||= source.touchedReactions;
}

function buildOverview(db: CuedDatabase): {
  contacts: number;
  conversations: number;
  messages: number;
  rawEvents: number;
} {
  return db.getProjectionOverview();
}

function emptyProjectionOverview(): Pick<
  ProjectionOverview,
  "contacts" | "conversations" | "messages" | "rawEvents"
> {
  return {
    contacts: 0,
    conversations: 0,
    messages: 0,
    rawEvents: 0,
  };
}

function syncContactNameCache(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  contactIds: Set<string>,
): void {
  for (const chunk of chunkArray([...contactIds], SQL_CHUNK_SIZE)) {
    const rows = conn.all<{ id: string; name: string | null }>(sql`
      SELECT id, name
      FROM contacts
      WHERE id IN (${sqlValueList(chunk)})
    `);
    for (const row of rows) {
      cache.contactNameMap.set(row.id, row.name);
    }
  }
}

function resolveCanonicalContactId(
  cache: Pick<ProjectionCache, "contactMergeAliasMap">,
  contactId: string | null,
): string | null {
  if (!contactId) {
    return null;
  }

  let current = contactId;
  const seen = new Set<string>();
  while (!seen.has(current)) {
    seen.add(current);
    const next = cache.contactMergeAliasMap.get(current);
    if (!next || next === current) {
      return current;
    }
    current = next;
  }

  throw new Error(`Manual contact merge alias cycle detected at ${current}`);
}

function syncConversationNameCache(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  conversationIds: Set<string>,
): void {
  for (const chunk of chunkArray([...conversationIds], SQL_CHUNK_SIZE)) {
    const rows = conn.all<{ id: string; name: string | null }>(sql`
      SELECT id, name
      FROM conversations
      WHERE id IN (${sqlValueList(chunk)})
    `);
    for (const row of rows) {
      cache.conversationNameMap.set(row.id, row.name);
    }
  }
}

function ensureContactStub(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  platform: Platform,
  accountKey: string,
  sourceEntityKey: string | null | undefined,
  observedAt: number,
): string | null {
  if (!sourceEntityKey) {
    return null;
  }

  const sourceKey = `${platform}:${accountKey}:${sourceEntityKey}`;
  const existingContactId = resolveCanonicalContactId(
    cache,
    cache.sourceContactMap.get(sourceKey) ?? null,
  );
  const contactId =
    resolveCanonicalContactId(cache, existingContactId ?? hashId("contact", sourceKey)) ??
    hashId("contact", sourceKey);
  cache.sourceContactMap.set(sourceKey, contactId);
  if (!cache.contactNameMap.has(contactId)) {
    cache.contactNameMap.set(contactId, null);
  }

  conn
    .insert(contacts)
    .values({
      id: contactId,
      kind: "person",
      name: null,
      photoUrl: null,
      company: null,
      archived: 0,
      createdAt: observedAt,
      updatedAt: observedAt,
    })
    .onConflictDoNothing()
    .run();

  return contactId;
}

function resolveOrEnsureContact(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  platform: Platform,
  accountKey: string,
  sourceEntityKey: string | null | undefined,
  observedAt: number,
): string | null {
  if (!sourceEntityKey) {
    return null;
  }

  const directKey = `${platform}:${accountKey}:${sourceEntityKey}`;
  const contactsLocalKey = `contacts:local:${sourceEntityKey}`;
  const existingContactId = resolveCanonicalContactId(
    cache,
    cache.sourceContactMap.get(directKey) ?? cache.sourceContactMap.get(contactsLocalKey) ?? null,
  );
  if (existingContactId) {
    cache.sourceContactMap.set(directKey, existingContactId);
    return existingContactId;
  }

  const inferredHandle = inferHandleFromSourceEntityKey(sourceEntityKey);
  if (inferredHandle) {
    const handleContactId =
      resolveCanonicalContactId(
        cache,
        cache.deterministicHandleMap.get(
          `${inferredHandle.type}:${inferredHandle.normalizedValue}`,
        ) ?? null,
      ) ?? null;
    if (handleContactId) {
      cache.sourceContactMap.set(directKey, handleContactId);
      return handleContactId;
    }
  }

  return ensureContactStub(conn, cache, platform, accountKey, sourceEntityKey, observedAt);
}

function ensureConversationStub(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  platform: Platform,
  accountKey: string,
  sourceConversationKey: string,
  observedAt: number,
): string {
  const mapKey = `${platform}:${accountKey}:${sourceConversationKey}`;
  const existingConversationId = cache.conversationMap.get(mapKey);
  const conversationId = existingConversationId ?? hashId("conversation", mapKey);
  cache.conversationMap.set(mapKey, conversationId);
  if (!cache.conversationNameMap.has(conversationId)) {
    cache.conversationNameMap.set(conversationId, null);
  }

  conn
    .insert(conversations)
    .values({
      id: conversationId,
      platform,
      accountKey,
      sourceConversationKey,
      nativeConversationKey: null,
      type: "dm",
      isActive: 1,
      removalReason: null,
      service: null,
      name: null,
      topic: null,
      participantNames: null,
      lastMessageId: null,
      lastMessageAt: null,
      lastMessagePreview: null,
      unreadCount: 0,
      createdAt: observedAt,
      updatedAt: observedAt,
    })
    .onConflictDoNothing()
    .run();

  return conversationId;
}

function ensureMessageStub(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  platform: Platform,
  accountKey: string,
  sourceConversationKey: string,
  platformMessageId: string,
  observedAt: number,
): { messageId: string; conversationId: string } {
  const existingMessage =
    platform === "whatsapp"
      ? conn.get<{ id: string }>(
          sql`SELECT id FROM messages WHERE platform = ${platform} AND account_key = ${accountKey} AND platform_message_id = ${platformMessageId}`,
        )
      : undefined;
  const messageId =
    existingMessage?.id ?? hashId("message", `${platform}:${accountKey}:${platformMessageId}`);
  const conversationId = ensureConversationStub(
    conn,
    cache,
    platform,
    accountKey,
    sourceConversationKey,
    observedAt,
  );

  conn
    .insert(messages)
    .values({
      id: messageId,
      platform,
      accountKey,
      platformMessageId,
      conversationId,
      senderContactId: null,
      senderSourceKey: null,
      senderName: null,
      conversationName: null,
      sentAt: observedAt,
      service: null,
      status: null,
      isFromMe: 0,
      content: null,
      deliveredAt: null,
      readAt: null,
      editedAt: null,
      deletedAt: null,
      replyToMessageId: null,
      isDeleted: 0,
      isEdited: 0,
      attachmentCount: 0,
      reactionCount: 0,
      createdAt: observedAt,
      updatedAt: observedAt,
    })
    .onConflictDoNothing()
    .run();

  return { messageId, conversationId };
}

function resolveProjectedSenderName(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  conversationId: string,
  senderContactId: string | null,
): string | null {
  if (!senderContactId) {
    return null;
  }

  const contactName = cache.contactNameMap.get(senderContactId) ?? null;
  if (contactName != null && !isRawIdentifierDisplayName(contactName)) {
    return contactName;
  }

  const participant = conn.get<{ participant_name: string | null }>(sql`
    SELECT participant_name
    FROM conversation_participants
    WHERE conversation_id = ${conversationId}
      AND contact_id = ${senderContactId}
      AND is_active = 1
    ORDER BY updated_at DESC
    LIMIT 1
  `);
  const participantName = participant?.participant_name ?? null;
  if (participantName != null && !isRawIdentifierDisplayName(participantName)) {
    return participantName;
  }

  return contactName ?? participantName;
}

function clearProjectedState(conn: LocalDbExecutor): void {
  conn.run(sql.raw("DELETE FROM provider_identity_aliases"));
  conn.run(sql.raw("DELETE FROM messages_fts"));
  conn.run(sql.raw("DELETE FROM message_fts_index_queue"));
  conn.run(sql.raw("DELETE FROM message_fts_conversation_queue"));
  conn.delete(timelineEvents).run();
  conn.delete(messageAttachments).run();
  conn.delete(messageReactions).run();
  conn.delete(conversationParticipants).run();
  conn.delete(messages).run();
  conn.delete(conversations).run();
  conn.delete(contactHandles).run();
  conn.delete(contactSources).run();
  conn.delete(contacts).run();
}

function upsertProjectionState(
  conn: LocalDbExecutor,
  input: {
    projectionWatermark: number;
    lastProjectedAt: number | null;
    lastRebuildAt?: number | null;
  },
): void {
  conn
    .insert(projectionState)
    .values({
      singletonKey: "global",
      projectionWatermark: input.projectionWatermark,
      lastProjectedAt: input.lastProjectedAt,
      lastRebuildAt: input.lastRebuildAt ?? null,
      updatedAt: Date.now(),
    })
    .onConflictDoUpdate({
      target: projectionState.singletonKey,
      set: {
        projectionWatermark: sql`MAX(${projectionState.projectionWatermark}, ${input.projectionWatermark})`,
        lastProjectedAt: input.lastProjectedAt,
        lastRebuildAt: input.lastRebuildAt ?? sql`${projectionState.lastRebuildAt}`,
        updatedAt: Date.now(),
      },
    })
    .run();
}

function projectContactObservation(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as ContactObservationPayload;
  const sourceKey = `${event.platform}:${event.account_key}:${payload.sourceEntityKey}`;

  const deterministicHandles = payload.handles
    .filter((handle) => handle.deterministic)
    .map((handle) => ({
      ...handle,
      normalizedValue: normalizeHandle(handle.type, handle.value),
    }))
    .sort((left, right) =>
      `${left.type}:${left.normalizedValue}`.localeCompare(
        `${right.type}:${right.normalizedValue}`,
      ),
    );

  const existingSourceContactId = cache.sourceContactMap.get(sourceKey) ?? null;
  const existingContactId = deterministicHandles
    .map(
      (handle) =>
        cache.deterministicHandleMap.get(`${handle.type}:${handle.normalizedValue}`) ?? null,
    )
    .find((contactId): contactId is string => Boolean(contactId));
  const existingAliasedContactId =
    existingContactId == null
      ? findProjectedContactIdByKnownHandleAliases(conn, deterministicHandles)
      : null;

  const preferredIdentity = deterministicHandles[0]
    ? `${deterministicHandles[0].type}:${deterministicHandles[0].normalizedValue}`
    : sourceKey;
  const identityContactId =
    existingSourceContactId ??
    existingContactId ??
    existingAliasedContactId ??
    hashId("contact", preferredIdentity);
  const contactId = resolveCanonicalContactId(cache, identityContactId)!;
  const isAliasedObservation = identityContactId !== contactId;
  cache.sourceContactMap.set(sourceKey, contactId);
  for (const handle of deterministicHandles) {
    cache.deterministicHandleMap.set(`${handle.type}:${handle.normalizedValue}`, contactId);
  }

  conn
    .insert(contacts)
    .values({
      id: contactId,
      kind: "person",
      name: normalizeText(payload.fields.display_name) ?? null,
      photoUrl: normalizeText(payload.fields.photo_url) ?? null,
      company: normalizeText(payload.fields.company) ?? null,
      archived: 0,
      createdAt: event.observed_at,
      updatedAt: event.observed_at,
    })
    .onConflictDoNothing()
    .run();

  const existingContact = conn.get<{
    name: string | null;
    photo_url: string | null;
    company: string | null;
  }>(sql`
    SELECT name, photo_url, company
    FROM contacts
    WHERE id = ${contactId}
    LIMIT 1
  `);
  const contactSet: {
    updatedAt: number;
    name?: string | null;
    photoUrl?: string | null;
    company?: string | null;
  } = {
    updatedAt: event.observed_at,
  };
  const existingName = existingContact?.name ?? cache.contactNameMap.get(contactId) ?? null;
  const incomingName = normalizeText(payload.fields.display_name);
  const resolvedName = isAliasedObservation
    ? mergeAliasedDisplayName(existingName, incomingName)
    : payload.fields.display_name !== undefined
      ? mergeObservedDisplayName(existingName, incomingName)
      : existingName;
  if (payload.fields.display_name !== undefined) {
    contactSet.name = resolvedName;
  }
  if (payload.fields.photo_url !== undefined) {
    contactSet.photoUrl = isAliasedObservation
      ? mergeAliasedTextField(existingContact?.photo_url, payload.fields.photo_url)
      : normalizeText(payload.fields.photo_url);
  }
  if (payload.fields.company !== undefined) {
    contactSet.company = isAliasedObservation
      ? mergeAliasedTextField(existingContact?.company, payload.fields.company)
      : normalizeText(payload.fields.company);
  }

  cache.contactNameMap.set(contactId, resolvedName);

  conn.update(contacts).set(contactSet).where(eq(contacts.id, contactId)).run();

  conn
    .insert(contactSources)
    .values({
      id: hashId("contact_source", sourceKey),
      contactId,
      platform: event.platform,
      accountKey: event.account_key,
      sourceEntityKey: payload.sourceEntityKey,
      profileUrl: normalizeText(payload.sourceProfileUrl ?? null),
      metadataJson: null,
      firstSeenAt: event.observed_at,
      lastSeenAt: event.observed_at,
    })
    .onConflictDoUpdate({
      target: contactSources.id,
      set: {
        contactId,
        profileUrl: normalizeText(payload.sourceProfileUrl ?? null),
        metadataJson: null,
        lastSeenAt: event.observed_at,
      },
    })
    .run();

  for (const handle of payload.handles) {
    const normalizedValue = normalizeHandle(handle.type, handle.value);
    conn
      .insert(contactHandles)
      .values({
        id:
          (event.platform === "whatsapp"
            ? conn.get<{ id: string }>(
                sql`SELECT id FROM contact_handles WHERE contact_id = ${contactId} AND type = ${handle.type} AND normalized_value = ${normalizedValue} LIMIT 1`,
              )?.id
            : undefined) ?? hashId("handle", `${contactId}:${handle.type}:${normalizedValue}`),
        contactId,
        type: handle.type,
        value: handle.value,
        normalizedValue,
        platform: event.platform,
        accountKey: event.account_key,
        isDeterministic: handle.deterministic ? 1 : 0,
        createdAt: event.observed_at,
        updatedAt: event.observed_at,
      })
      .onConflictDoUpdate({
        target: contactHandles.id,
        set: {
          value: handle.value,
          platform: event.platform,
          accountKey: event.account_key,
          isDeterministic: handle.deterministic ? 1 : 0,
          updatedAt: event.observed_at,
        },
      })
      .run();
  }

  // Only denormalized display names require message/conversation fanout.
  // Preserve fanout for new or remapped identities even when the name matches.
  if (existingSourceContactId !== contactId || existingName !== resolvedName) {
    changes.dirtyContactIds.add(contactId);
  }
}

function projectConversationObservation(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as ConversationObservationPayload;
  const conversationId = ensureConversationStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    event.observed_at,
  );
  snapshotConversationNames(conn, changes, conversationId);

  const conversationSet: {
    updatedAt: number;
    nativeConversationKey?: string | null;
    type: "dm" | "group";
    isActive: number;
    removalReason?: string | null;
    service?: string | null;
    name?: string | null;
    nameIsDerived?: number;
    topic?: string | null;
    unreadCount?: number;
  } = {
    updatedAt: event.observed_at,
    type: payload.conversationType,
    isActive: event.event_kind === "removed" ? 0 : 1,
    removalReason:
      event.event_kind === "removed" ? normalizeText(payload.removalReason ?? null) : null,
  };
  if (payload.nativeConversationKey !== undefined) {
    conversationSet.nativeConversationKey = normalizeText(payload.nativeConversationKey);
  }
  if (payload.service !== undefined) {
    conversationSet.service = normalizeText(payload.service);
  }
  if (payload.displayName !== undefined) {
    conversationSet.name = normalizeText(payload.displayName);
    conversationSet.nameIsDerived = 0;
  }
  if (payload.topic !== undefined) {
    conversationSet.topic = normalizeText(payload.topic);
  }
  if (payload.unreadCount !== undefined && payload.unreadCount !== null) {
    conversationSet.unreadCount = payload.unreadCount;
  }

  conn.update(conversations).set(conversationSet).where(eq(conversations.id, conversationId)).run();

  const resolvedName =
    payload.displayName !== undefined
      ? normalizeText(payload.displayName)
      : (cache.conversationNameMap.get(conversationId) ?? null);
  cache.conversationNameMap.set(conversationId, resolvedName);

  if (event.event_kind === "removed") {
    conn
      .update(conversationParticipants)
      .set({
        isActive: 0,
        leftAt: event.observed_at,
        updatedAt: event.observed_at,
      })
      .where(eq(conversationParticipants.conversationId, conversationId))
      .run();
  }

  for (const participant of payload.participants) {
    const contactId = resolveOrEnsureContact(
      conn,
      cache,
      event.platform,
      event.account_key,
      participant.sourceEntityKey,
      event.observed_at,
    );
    if (!contactId) {
      continue;
    }

    conn
      .insert(conversationParticipants)
      .values({
        conversationId,
        contactId,
        sourceParticipantKey: participant.sourceEntityKey,
        participantName: cache.contactNameMap.get(contactId) ?? null,
        role: null,
        isSelf: boolToInt(participant.isSelf),
        isActive: event.event_kind === "removed" ? 0 : 1,
        joinedAt: event.observed_at,
        leftAt: event.event_kind === "removed" ? event.observed_at : null,
        updatedAt: event.observed_at,
      })
      .onConflictDoUpdate({
        target: [
          conversationParticipants.conversationId,
          conversationParticipants.contactId,
          conversationParticipants.sourceParticipantKey,
        ],
        set: {
          participantName: cache.contactNameMap.get(contactId) ?? null,
          isSelf: boolToInt(participant.isSelf),
          isActive: event.event_kind === "removed" ? 0 : 1,
          leftAt: event.event_kind === "removed" ? event.observed_at : null,
          updatedAt: event.observed_at,
        },
      })
      .run();
  }

  changes.dirtyConversationIds.add(conversationId);
}

function projectMessageEvent(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as MessagePayload;
  const { messageId, conversationId } = ensureMessageStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    payload.sourceMessageKey,
    event.observed_at,
  );

  if (event.event_kind === "deleted" || payload.isDeleted) {
    conn.delete(messageReactions).where(eq(messageReactions.messageId, messageId)).run();
    changes.touchedReactions = true;
  }

  if (event.event_kind === "deleted") {
    conn
      .update(messages)
      .set({
        deletedAt: payload.deletedAt ?? payload.sentAt ?? event.observed_at,
        isDeleted: 1,
        updatedAt: event.observed_at,
      })
      .where(eq(messages.id, messageId))
      .run();
    changes.dirtyConversationSummaryIds.add(conversationId);
    changes.dirtyMessageIds.add(messageId);
    return;
  }

  if (
    event.platform === "whatsapp" &&
    conn.get<{ is_deleted: number }>(sql`SELECT is_deleted FROM messages WHERE id = ${messageId}`)
      ?.is_deleted
  )
    return;

  const senderContactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.senderSourceKey,
    event.observed_at,
  );
  const senderName = resolveProjectedSenderName(conn, cache, conversationId, senderContactId);
  const replyToMessageId = hasStringValue(payload.replyToSourceMessageKey)
    ? ensureMessageStub(
        conn,
        cache,
        event.platform,
        event.account_key,
        payload.sourceConversationKey,
        payload.replyToSourceMessageKey,
        event.observed_at,
      ).messageId
    : null;

  conn
    .update(messages)
    .set({
      platform: event.platform,
      accountKey: event.account_key,
      platformMessageId: payload.sourceMessageKey,
      conversationId,
      senderContactId: senderContactId ?? null,
      senderSourceKey: payload.senderSourceKey,
      senderName,
      conversationName: cache.conversationNameMap.get(conversationId) ?? null,
      sentAt: payload.sentAt,
      service: normalizeText(payload.service ?? null),
      status: normalizeText(payload.status ?? null),
      isFromMe: boolToInt(payload.isFromMe),
      content: resolveProjectedMessageContent(payload),
      deliveredAt: payload.deliveredAt ?? null,
      readAt: payload.readAt ?? null,
      editedAt: payload.editedAt ?? null,
      deletedAt: payload.deletedAt ?? null,
      replyToMessageId,
      isDeleted: boolToInt(payload.isDeleted),
      isEdited: boolToInt(payload.isEdited),
      updatedAt: event.observed_at,
    })
    .where(eq(messages.id, messageId))
    .run();

  changes.dirtyConversationSummaryIds.add(conversationId);
  changes.dirtyMessageIds.add(messageId);

  projectMessageAttachments(conn, changes, event, payload, messageId);
}

function projectMessageAttachments(
  conn: LocalDbExecutor,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
  payload: MessagePayload,
  messageId: string,
): void {
  const desiredAttachmentIds = new Set<string>();
  let removedAttachment = false;
  for (const [index, attachment] of (payload.attachments ?? []).entries()) {
    const normalizedAttachment = normalizeAttachmentObject(attachment) ?? {};
    const explicitSourceAttachmentKey = normalizeText(normalizedAttachment.sourceAttachmentKey);
    const attachmentIdentity =
      explicitSourceAttachmentKey ??
      normalizeText(normalizedAttachment.id) ??
      normalizeText(normalizedAttachment.url) ??
      String(index);
    const sourceAttachmentKey =
      explicitSourceAttachmentKey ?? `${payload.sourceMessageKey}:${attachmentIdentity}`;
    const existingAttachment =
      event.platform === "whatsapp"
        ? conn.get<{ id: string }>(
            sql`SELECT id FROM message_attachments WHERE platform = ${event.platform} AND account_key = ${event.account_key} AND source_attachment_key = ${sourceAttachmentKey}`,
          )
        : undefined;
    const attachmentId =
      existingAttachment?.id ?? hashId("attachment", `${messageId}:${sourceAttachmentKey}`);
    desiredAttachmentIds.add(attachmentId);
    const inferred = inferAttachmentProjection(normalizedAttachment);

    conn
      .insert(messageAttachments)
      .values({
        id: attachmentId,
        messageId,
        platform: event.platform,
        accountKey: event.account_key,
        sourceAttachmentKey,
        kind: normalizeText(normalizedAttachment.kind),
        mimeType:
          normalizeText(normalizedAttachment.mime_type) ??
          normalizeText(normalizedAttachment.mimetype),
        filename:
          normalizeText(normalizedAttachment.filename) ?? normalizeText(normalizedAttachment.name),
        title: normalizeText(normalizedAttachment.title),
        localPath: inferred.localPath,
        remoteUrl: inferred.remoteUrl,
        sizeBytes:
          normalizeInteger(normalizedAttachment.size_bytes) ??
          normalizeInteger(normalizedAttachment.size),
        textContent:
          normalizeText(normalizedAttachment.text_content) ??
          normalizeText(normalizedAttachment.text),
        accessKind: inferred.accessKind,
        accessRefJson: inferred.accessRefJson,
        previewRefJson: inferred.previewRefJson,
        availabilityStatus: inferred.availabilityStatus,
        providerMetadataJson: inferred.providerMetadataJson,
        metadataJson: JSON.stringify(normalizedAttachment),
        createdAt: event.observed_at,
        updatedAt: event.observed_at,
      })
      .onConflictDoUpdate({
        target: messageAttachments.id,
        set: {
          kind: normalizeText(normalizedAttachment.kind),
          mimeType:
            normalizeText(normalizedAttachment.mime_type) ??
            normalizeText(normalizedAttachment.mimetype),
          filename:
            normalizeText(normalizedAttachment.filename) ??
            normalizeText(normalizedAttachment.name),
          title: normalizeText(normalizedAttachment.title),
          localPath: inferred.localPath,
          remoteUrl: inferred.remoteUrl,
          sizeBytes:
            normalizeInteger(normalizedAttachment.size_bytes) ??
            normalizeInteger(normalizedAttachment.size),
          textContent:
            normalizeText(normalizedAttachment.text_content) ??
            normalizeText(normalizedAttachment.text),
          accessKind: inferred.accessKind,
          accessRefJson: inferred.accessRefJson,
          previewRefJson: inferred.previewRefJson,
          availabilityStatus: inferred.availabilityStatus,
          providerMetadataJson: inferred.providerMetadataJson,
          metadataJson: JSON.stringify(normalizedAttachment),
          updatedAt: event.observed_at,
        },
      })
      .run();
  }

  const existingAttachments = conn.all<{ id: string }>(sql`
    SELECT id
    FROM message_attachments
    WHERE message_id = ${messageId}
  `);
  for (const existingAttachment of existingAttachments) {
    if (desiredAttachmentIds.has(existingAttachment.id)) {
      continue;
    }
    conn.run(sql`
      DELETE FROM attachment_content_fts
      WHERE attachment_id = ${existingAttachment.id}
    `);
    conn.delete(messageAttachments).where(eq(messageAttachments.id, existingAttachment.id)).run();
    removedAttachment = true;
  }
  if (payload.attachments !== undefined || removedAttachment) {
    changes.touchedAttachments = true;
  }
}

function projectReactionEvent(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as ReactionPayload;
  const { messageId } = ensureMessageStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    payload.sourceMessageKey,
    event.observed_at,
  );
  const reactorContactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.reactorSourceKey,
    event.observed_at,
  );

  conn
    .insert(messageReactions)
    .values({
      id:
        (event.platform === "whatsapp"
          ? conn.get<{ id: string }>(
              sql`SELECT id FROM message_reactions WHERE platform = ${event.platform} AND account_key = ${event.account_key} AND source_reaction_key = ${`${payload.sourceMessageKey}:${payload.reactorSourceKey ?? "__me__"}:${payload.emoji}`}`,
            )?.id
          : undefined) ??
        hashId("reaction", `${messageId}:${payload.reactorSourceKey ?? "__me__"}:${payload.emoji}`),
      messageId,
      platform: event.platform,
      accountKey: event.account_key,
      sourceReactionKey: `${payload.sourceMessageKey}:${payload.reactorSourceKey ?? "__me__"}:${payload.emoji}`,
      reactorContactId,
      reactorSourceKey: payload.reactorSourceKey,
      reactorName: reactorContactId ? (cache.contactNameMap.get(reactorContactId) ?? null) : null,
      emoji: payload.emoji,
      reactionType: normalizeText(payload.reactionType ?? null),
      isActive: boolToInt(payload.isActive),
      createdAt: payload.timestamp,
      updatedAt: event.observed_at,
    })
    .onConflictDoUpdate({
      target: messageReactions.id,
      set: {
        reactorContactId,
        reactorSourceKey: payload.reactorSourceKey,
        reactorName: reactorContactId ? (cache.contactNameMap.get(reactorContactId) ?? null) : null,
        reactionType: normalizeText(payload.reactionType ?? null),
        isActive: boolToInt(payload.isActive),
        updatedAt: event.observed_at,
      },
    })
    .run();

  changes.touchedReactions = true;
  changes.dirtyMessageIds.add(messageId);
}

function projectParticipantEvent(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as ParticipantPayload;
  const conversationId = ensureConversationStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    event.observed_at,
  );
  snapshotConversationNames(conn, changes, conversationId);
  const contactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.participantSourceKey,
    event.observed_at,
  );
  if (!contactId) {
    return;
  }

  const joinedAt = event.event_kind === "joined" ? payload.eventAt : null;
  const leftAt = event.event_kind === "left" ? payload.eventAt : null;

  conn
    .insert(conversationParticipants)
    .values({
      conversationId,
      contactId,
      sourceParticipantKey: payload.participantSourceKey,
      participantName: cache.contactNameMap.get(contactId) ?? null,
      role: normalizeText(payload.role ?? null),
      isSelf: boolToInt(payload.isSelf),
      isActive: event.event_kind === "left" ? 0 : 1,
      joinedAt,
      leftAt,
      updatedAt: event.observed_at,
    })
    .onConflictDoUpdate({
      target: [
        conversationParticipants.conversationId,
        conversationParticipants.contactId,
        conversationParticipants.sourceParticipantKey,
      ],
      set: {
        participantName: cache.contactNameMap.get(contactId) ?? null,
        role: normalizeText(payload.role ?? null),
        isSelf: boolToInt(payload.isSelf),
        isActive: event.event_kind === "left" ? 0 : 1,
        joinedAt: joinedAt ?? sql`${conversationParticipants.joinedAt}`,
        leftAt,
        updatedAt: event.observed_at,
      },
    })
    .run();

  changes.dirtyConversationIds.add(conversationId);
  changes.dirtyConversationSummaryIds.add(conversationId);
}

function projectTimelineEvent(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as TimelineEventPayload;
  const conversationId = ensureConversationStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    event.observed_at,
  );
  const actorContactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.actorSourceKey,
    event.observed_at,
  );
  const subjectContactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.subjectSourceKey,
    event.observed_at,
  );

  conn
    .insert(timelineEvents)
    .values({
      id:
        (event.platform === "whatsapp"
          ? conn.get<{ id: string }>(
              sql`SELECT id FROM timeline_events WHERE platform = ${event.platform} AND account_key = ${event.account_key} AND source_event_key = ${payload.sourceEventKey}`,
            )?.id
          : undefined) ??
        hashId(
          "timeline_event",
          `${event.platform}:${event.account_key}:${payload.sourceEventKey}`,
        ),
      platform: event.platform,
      accountKey: event.account_key,
      conversationId,
      sourceEventKey: payload.sourceEventKey,
      eventKind: payload.eventKind,
      actorContactId,
      actorSourceKey: payload.actorSourceKey ?? null,
      actorName: actorContactId ? (cache.contactNameMap.get(actorContactId) ?? null) : null,
      subjectContactId,
      subjectSourceKey: payload.subjectSourceKey ?? null,
      eventAt: payload.eventAt,
      text: normalizeText(payload.text ?? null),
      systemKind: inferTimelineSystemKind(payload),
      callProvider: null,
      callDirection: null,
      callStatus: null,
      callMedium: null,
      callStartedAt: null,
      callEndedAt: null,
      callDurationSeconds: null,
      callDisconnectedCause: null,
      metadataJson: payload.metadata ? JSON.stringify(payload.metadata) : null,
      createdAt: event.observed_at,
      updatedAt: event.observed_at,
    })
    .onConflictDoUpdate({
      target: timelineEvents.id,
      set: {
        actorContactId,
        actorSourceKey: payload.actorSourceKey ?? null,
        actorName: actorContactId ? (cache.contactNameMap.get(actorContactId) ?? null) : null,
        subjectContactId,
        subjectSourceKey: payload.subjectSourceKey ?? null,
        eventAt: payload.eventAt,
        text: normalizeText(payload.text ?? null),
        systemKind: inferTimelineSystemKind(payload),
        callProvider: null,
        callDirection: null,
        callStatus: null,
        callMedium: null,
        callStartedAt: null,
        callEndedAt: null,
        callDurationSeconds: null,
        callDisconnectedCause: null,
        metadataJson: payload.metadata ? JSON.stringify(payload.metadata) : null,
        updatedAt: event.observed_at,
      },
    })
    .run();

  // Timeline entries carry no names a message shows; only the conversation's summary moves.
  changes.dirtyConversationSummaryIds.add(conversationId);
}

function projectCallEvent(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as CallPayload;
  const conversationId = ensureConversationStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    event.observed_at,
  );
  const actorContactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.initiatorSourceKey,
    event.observed_at,
  );
  const subjectContactId = resolveOrEnsureContact(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.primaryRemoteSourceKey,
    event.observed_at,
  );

  const metadata = {
    ...(payload.metadata ?? {}),
    providerCallType: payload.providerCallType ?? null,
    answeredAt: payload.answeredAt ?? null,
    endedAt: payload.endedAt ?? null,
    disconnectedCause: payload.disconnectedCause ?? null,
    remoteAddress: payload.remoteAddress ?? null,
    remoteDisplayName: payload.remoteDisplayName ?? null,
  };

  conn
    .insert(timelineEvents)
    .values({
      id:
        (event.platform === "whatsapp"
          ? conn.get<{ id: string }>(
              sql`SELECT id FROM timeline_events WHERE platform = ${event.platform} AND account_key = ${event.account_key} AND source_event_key = ${payload.sourceCallKey}`,
            )?.id
          : undefined) ??
        hashId("timeline_event", `${event.platform}:${event.account_key}:${payload.sourceCallKey}`),
      platform: event.platform,
      accountKey: event.account_key,
      conversationId,
      sourceEventKey: payload.sourceCallKey,
      eventKind: "system_message",
      actorContactId,
      actorSourceKey: payload.initiatorSourceKey ?? null,
      actorName: actorContactId ? (cache.contactNameMap.get(actorContactId) ?? null) : null,
      subjectContactId,
      subjectSourceKey: payload.primaryRemoteSourceKey ?? null,
      eventAt: payload.startedAt,
      text: buildCallSummary(payload),
      systemKind: "call",
      callProvider: payload.provider,
      callDirection: payload.direction,
      callStatus: payload.status,
      callMedium: payload.medium,
      callStartedAt: payload.startedAt,
      callEndedAt: payload.endedAt ?? null,
      callDurationSeconds: payload.durationSeconds ?? null,
      callDisconnectedCause: payload.disconnectedCause ?? null,
      metadataJson: JSON.stringify(metadata),
      createdAt: event.observed_at,
      updatedAt: event.observed_at,
    })
    .onConflictDoUpdate({
      target: timelineEvents.id,
      set: {
        actorContactId,
        actorSourceKey: payload.initiatorSourceKey ?? null,
        actorName: actorContactId ? (cache.contactNameMap.get(actorContactId) ?? null) : null,
        subjectContactId,
        subjectSourceKey: payload.primaryRemoteSourceKey ?? null,
        eventAt: payload.startedAt,
        text: buildCallSummary(payload),
        systemKind: "call",
        callProvider: payload.provider,
        callDirection: payload.direction,
        callStatus: payload.status,
        callMedium: payload.medium,
        callStartedAt: payload.startedAt,
        callEndedAt: payload.endedAt ?? null,
        callDurationSeconds: payload.durationSeconds ?? null,
        callDisconnectedCause: payload.disconnectedCause ?? null,
        metadataJson: JSON.stringify(metadata),
        updatedAt: event.observed_at,
      },
    })
    .run();

  // Timeline entries carry no names a message shows; only the conversation's summary moves.
  changes.dirtyConversationSummaryIds.add(conversationId);
}

function projectCallDeleteEvent(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
  event: ProjectableRawEvent,
): void {
  const payload = JSON.parse(event.payload_json) as Pick<
    CallPayload,
    "sourceConversationKey" | "provider" | "direction"
  >;
  const conversationId = ensureConversationStub(
    conn,
    cache,
    event.platform,
    event.account_key,
    payload.sourceConversationKey,
    event.observed_at,
  );
  const provider = typeof payload.provider === "string" ? payload.provider : null;
  const direction = typeof payload.direction === "string" ? payload.direction : null;

  conn.run(sql`
    DELETE FROM timeline_events
    WHERE conversation_id = ${conversationId}
      AND system_kind = 'call'
      ${provider ? sql`AND call_provider = ${provider}` : sql``}
      ${direction ? sql`AND call_direction = ${direction}` : sql``}
  `);

  changes.dirtyConversationSummaryIds.add(conversationId);
}

function refreshConversationSummariesForIds(
  conn: LocalDbExecutor,
  conversationIds: Set<string>,
): void {
  const latestMessageId = sql`(
    SELECT m.id
    FROM messages m
    WHERE m.conversation_id = conversations.id
    ORDER BY m.sent_at DESC, m.updated_at DESC, m.id DESC
    LIMIT 1
  )`;
  const latestMessageAt = sql`(
    SELECT m.sent_at
    FROM messages m
    WHERE m.conversation_id = conversations.id
    ORDER BY m.sent_at DESC, m.updated_at DESC, m.id DESC
    LIMIT 1
  )`;
  const latestMessagePreview = sql`(
    SELECT m.content
    FROM messages m
    WHERE m.conversation_id = conversations.id
    ORDER BY m.sent_at DESC, m.updated_at DESC, m.id DESC
    LIMIT 1
  )`;
  const latestSystemMessageAt = sql`(
    SELECT te.event_at
    FROM timeline_events te
    WHERE te.conversation_id = conversations.id
      AND te.event_kind = 'system_message'
    ORDER BY te.event_at DESC, te.updated_at DESC, te.id DESC
    LIMIT 1
  )`;
  const latestSystemMessagePreview = sql`(
    SELECT te.text
    FROM timeline_events te
    WHERE te.conversation_id = conversations.id
      AND te.event_kind = 'system_message'
    ORDER BY te.event_at DESC, te.updated_at DESC, te.id DESC
    LIMIT 1
  )`;
  for (const chunk of chunkArray([...conversationIds], SQL_CHUNK_SIZE)) {
    conn.run(sql`
      UPDATE conversations
      SET
        last_message_id = CASE
          WHEN ${latestSystemMessageAt} IS NOT NULL
            AND (${latestMessageAt} IS NULL OR ${latestSystemMessageAt} > ${latestMessageAt})
          THEN NULL
          ELSE ${latestMessageId}
        END,
        last_message_at = CASE
          WHEN ${latestSystemMessageAt} IS NOT NULL
            AND (${latestMessageAt} IS NULL OR ${latestSystemMessageAt} > ${latestMessageAt})
          THEN ${latestSystemMessageAt}
          ELSE ${latestMessageAt}
        END,
        last_message_preview = CASE
          WHEN ${latestSystemMessageAt} IS NOT NULL
            AND (${latestMessageAt} IS NULL OR ${latestSystemMessageAt} > ${latestMessageAt})
          THEN ${latestSystemMessagePreview}
          ELSE ${latestMessagePreview}
        END,
        unread_count = (
          CASE
            WHEN conversations.is_active = 0 THEN 0
            ELSE (
              SELECT COUNT(*)
              FROM messages m
              WHERE m.conversation_id = conversations.id
                AND m.is_from_me = 0
                AND m.is_deleted = 0
                AND m.read_at IS NULL
            )
          END
        )
      WHERE id IN (${sqlValueList(chunk)})
    `);
  }
}

// Messages are not updated here: every conversation the contact appears in is swept instead
// (see expandDirtyConversationIds), which re-derives the names its messages carry.
function refreshContactFanoutForIds(conn: LocalDbExecutor, contactIds: Set<string>): void {
  for (const chunk of chunkArray([...contactIds], SQL_CHUNK_SIZE)) {
    conn.run(sql`
      UPDATE conversation_participants
      SET participant_name = (
        SELECT name FROM contacts WHERE id = conversation_participants.contact_id
      )
      WHERE contact_id IN (${sqlValueList(chunk)})
    `);
    conn.run(sql`
      UPDATE timeline_events
      SET actor_name = (
        SELECT name FROM contacts WHERE id = timeline_events.actor_contact_id
      )
      WHERE actor_contact_id IN (${sqlValueList(chunk)})
    `);
    conn.run(sql`
      UPDATE message_reactions
      SET reactor_name = (
        SELECT name FROM contacts WHERE id = message_reactions.reactor_contact_id
      )
      WHERE reactor_contact_id IN (${sqlValueList(chunk)})
    `);
  }
}

function expandDirtyConversationIds(conn: LocalDbExecutor, changes: ProjectionChangeSet): void {
  if (changes.dirtyContactIds.size === 0) {
    return;
  }

  // A contact's name is on its participant rows and on the messages it sent, which can be in
  // conversations it is no longer a participant of.
  for (const chunk of chunkArray([...changes.dirtyContactIds], SQL_CHUNK_SIZE)) {
    const rows = conn.all<{ conversation_id: string }>(sql`
      SELECT conversation_id
      FROM conversation_participants
      WHERE contact_id IN (${sqlValueList(chunk)})
      UNION
      SELECT conversation_id
      FROM messages
      WHERE sender_contact_id IN (${sqlValueList(chunk)})
    `);
    for (const row of rows) {
      changes.dirtyConversationIds.add(row.conversation_id);
      changes.sweepConversationIds.add(row.conversation_id);
    }
  }
}

/**
 * Everything about a conversation that the names on its messages, and their search
 * documents, are derived from: its name and type, its participants and their names, and the
 * participant list search indexes. Null for a conversation that does not exist yet.
 */
function conversationNameFingerprint(conn: LocalDbExecutor, conversationId: string): string | null {
  const row = conn.get<{ fingerprint: string | null }>(sql`
    SELECT json_array(
      c.name,
      c.type,
      c.participant_names,
      (
        SELECT json_group_array(json_array(
          cp.contact_id, cp.source_participant_key, cp.participant_name, cp.is_self, cp.is_active
        ))
        FROM (
          SELECT *
          FROM conversation_participants
          WHERE conversation_id = c.id
          ORDER BY contact_id, source_participant_key
        ) cp
      )
    ) AS fingerprint
    FROM conversations c
    WHERE c.id = ${conversationId}
  `);
  return row?.fingerprint ?? null;
}

const [REFRESH_NAMES_BEFORE_SCOPE, REFRESH_NAMES_AFTER_SCOPE] = refreshMessageNamesStatement(
  "\u0000scope\u0000",
).split("\u0000scope\u0000") as [string, string];

/** See refreshMessageNamesStatement; `scope` selects the messages to refresh. */
function refreshMessageNames(conn: LocalDbExecutor, scope: SQL): void {
  conn.all(
    sql`${sql.raw(REFRESH_NAMES_BEFORE_SCOPE)}${scope}${sql.raw(REFRESH_NAMES_AFTER_SCOPE)}`,
  );
}

function snapshotConversationNames(
  conn: LocalDbExecutor,
  changes: ProjectionChangeSet,
  conversationId: string,
): void {
  changes.dirtyConversationIds.add(conversationId);
  if (!changes.conversationNameSnapshots.has(conversationId)) {
    changes.conversationNameSnapshots.set(
      conversationId,
      conversationNameFingerprint(conn, conversationId),
    );
  }
}

/** Conversations up to this size are swept inside the projection transaction. */
const INLINE_SWEEP_MAX_MESSAGES = 500;

/**
 * Refreshes the names on every message of the conversations to sweep and re-indexes them.
 * A large conversation is handed to the search-index drain instead, which does the same work
 * a slice at a time: rewriting a hundred thousand messages here would hold the write lock,
 * and on an inline projection the daemon's thread, for seconds.
 */
function sweepConversations(conn: LocalDbExecutor, changes: ProjectionChangeSet): void {
  const timestamp = Date.now();
  for (const chunk of chunkArray([...changes.sweepConversationIds], SQL_CHUNK_SIZE)) {
    // Counted only as far as the threshold: counting a huge conversation is itself slow.
    const sizes = chunk.map((conversationId) => ({
      conversation_id: conversationId,
      messages:
        conn.get<{ messages: number }>(sql`
          SELECT COUNT(*) AS messages
          FROM (
            SELECT 1 FROM messages
            WHERE conversation_id = ${conversationId}
            LIMIT ${INLINE_SWEEP_MAX_MESSAGES + 1}
          )
        `)?.messages ?? 0,
    }));
    const inline = sizes
      .filter((row) => row.messages <= INLINE_SWEEP_MAX_MESSAGES)
      .map((row) => row.conversation_id);
    for (const row of sizes) {
      if (row.messages === 0) {
        continue;
      }
      if (row.messages > INLINE_SWEEP_MAX_MESSAGES) {
        conn.run(sql`
          INSERT INTO message_fts_conversation_queue (
            conversation_id, reason, after_sent_at, after_rowid, queued_at, updated_at
          )
          VALUES (${row.conversation_id}, 'projection', NULL, NULL, ${timestamp}, ${timestamp})
          ON CONFLICT(conversation_id) DO UPDATE SET
            after_sent_at = NULL,
            after_rowid = NULL,
            updated_at = excluded.updated_at
        `);
      }
    }
    for (const inlineChunk of chunkArray(inline, SQL_CHUNK_SIZE)) {
      refreshMessageNames(conn, sql`conversation_id IN (${sqlValueList(inlineChunk)})`);
      const rows = conn.all<{ id: string }>(sql`
        SELECT id FROM messages WHERE conversation_id IN (${sqlValueList(inlineChunk)})
      `);
      for (const row of rows) {
        changes.dirtyMessageIds.add(row.id);
      }
    }
  }
}

function refreshParticipantNamesForIds(conn: LocalDbExecutor, conversationIds: Set<string>): void {
  for (const chunk of chunkArray([...conversationIds], SQL_CHUNK_SIZE)) {
    conn.run(sql`
      UPDATE conversation_participants
      SET participant_name = (
        WITH resolved AS (
          SELECT
            ${sql.raw(nonEmpty("(SELECT name FROM contacts WHERE id = conversation_participants.contact_id)"))} AS contact_name,
            CASE
              WHEN conversation_participants.is_self = 0
                AND (
                  SELECT type
                  FROM conversations
                  WHERE id = conversation_participants.conversation_id
                ) = 'dm'
                AND (
                  SELECT COUNT(*)
                  FROM conversation_participants cp2
                  WHERE cp2.conversation_id = conversation_participants.conversation_id
                    AND cp2.is_active = 1
                    AND cp2.is_self = 0
                ) = 1
              THEN ${sql.raw(nonEmpty("(SELECT name FROM conversations WHERE id = conversation_participants.conversation_id AND name_is_derived = 0)"))}
              ELSE NULL
            END AS dm_name,
            ${sql.raw(nonEmpty("conversation_participants.participant_name"))} AS current_name
        )
        SELECT CASE
          WHEN ${sql.raw(isHumanDisplayName("contact_name"))} THEN contact_name
          WHEN ${sql.raw(isHumanDisplayName("dm_name"))} THEN dm_name
          WHEN ${sql.raw(isHumanDisplayName("current_name"))} THEN current_name
          ELSE COALESCE(contact_name, current_name)
        END
        FROM resolved
      )
      WHERE conversation_id IN (${sqlValueList(chunk)})
    `);
    conn.run(sql`
      UPDATE conversations
      SET participant_names = (
        SELECT GROUP_CONCAT(cp.participant_name, ' | ')
        FROM conversation_participants cp
        WHERE cp.conversation_id = conversations.id
          AND cp.is_active = 1
          AND cp.participant_name IS NOT NULL
          AND cp.participant_name <> ''
      )
      WHERE id IN (${sqlValueList(chunk)})
    `);
  }
}

/**
 * Names a one-to-one conversation after its participants while it has no name of its own (or
 * only a raw handle), and keeps that name following them; a name the platform supplied stays.
 */
function refreshConversationNamesForIds(conn: LocalDbExecutor, conversationIds: Set<string>): void {
  for (const chunk of chunkArray([...conversationIds], SQL_CHUNK_SIZE)) {
    conn.run(sql`
      UPDATE conversations
      SET name = participant_names, name_is_derived = 1
      WHERE id IN (${sqlValueList(chunk)})
        AND (
          (name_is_derived = 1 AND name IS NOT participant_names)
          OR name IS NULL
          OR name = ''
          OR name = source_conversation_key
          OR name GLOB '+*'
          OR name LIKE 'imessage:%'
          OR name LIKE '%@%'
        )
        AND type = 'dm'
        AND participant_names IS NOT NULL
        AND participant_names <> ''
    `);
  }
}

function refreshAttachmentCountsForIds(conn: LocalDbExecutor, messageIds: Set<string>): void {
  for (const chunk of chunkArray([...messageIds], SQL_CHUNK_SIZE)) {
    conn.run(sql`
      UPDATE messages
      SET attachment_count = (
        SELECT COUNT(*)
        FROM message_attachments ma
        WHERE ma.message_id = messages.id
      )
      WHERE id IN (${sqlValueList(chunk)})
    `);
  }
}

function refreshReactionCountsForIds(conn: LocalDbExecutor, messageIds: Set<string>): void {
  for (const chunk of chunkArray([...messageIds], SQL_CHUNK_SIZE)) {
    conn.run(sql`
      UPDATE messages
      SET reaction_count = (
        SELECT COUNT(*)
        FROM message_reactions mr
        WHERE mr.message_id = messages.id
          AND mr.is_active = 1
      )
      WHERE id IN (${sqlValueList(chunk)})
    `);
  }
}

function finalizeDeferredProjection(
  conn: LocalDbExecutor,
  cache: ProjectionCache,
  changes: ProjectionChangeSet,
): void {
  if (changes.dirtyContactIds.size > 0) {
    refreshContactFanoutForIds(conn, changes.dirtyContactIds);
    syncContactNameCache(conn, cache, changes.dirtyContactIds);
  }

  expandDirtyConversationIds(conn, changes);
  if (changes.dirtyConversationIds.size > 0) {
    refreshParticipantNamesForIds(conn, changes.dirtyConversationIds);
    refreshConversationNamesForIds(conn, changes.dirtyConversationIds);
    syncConversationNameCache(conn, cache, changes.dirtyConversationIds);
    for (const conversationId of changes.dirtyConversationIds) {
      changes.dirtyConversationSummaryIds.add(conversationId);
      // Events re-observe conversations all the time; only a real change reaches messages.
      if (
        !changes.sweepConversationIds.has(conversationId) &&
        changes.conversationNameSnapshots.get(conversationId) !==
          conversationNameFingerprint(conn, conversationId)
      ) {
        changes.sweepConversationIds.add(conversationId);
      }
    }
  }

  // Messages projected in this batch took their names from the cache as it was mid-batch.
  for (const chunk of chunkArray([...changes.dirtyMessageIds], SQL_CHUNK_SIZE)) {
    refreshMessageNames(conn, sql`id IN (${sqlValueList(chunk)})`);
  }
  if (changes.sweepConversationIds.size > 0) {
    sweepConversations(conn, changes);
  }

  if (changes.dirtyConversationSummaryIds.size > 0) {
    refreshConversationSummariesForIds(conn, changes.dirtyConversationSummaryIds);
  }

  if (changes.dirtyMessageIds.size > 0) {
    if (changes.touchedAttachments) {
      refreshAttachmentCountsForIds(conn, changes.dirtyMessageIds);
    }
    if (changes.touchedReactions) {
      refreshReactionCountsForIds(conn, changes.dirtyMessageIds);
    }
  }
}

function summarizeResult(
  db: CuedDatabase,
  appliedRawEvents: number,
  projectionWatermark: number,
  rangeStartRowId: number | null,
  rangeEndRowId: number | null,
  completed: boolean,
  nextStartRowId: number | null,
  options: { includeOverview?: boolean } = {},
): ProjectionRangeResult {
  const overview =
    options.includeOverview === false ? emptyProjectionOverview() : buildOverview(db);
  return {
    ...overview,
    appliedRawEvents,
    projectionWatermark,
    completed,
    nextStartRowId,
    rangeStartRowId,
    rangeEndRowId,
  };
}

function projectEventBatch(
  db: CuedDatabase,
  input: {
    mode: ProjectionMode;
    rawEvents: RawEventRow[];
    projectionWatermark: number | null;
    lastRebuildAt?: number | null;
    resetCache?: boolean;
    clearState?: boolean;
  },
): number {
  const storedCache = input.resetCache ? resetProjectionCache(db) : getProjectionCache(db);
  const batchCache = createProjectionCacheOverlay(storedCache);
  const cache = batchCache.cache;
  const changes = createProjectionChangeSet();
  const shapedEvents: Array<{
    rawEvent: RawEventRow;
    platform: Platform;
    account_key: string;
    entity_kind: RawEventEntityKind;
    event_kind: string;
    normalized_schema: string;
    observed_at: number;
    payload_json: string;
  }> = [];

  for (const event of input.rawEvents) {
    let normalizedEvent: ReturnType<typeof normalizeStoredRawEventForProjection>;
    try {
      normalizedEvent = normalizeStoredRawEventForProjection(
        {
          entityKind: event.entity_kind as RawEventEntityKind,
          eventKind: event.event_kind,
          normalizedSchema: event.normalized_schema,
        },
        JSON.parse(event.payload_json) as RawEventPayload,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.quarantineRawEventProjectionFailure(
        {
          ...event,
          entity_kind: event.entity_kind as RawEventEntityKind,
        },
        new Error(`Failed to normalize raw event (${describeRawEventContext(event)}): ${message}`),
      );
      continue;
    }
    shapedEvents.push({
      rawEvent: event,
      platform: event.platform,
      account_key: event.account_key,
      entity_kind: normalizedEvent.entityKind,
      event_kind: normalizedEvent.eventKind,
      normalized_schema: normalizedEvent.normalizedSchema,
      observed_at: event.observed_at,
      payload_json: JSON.stringify(normalizedEvent.payload),
    });
  }
  const projectionFailures: Array<{ event: RawEventRow; error: unknown }> = [];

  try {
    // Take the write lock up front. A deferred transaction reads first and upgrades on its
    // first write, and SQLite refuses that upgrade outright ("database is locked", no busy
    // wait) if any other connection committed in between, which failed whole projection runs
    // whenever the daemon wrote a heartbeat or a sync checkpoint at the wrong moment.
    db.orm().transaction(
      (tx) => {
        const projectedAt = Date.now();
        if (input.clearState) {
          clearProjectedState(tx);
        }

        for (const shapedEvent of shapedEvents) {
          const eventOverlay = createProjectionCacheOverlay(cache);
          const eventCache = eventOverlay.cache;
          const eventChanges = createProjectionChangeSet();
          tx.run(sql.raw(`SAVEPOINT projection_event_${shapedEvent.rawEvent.rowid}`));
          try {
            if (shapedEvent.entity_kind === "contact" && shapedEvent.event_kind === "aliased") {
              projectWhatsAppIdentityAlias(tx, eventCache, eventChanges, shapedEvent);
            } else {
              shapedEvent.payload_json = canonicalizeWhatsAppPayload(
                tx,
                shapedEvent.platform,
                shapedEvent.account_key,
                shapedEvent.payload_json,
              );
              if (shapedEvent.entity_kind === "contact") {
                projectContactObservation(tx, eventCache, eventChanges, shapedEvent);
              } else if (shapedEvent.entity_kind === "conversation") {
                projectConversationObservation(tx, eventCache, eventChanges, shapedEvent);
              } else if (shapedEvent.entity_kind === "call") {
                if (shapedEvent.event_kind === "deleted") {
                  projectCallDeleteEvent(tx, eventCache, eventChanges, shapedEvent);
                } else {
                  projectCallEvent(tx, eventCache, eventChanges, shapedEvent);
                }
              } else if (shapedEvent.entity_kind === "message") {
                projectMessageEvent(tx, eventCache, eventChanges, shapedEvent);
              } else if (shapedEvent.entity_kind === "reaction") {
                projectReactionEvent(tx, eventCache, eventChanges, shapedEvent);
              } else if (shapedEvent.entity_kind === "participant") {
                projectParticipantEvent(tx, eventCache, eventChanges, shapedEvent);
              } else if (shapedEvent.entity_kind === "timeline_event") {
                projectTimelineEvent(tx, eventCache, eventChanges, shapedEvent);
              }
            }
            tx.run(sql.raw(`RELEASE projection_event_${shapedEvent.rawEvent.rowid}`));
            eventOverlay.commit();
            mergeProjectionChangeSet(changes, eventChanges);
          } catch (error) {
            // Leave the watermark unchanged so the existing batch retry can recover the write.
            if (isSqliteStorageError(error)) throw error;
            tx.run(sql.raw(`ROLLBACK TO projection_event_${shapedEvent.rawEvent.rowid}`));
            tx.run(sql.raw(`RELEASE projection_event_${shapedEvent.rawEvent.rowid}`));
            forgetLoadedEntries(storedCache);
            projectionFailures.push({ event: shapedEvent.rawEvent, error });
          }
        }

        finalizeDeferredProjection(tx, cache, changes);
        if (input.projectionWatermark != null) {
          upsertProjectionState(tx, {
            projectionWatermark: input.projectionWatermark,
            lastProjectedAt: projectedAt,
            lastRebuildAt: input.lastRebuildAt,
          });
        }
      },
      { behavior: "immediate" },
    );
  } catch (error) {
    projectionCaches.delete(db);
    throw error;
  }
  batchCache.commit();
  for (const failure of projectionFailures) {
    db.quarantineRawEventProjectionFailure(
      {
        ...failure.event,
        entity_kind: failure.event.entity_kind as RawEventEntityKind,
      },
      failure.error,
    );
  }
  db.enqueueMessageFtsIndex(changes.dirtyMessageIds, `projection:${input.mode}`);
  return shapedEvents.length - projectionFailures.length;
}

function projectRangeInternal(
  db: CuedDatabase,
  input: {
    mode: ProjectionMode;
    startRowId: number;
    endRowId: number;
    limit?: number;
    includeOverview?: boolean;
  },
): ProjectionRangeResult {
  if (input.endRowId < input.startRowId) {
    const projection = db.getProjectionState();
    return summarizeResult(db, 0, projection.projection_watermark, null, null, true, null, {
      includeOverview: input.includeOverview,
    });
  }

  const currentProjectionState = db.getProjectionState();
  const rawEvents = db.listRawEventsInRange(input.startRowId, input.endRowId, input.limit);
  if (rawEvents.length === 0) {
    return summarizeResult(
      db,
      0,
      currentProjectionState.projection_watermark,
      input.startRowId,
      input.endRowId,
      true,
      null,
      { includeOverview: input.includeOverview },
    );
  }

  const appliedEndRowId = rawEvents[rawEvents.length - 1]!.rowid;
  const completed = appliedEndRowId >= input.endRowId;
  const nextStartRowId = completed ? null : appliedEndRowId + 1;
  const deferredProjectionWatermark = Math.max(
    currentProjectionState.projection_watermark,
    appliedEndRowId,
  );
  const committedProjectionWatermark =
    input.mode === "realtime"
      ? input.startRowId === currentProjectionState.projection_watermark + 1
        ? deferredProjectionWatermark
        : null
      : deferredProjectionWatermark;
  const projectedEventCount = projectEventBatch(db, {
    mode: input.mode,
    rawEvents,
    projectionWatermark: committedProjectionWatermark,
    lastRebuildAt: input.mode === "rebuild" ? Date.now() : undefined,
  });

  const projectionWatermark =
    committedProjectionWatermark ?? db.getProjectionState().projection_watermark;

  return summarizeResult(
    db,
    projectedEventCount,
    projectionWatermark,
    input.startRowId,
    input.endRowId,
    completed,
    nextStartRowId,
    { includeOverview: input.includeOverview },
  );
}

export function projectRealtimeRange(
  db: CuedDatabase,
  options: {
    startRowId: number;
    endRowId: number;
    batchSize?: number;
    includeOverview?: boolean;
  },
): ProjectionRangeResult {
  let currentStartRowId = options.startRowId;
  let lastResult = summarizeResult(
    db,
    0,
    db.getProjectionState().projection_watermark,
    null,
    null,
    true,
    null,
    { includeOverview: options.includeOverview },
  );
  while (currentStartRowId <= options.endRowId) {
    const result = projectRangeInternal(db, {
      mode: "realtime",
      startRowId: currentStartRowId,
      endRowId: options.endRowId,
      limit: options.batchSize,
      includeOverview: options.includeOverview,
    });
    lastResult = {
      ...result,
      appliedRawEvents: lastResult.appliedRawEvents + result.appliedRawEvents,
      rangeStartRowId: options.startRowId,
      rangeEndRowId: options.endRowId,
    };
    if (result.completed || result.nextStartRowId == null) {
      break;
    }
    currentStartRowId = result.nextStartRowId;
  }
  return {
    ...lastResult,
    completed: true,
    nextStartRowId: null,
    rangeStartRowId: options.startRowId,
    rangeEndRowId: options.endRowId,
  };
}

export function projectDeferredRange(
  db: CuedDatabase,
  options: {
    startRowId: number;
    endRowId: number;
    limit?: number;
    includeOverview?: boolean;
  },
): ProjectionRangeResult {
  return projectRangeInternal(db, {
    mode: "deferred",
    startRowId: options.startRowId,
    endRowId: options.endRowId,
    limit: options.limit,
    includeOverview: options.includeOverview,
  });
}

export function projectPendingRawEvents(
  db: CuedDatabase,
  options?: {
    limit?: number;
  },
): ProjectionOverview {
  const backlog = db.getProjectionBacklog();
  if (backlog.pending_raw_events === 0) {
    const result = summarizeResult(db, 0, backlog.projection_watermark, null, null, true, null);
    return {
      contacts: result.contacts,
      conversations: result.conversations,
      messages: result.messages,
      rawEvents: result.rawEvents,
      appliedRawEvents: result.appliedRawEvents,
      projectionWatermark: result.projectionWatermark,
    };
  }

  const result = projectDeferredRange(db, {
    startRowId: backlog.projection_watermark + 1,
    endRowId: backlog.max_raw_event_rowid,
    limit: options?.limit,
  });

  return {
    contacts: result.contacts,
    conversations: result.conversations,
    messages: result.messages,
    rawEvents: result.rawEvents,
    appliedRawEvents: result.appliedRawEvents,
    projectionWatermark: result.projectionWatermark,
  };
}

export function rebuildProjectedState(
  db: CuedDatabase,
  options: {
    limit?: number;
  } = {},
): ProjectionOverview {
  const batchSize =
    options.limit != null && Number.isFinite(options.limit) && options.limit > 0
      ? Math.trunc(options.limit)
      : Number.MAX_SAFE_INTEGER;
  const firstRawEvents = db.listRawEventsAfter(0, batchSize);
  if (firstRawEvents.length === 0) {
    projectEventBatch(db, {
      mode: "rebuild",
      rawEvents: [],
      projectionWatermark: 0,
      lastRebuildAt: Date.now(),
      resetCache: true,
      clearState: true,
    });
    const result = summarizeResult(db, 0, 0, null, null, true, null);
    return {
      contacts: result.contacts,
      conversations: result.conversations,
      messages: result.messages,
      rawEvents: result.rawEvents,
      appliedRawEvents: result.appliedRawEvents,
      projectionWatermark: result.projectionWatermark,
    };
  }

  const lastRebuildAt = Date.now();
  let rawEvents = firstRawEvents;
  let appliedRawEvents = 0;
  let projectionWatermark = 0;
  let clearState = true;
  while (rawEvents.length > 0) {
    projectionWatermark = rawEvents[rawEvents.length - 1]!.rowid;
    projectEventBatch(db, {
      mode: "rebuild",
      rawEvents,
      projectionWatermark,
      lastRebuildAt,
      resetCache: clearState,
      clearState,
    });
    appliedRawEvents += rawEvents.length;
    clearState = false;
    rawEvents = db.listRawEventsAfter(projectionWatermark, batchSize);
  }

  const result = summarizeResult(
    db,
    appliedRawEvents,
    projectionWatermark,
    1,
    projectionWatermark,
    true,
    null,
  );
  return {
    contacts: result.contacts,
    conversations: result.conversations,
    messages: result.messages,
    rawEvents: result.rawEvents,
    appliedRawEvents: result.appliedRawEvents,
    projectionWatermark: result.projectionWatermark,
  };
}
