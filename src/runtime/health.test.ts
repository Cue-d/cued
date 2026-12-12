import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { CuedDatabase } from "../db/database.js";
import { decodeHealth, HEALTH_QUERY } from "./health.js";

it("reads coverage without counting message history or exposing payloads", () => {
  const dir = mkdtempSync(join(tmpdir(), "cued-health-"));
  const db = new CuedDatabase(join(dir, "local.db"));
  try {
    db.migrate();
    const check = () => decodeHealth(db.executeReadOnlySql(HEALTH_QUERY));
    expect(check()).toEqual({
      omittedAccounts: false,
      projectionPending: false,
      projectionFailures: false,
      searchPending: false,
      searchFailures: false,
      accounts: [],
    });
    db.orm().run(sql`INSERT INTO message_fts_conversation_queue(conversation_id, reason, queued_at, updated_at)
      VALUES ('thread', 'rename', 0, 0)`);
    expect(check().searchPending).toBe(true);
    db.orm().run(sql`DELETE FROM message_fts_conversation_queue`);
    for (const accountKey of ["a", "b", "c", "pending-slack-expired"]) {
      db.upsertIntegrationState({
        platform: "slack",
        accountKey,
        authState: accountKey === "b" ? "needs_auth" : "authenticated",
        enabled: accountKey !== "c",
        connectionKind: "browser-session",
      });
    }
    db.orm().run(sql`INSERT INTO sync_runs(id,platform,account_key,run_type,status,trigger,queued_at,finished_at,details_json)
      VALUES ('1','slack','a','sync','completed','test',0,1,'private'),
        ('2','slack','a','sync_resume','failed','test',1,2,'private'),
        ('3','slack','a','sync','ingesting','test',3,NULL,'private'),
        ('4','slack','a','sync','queued','test',4,NULL,'private'),
        ('5','slack','b','sync','queued','test',4,NULL,'private')`);
    db.orm().run(sql`INSERT INTO message_fts_index_queue (message_id,reason,status,queued_at,updated_at)
      VALUES ('1','test','queued',1,1),('2','test','failed',1,1)`);
    expect(check()).toEqual({
      omittedAccounts: false,
      projectionPending: false,
      projectionFailures: false,
      searchPending: true,
      searchFailures: true,
      accounts: [
        {
          platform: "slack",
          account: "a",
          enabled: 1,
          auth: "authenticated",
          activity: "running",
          lastRun: "failed",
          finishedAt: 2,
        },
        {
          platform: "slack",
          account: "b",
          enabled: 1,
          auth: "needs_auth",
          activity: "queued",
          lastRun: null,
          finishedAt: null,
        },
      ],
    });
    db.orm().run(sql`UPDATE sync_runs SET status='projecting' WHERE id='3'`);
    expect(check().accounts[0]?.activity).toBe("running");
    db.orm().run(sql`INSERT INTO conversations(id,platform,account_key,source_conversation_key,type,created_at,updated_at)
      VALUES ('thread','slack','c','thread','dm',1,1)`);
    db.orm().run(sql`INSERT INTO messages(id,platform,account_key,platform_message_id,conversation_id,sent_at,created_at,updated_at)
      VALUES ('msg','slack','c','msg','thread',1,1,1)`);
    expect(check().accounts.at(-1)).toMatchObject({ account: "c", enabled: 0, activity: null });
    db.orm().run(
      sql`UPDATE integration_states SET metadata_json='{"userRemoved":true}' WHERE account_key='c'`,
    );
    db.orm().run(sql`UPDATE integration_states SET metadata_json='invalid' WHERE account_key='b'`);
    expect(check().omittedAccounts).toBe(true);
    expect(check().accounts.map((a) => a.account)).toEqual(["a"]);
    const plan = db.executeReadOnlySql(`EXPLAIN QUERY PLAN ${HEALTH_QUERY}`);
    expect(JSON.stringify(plan)).not.toMatch(/SCAN (?:m|s|a|raw_events)\b/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
