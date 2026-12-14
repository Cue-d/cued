import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CuedDatabase } from "./database.js";
import { openSqliteDatabase } from "./sqlite.js";
import { StatusReadCache } from "./status-read-cache.js";

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "cued-status-cache-"));
  directories.push(directory);
  const path = join(directory, "local.db");
  const db = openSqliteDatabase(path);
  db.pragma("journal_mode = WAL");
  db.exec(
    "CREATE TABLE items (id INTEGER PRIMARY KEY); CREATE TABLE daemon_state (heartbeat INTEGER)",
  );
  const cache = new StatusReadCache(db);
  let reads = 0;
  const count = () =>
    cache.read("items", () => {
      reads++;
      return (db.prepare("SELECT count(*) AS count FROM items").get() as { count: number }).count;
    });
  return { path, db, cache, count, reads: () => reads };
}

describe("status read cache", () => {
  it("reuses unchanged aggregates and invalidates own or external inserts, updates and deletes", () => {
    const { path, db, count, reads } = fixture();
    const other = openSqliteDatabase(path);
    try {
      expect(count()).toBe(0);
      expect(count()).toBe(0);
      expect(reads()).toBe(1);
      db.exec("INSERT INTO items VALUES(1)");
      expect(count()).toBe(1);
      other.exec("INSERT INTO items VALUES(2)");
      expect(count()).toBe(2);
      other.exec("DELETE FROM items WHERE id=1");
      expect(count()).toBe(1);
      db.exec("UPDATE items SET id=3");
      expect(count()).toBe(1);
      expect(reads()).toBe(5);
    } finally {
      other.close();
      db.close();
    }
  });

  it("never caches transaction-local values or reuses them after rollback", () => {
    const { db, count, reads } = fixture();
    try {
      expect(count()).toBe(0);
      expect(() =>
        db.transaction(() => {
          db.exec("INSERT INTO items VALUES(1)");
          expect(count()).toBe(1);
          throw new Error("rollback");
        })(),
      ).toThrow("rollback");
      expect(count()).toBe(0);
      expect(count()).toBe(0);
      expect(reads()).toBe(3);
      db.transaction(() => {
        db.exec("INSERT INTO items VALUES(2)");
        expect(count()).toBe(1);
      })();
      expect(count()).toBe(1);
    } finally {
      db.close();
    }
  });

  it("preserves heartbeat-only writes without hiding intervening data changes", () => {
    const { path, db, cache, count, reads } = fixture();
    const other = openSqliteDatabase(path);
    const heartbeat = () =>
      cache.recordUncountedWrite(db.prepare("INSERT INTO daemon_state VALUES(1)").run());
    try {
      expect(count()).toBe(0);
      heartbeat();
      expect(count()).toBe(0);
      expect(reads()).toBe(1);
      db.exec("INSERT INTO items VALUES(1)");
      heartbeat();
      expect(count()).toBe(1);
      other.exec("INSERT INTO items VALUES(2)");
      heartbeat();
      expect(count()).toBe(2);
      db.exec(
        "CREATE TEMP TRIGGER on_heartbeat AFTER INSERT ON daemon_state BEGIN INSERT INTO items VALUES (3); END",
      );
      heartbeat();
      expect(count()).toBe(3);
      expect(reads()).toBe(4);
    } finally {
      other.close();
      db.close();
    }
  });

  it("keeps aggregate counts across an empty sync but still detects new accounts", () => {
    const directory = mkdtempSync(join(tmpdir(), "cued-status-sync-"));
    directories.push(directory);
    const db = new CuedDatabase(join(directory, "local.db"));
    const account = { platform: "slack", accountKey: "T1" } as const;
    try {
      db.migrate();
      db.upsertSourceAccount(account);
      const version = db.statusContentVersion();
      expect(db.getMenuBarOverview().sourceAccounts).toBe(1);
      const changes = db.totalChanges();
      db.upsertSourceAccount({ ...account, displayName: null, status: "active" });
      expect(db.totalChanges()).toBe(changes);

      const id = db.queueSyncRun({ ...account, runType: "sync", trigger: "test" });
      expect(db.claimNextQueuedRun()?.id).toBe(id);
      db.updateRunProgress(id, { leaseMs: 1000 });
      expect(db.statusContentVersion()).toBe(version);
      db.upsertSyncProofs({
        ...account,
        proofs: Array.from({ length: 200 }, (_, index) => ({
          scope: { kind: "conversation", key: `C${index}` },
          proofKind: "messages",
          status: "complete",
          observedAt: 200,
        })),
      });
      expect(db.listSyncProofs(account.platform, account.accountKey)).toHaveLength(200);
      db.upsertSourceAccounts([{ ...account, displayName: "Renamed" }]);
      db.upsertCheckpoint({ ...account, syncMode: "incremental", lastSuccessAt: 200 });
      db.finishRun(id);
      expect(db.statusContentVersion()).toBe(version);
      expect(db.getSourceAccountDisplayName("slack", "T1")).toBe("Renamed");

      const named = { ...account, displayName: "Renamed", metadata: { team: 1 } };
      const beforeBatch = db.totalChanges();
      db.upsertSourceAccounts([named, named, { ...named, status: "paused" }]);
      expect(db.totalChanges()).toBe(beforeBatch + 2);
      expect(
        db.sqliteHandle().prepare("SELECT status, metadata_json FROM source_accounts").get(),
      ).toEqual({ status: "paused", metadata_json: '{"team":1}' });

      db.upsertSourceAccounts([account, { ...account, accountKey: "T2" }]);
      db.queueSyncRuns([{ ...account, runType: "sync", trigger: "test" }]);
      expect(db.getMenuBarOverview().sourceAccounts).toBe(2);
    } finally {
      db.close();
    }
  });

  it("reports failed and deferred syncs without recounting unchanged history", () => {
    const directory = mkdtempSync(join(tmpdir(), "cued-status-failure-"));
    directories.push(directory);
    const db = new CuedDatabase(join(directory, "local.db"));
    const account = { platform: "slack", accountKey: "T1" } as const;
    try {
      db.migrate();
      db.upsertCheckpoint({ ...account, syncMode: "incremental", lastSuccessAt: 100 });
      const version = db.statusContentVersion();
      const id = db.queueSyncRun({ ...account, runType: "sync", trigger: "test" });
      const claim = { ownerId: "test", attempt: 1 };
      db.claimNextQueuedRun(["sync"], "ingesting", claim);
      expect(db.deferRun(id, 0, claim)).toBe(true);
      expect(db.statusContentVersion()).toBe(version);
      db.claimNextQueuedRun(["sync"], "ingesting", claim);
      expect(db.failRun(id, "stale", undefined, null, claim)).toBe(false);
      db.recordCheckpointError("slack", "T1", "offline");
      expect(db.failRun(id, "offline", undefined, null, { ...claim, attempt: 2 })).toBe(true);
      expect(db.getLatestSyncRunError("slack", "T1")?.error_message).toBe("offline");
      expect(db.getCheckpoint("slack", "T1")).toMatchObject({
        last_error_summary: "offline",
        last_success_at: 100,
      });
      expect(db.statusContentVersion()).toBe(version);
    } finally {
      db.close();
    }
  });

  it("does not expose mutable cached values", () => {
    const { db, cache } = fixture();
    try {
      const first = cache.read("array", () => [{ count: 1 }]);
      first[0]!.count = 42;
      expect(cache.read("array", () => [{ count: 9 }])).toEqual([{ count: 1 }]);
    } finally {
      db.close();
    }
  });

  it("refreshes real overview, integration and search counts across connections and rollback", () => {
    const directory = mkdtempSync(join(tmpdir(), "cued-status-integration-"));
    directories.push(directory);
    const path = join(directory, "local.db");
    const db = new CuedDatabase(path);
    db.migrate();
    const other = openSqliteDatabase(path);
    try {
      const stats = () => db.getIntegrationProjectionStats("slack", "a");
      expect(stats().projectedMessages).toBe(0);
      expect(db.getMenuBarOverview().messages).toBe(0);
      other.exec(`INSERT INTO conversations(id,platform,account_key,source_conversation_key,type,created_at,updated_at)
        VALUES('c','slack','a','c','dm',1,1);
        INSERT INTO messages(id,platform,account_key,platform_message_id,conversation_id,sent_at,created_at,updated_at)
        VALUES('m','slack','a','m','c',1,1,1);
        INSERT INTO message_fts_index_queue(message_id,reason,status,queued_at,updated_at)
        VALUES('m','test','queued',1,1)`);
      expect(db.getMenuBarOverview()).toMatchObject({
        messages: 1,
        integrationBreakdown: [{ platform: "slack", accountKey: "a", messages: 1, contacts: 0 }],
      });
      expect(stats()).toMatchObject({ projectedMessages: 1, projectedConversations: 1 });
      expect(db.getIntegrationProjectionStats("slack", "b").projectedMessages).toBe(0);
      expect(db.getIntegrationProjectionStats("gmail", "a").projectedMessages).toBe(0);

      const sql = db.sqliteHandle();
      sql.exec(`INSERT INTO raw_events(id,platform,account_key,entity_kind,event_kind,observed_at,dedupe_key,payload_json)
        VALUES('e','slack','a','message','created',1,'e','{}')`);
      const schema = "message.created@1";
      stats().rawEventsBySchema[schema] = 42;
      expect(stats().rawEventsBySchema[schema]).toBe(1);
      sql.exec("BEGIN; DELETE FROM raw_events");
      expect(stats().rawEvents).toBe(0);
      sql.exec("ROLLBACK");
      expect(stats().rawEvents).toBe(1);

      expect(db.getMessageFtsIndexBacklog().pending).toBe(1);
      other.exec("UPDATE message_fts_index_queue SET status='failed'");
      expect(db.getMessageFtsIndexBacklog()).toMatchObject({ pending: 0, failed: 1 });
      const readonly = new CuedDatabase(path, { readonly: true });
      try {
        expect(readonly.getOverview().messages).toBe(1);
      } finally {
        readonly.close();
      }
    } finally {
      other.close();
      db.close();
    }
  });
});
