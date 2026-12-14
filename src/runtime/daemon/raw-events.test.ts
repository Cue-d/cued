import { describe, expect, it, vi } from "vitest";
import type { ProviderRawEventInput } from "../../core/types/provider.js";
import { IngestRunSupersededError } from "./ingest-run.js";
import { SyncEventWriter } from "./raw-events.js";

function event(id: string, normalizedSchema?: string): ProviderRawEventInput {
  return {
    id,
    dedupeKey: id,
    platform: "whatsapp",
    accountKey: "local",
    observedAt: 1,
    entityKind: "message",
    eventKind: "created",
    normalizedSchema,
    payload: {
      sourceMessageKey: id,
      sourceConversationKey: "chat",
      senderSourceKey: "person",
      content: "hello",
      sentAt: 1,
    },
  };
}

function fixture() {
  const seen = new Set<string>();
  const insertRawEvents = vi.fn((events: ProviderRawEventInput[]) => {
    const insertedRows = events.flatMap((event) => {
      if (seen.has(event.id)) return [];
      seen.add(event.id);
      return [{ rowId: seen.size, event }];
    });
    return {
      insertedCount: insertedRows.length,
      insertedRows,
      firstInsertedRowId: insertedRows[0]?.rowId ?? null,
      lastInsertedRowId: insertedRows.at(-1)?.rowId ?? null,
    };
  });
  return { insertRawEvents };
}

describe("sync event writer", () => {
  it("counts only inserted events across pages and reports each slice with sync provenance", async () => {
    const db = fixture();
    const observed: string[] = [];
    const writer = new SyncEventWriter(db, {
      onInserted: ({ insertedRows }) => {
        for (const { event } of insertedRows) {
          expect(event.provenance?.acquisitionMode).toBe("sync");
          observed.push(event.id);
        }
      },
    });
    const page = Array.from({ length: 120 }, (_, i) => event(String(i)));
    await writer.insertPage(page);
    await writer.insertPage([page[0]!, event("new", "message.created@2")]);
    await writer.insertPage([page[1]!]);
    expect(observed).toEqual([...page.map((event) => event.id), "new"]);
    expect(writer).toMatchObject({
      ingestedCount: 123,
      insertedCount: 121,
      firstInsertedRowId: 1,
      lastInsertedRowId: 121,
      insertedRawEventSchemas: { "message.created": 120, "message.created@2": 1 },
    });
  });

  it("yields after the slice budget and stops before writing a superseded run", async () => {
    const db = fixture();
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const landed: Array<number | null> = [];
    let otherWorkRan = false;
    setImmediate(() => {
      otherWorkRan = true;
    });
    const writer = new SyncEventWriter(db, {
      onInserted: ({ lastInsertedRowId }) => {
        landed.push(lastInsertedRowId);
        elapsed += 12;
      },
      assertStillWanted: () => {
        if (landed.length === 2) throw new IngestRunSupersededError("run-1");
      },
    });
    try {
      const page = Array.from({ length: 120 }, (_, i) => event(String(i)));
      await expect(writer.insertPage(page)).rejects.toBeInstanceOf(IngestRunSupersededError);
      expect(otherWorkRan).toBe(true);
      expect(landed).toEqual([50, 100]);
      expect(db.insertRawEvents).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("does nothing for an empty page", async () => {
    const db = fixture();
    const writer = new SyncEventWriter(db);
    await writer.insertPage([]);
    expect(db.insertRawEvents).not.toHaveBeenCalled();
    expect(writer.insertedCount).toBe(0);
    expect(writer.firstInsertedRowId).toBeNull();
    expect(writer.lastInsertedRowId).toBeNull();
    expect(writer.insertedRawEventSchemas).toBeUndefined();
  });
});
