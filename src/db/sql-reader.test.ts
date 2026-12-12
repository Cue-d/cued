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
