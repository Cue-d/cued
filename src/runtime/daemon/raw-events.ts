import type { ProviderRawEventInput, RawEventAcquisitionMode } from "../../core/types/provider.js";
import type { CuedDatabase } from "../../db/database.js";
import { INGEST_INSERT_SLICE_BUDGET_MS, INGEST_INSERT_SLICE_EVENTS, now } from "./settings.js";

type RawEventInsertResult = ReturnType<CuedDatabase["insertRawEvents"]>;

/**
 * One sync can span many pages. Only the row range and counts need to survive a slice:
 * message hooks see the actual rows immediately, before projection can run.
 */
export class SyncEventWriter {
  ingestedCount = 0;
  insertedCount = 0;
  firstInsertedRowId: number | null = null;
  lastInsertedRowId: number | null = null;
  rawEventInsertMs = 0;
  private readonly schemas = new Map<string, number>();

  constructor(
    private readonly db: Pick<CuedDatabase, "insertRawEvents">,
    private readonly hooks: {
      assertStillWanted?: () => void;
      onInserted?: (inserted: RawEventInsertResult) => void;
    } = {},
  ) {}

  // Inserts are idempotent and the checkpoint advances only after all pages land.
  readonly insertPage = async (events: ProviderRawEventInput[]): Promise<void> => {
    const started = now();
    this.ingestedCount += events.length;
    let offset = 0;
    while (offset < events.length) {
      const sliceStartedAt = performance.now();
      do {
        const slice = events.slice(offset, offset + INGEST_INSERT_SLICE_EVENTS);
        offset += slice.length;
        const inserted = this.db.insertRawEvents(withRawEventAcquisitionMode(slice, "sync"));
        this.hooks.onInserted?.(inserted);
        this.record(inserted);
      } while (
        offset < events.length &&
        performance.now() - sliceStartedAt < INGEST_INSERT_SLICE_BUDGET_MS
      );
      if (offset < events.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.hooks.assertStillWanted?.();
      }
    }
    this.rawEventInsertMs += now() - started;
  };

  private record(inserted: RawEventInsertResult): void {
    const { firstInsertedRowId: first, lastInsertedRowId: last } = inserted;
    if (first == null || last == null) return;
    this.firstInsertedRowId = Math.min(this.firstInsertedRowId ?? first, first);
    this.lastInsertedRowId = Math.max(this.lastInsertedRowId ?? last, last);
    this.insertedCount += inserted.insertedCount;
    for (const { event } of inserted.insertedRows) {
      const key =
        typeof event.normalizedSchema === "string" && event.normalizedSchema.length > 0
          ? event.normalizedSchema
          : `${event.entityKind}.${event.eventKind}`;
      this.schemas.set(key, (this.schemas.get(key) ?? 0) + 1);
    }
  }

  get insertedRawEventSchemas(): Record<string, number> | undefined {
    if (this.schemas.size === 0) return undefined;
    return Object.fromEntries(
      [...this.schemas].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  }
}

function withRawEventAcquisitionMode(
  rawEvents: ProviderRawEventInput[],
  acquisitionMode: RawEventAcquisitionMode,
): ProviderRawEventInput[] {
  return rawEvents.map((rawEvent) => ({
    ...rawEvent,
    provenance: {
      ...(rawEvent.provenance ?? {}),
      acquisitionMode,
    },
  }));
}

function isInboundMessageEvent(rawEvent: Record<string, unknown>): boolean {
  return (
    rawEvent.entityKind === "message" &&
    rawEvent.eventKind === "created" &&
    typeof rawEvent.payload === "object" &&
    rawEvent.payload !== null &&
    typeof (rawEvent.payload as Record<string, unknown>).senderSourceKey === "string" &&
    ((rawEvent.payload as Record<string, unknown>).senderSourceKey as string).length > 0
  );
}

export { isInboundMessageEvent, withRawEventAcquisitionMode };
