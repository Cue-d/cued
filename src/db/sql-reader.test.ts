import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SqlReader } from "./sql-reader.js";
import { openSqliteDatabase } from "./sqlite.js";

it("isolates a runaway query, cancels it on disconnect, and releases its slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cued-reader-"));
  const path = join(dir, "local.db");
  const db = openSqliteDatabase(path);
  const reader = new SqlReader(path, 5000);
  try {
    db.exec("CREATE TABLE fixture (id INTEGER); INSERT INTO fixture VALUES (1)");
    const caller = new AbortController();
    const signal = new AbortController().signal;
    const slow = reader.query(
      "WITH RECURSIVE r(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM r) SELECT sum(n) FROM r",
      caller.signal,
    );
    const stopped = expect(slow).rejects.toThrow("client disconnected");
    expect(await reader.query("SELECT * FROM fixture", signal)).toEqual([{ id: 1 }]);
    await expect(reader.query("DELETE FROM fixture", signal)).rejects.toThrow("read-only");
    caller.abort();
    await stopped;
    const reads = await Promise.all([
      reader.query("SELECT 1 AS n", signal),
      reader.query("SELECT x'01' AS b", signal),
    ]);
    expect(reads).toEqual([[{ n: 1 }], [{ b: { type: "Buffer", data: [1] } }]]);
  } finally {
    reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects an oversized result before IPC and keeps the reader usable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cued-reader-"));
  const path = join(dir, "local.db");
  const db = openSqliteDatabase(path);
  const reader = new SqlReader(path);
  const signal = new AbortController().signal;
  try {
    db.exec("CREATE TABLE fixture (id INTEGER)");
    // Each row is below the limit. Together they exceed it in UTF-8 bytes only.
    const query = `WITH rows(n) AS (VALUES (1), (2), (3))
      SELECT replace(printf('%.*c', 500000, 'x'), 'x', '界') AS text FROM rows`;
    await expect(reader.query(query, signal)).rejects.toThrow(/4 MiB.*LIMIT/);
    expect(await reader.query("SELECT 1 AS n", signal)).toEqual([{ n: 1 }]);
  } finally {
    reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
