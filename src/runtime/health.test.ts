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
      projectionPending: false,
      projectionFailures: false,
      searchPending: false,
      searchFailures: false,
      accounts: [],
    });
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
        ('3','slack','a','sync','running','test',3,NULL,'private')`);
    db.orm().run(sql`INSERT INTO message_fts_index_queue (message_id,reason,status,queued_at,updated_at)
      VALUES ('1','test','queued',1,1),('2','test','failed',1,1)`);
    expect(check()).toEqual({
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
          lastRun: "failed",
          finishedAt: 2,
        },
        {
          platform: "slack",
          account: "b",
          enabled: 1,
          auth: "needs_auth",
          lastRun: null,
          finishedAt: null,
        },
      ],
    });
    const plan = db.executeReadOnlySql(`EXPLAIN QUERY PLAN ${HEALTH_QUERY}`);
    expect(JSON.stringify(plan)).not.toMatch(/SCAN (?:m|s|raw_events)\b/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
