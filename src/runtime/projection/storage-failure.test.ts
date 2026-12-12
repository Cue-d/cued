import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { CuedDatabase } from "../../db/database.js";
import { projectPendingRawEvents } from "./projector.js";

it.each([
  "SQLITE_FULL",
  "SQLITE_CANTOPEN",
  "SQLITE_IOERR_WRITE",
])("keeps the whole batch pending when an event write fails with %s", (code) => {
  const dir = mkdtempSync(join(tmpdir(), "cued-storage-"));
  const db = new CuedDatabase(join(dir, "local.db"));
  try {
    db.migrate();
    for (const id of ["first", "second"]) {
      db.insertRawEvent({
        id,
        dedupeKey: id,
        platform: "contacts",
        accountKey: "local",
        entityKind: "contact",
        eventKind: "observed",
        observedAt: 100,
        payload: { sourceEntityKey: id, fields: { display_name: id }, handles: [] },
      });
    }
    // Inject a driver error on the second write without exhausting real disk space.
    // biome-ignore lint/complexity/useLiteralKeys: access the private driver only in this test.
    db["sqlite"].function("fail_write", () => {
      throw new Database.SqliteError("storage unavailable", code);
    });
    db.orm().run(sql`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON contact_sources
        WHEN NEW.source_entity_key = 'second' BEGIN SELECT fail_write(); END`);
    expect(() => projectPendingRawEvents(db)).toThrow();
    expect(db.getProjectionState().projection_watermark).toBe(0);
    expect(db.orm().all(sql`SELECT id FROM contacts`)).toEqual([]);
    expect(db.orm().all(sql`SELECT raw_event_id FROM raw_event_projection_failures`)).toEqual([]);

    db.orm().run(sql`DROP TRIGGER fail_second`);
    expect(projectPendingRawEvents(db).appliedRawEvents).toBe(2);
    expect(db.orm().all(sql`SELECT source_entity_key FROM contact_sources ORDER BY 1`)).toEqual([
      { source_entity_key: "first" },
      { source_entity_key: "second" },
    ]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
