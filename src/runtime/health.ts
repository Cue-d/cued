import { isHiddenGeneratedPendingIntegrationRow } from "../platforms/core/state/pending.js";
import type { Platform } from "../platforms/core/types.js";

// One read transaction on the daemon's database worker. Avoid counting message history,
// opening provider sessions or running helper diagnostics for routine agent queries.
export const HEALTH_QUERY = `
  WITH sources AS (
    SELECT platform, account_key, enabled, auth_state,
      CASE WHEN metadata_json IS NULL THEN 0
           WHEN json_valid(metadata_json) THEN coalesce(json_extract(metadata_json,'$.userRemoved'),0)
           ELSE 1 END AS hidden
    FROM integration_states
  ), accounts AS (
    SELECT i.platform, i.account_key, i.enabled, i.auth_state, r.status, r.finished_at,
      (SELECT f.failed_at FROM raw_event_projection_failures f
       WHERE f.platform = i.platform AND f.account_key = i.account_key
       ORDER BY f.failed_at DESC LIMIT 1) AS last_failure_at,
      (SELECT CASE WHEN a.status = 'queued' THEN 'queued' ELSE 'running' END FROM sync_runs a
       WHERE a.platform = i.platform AND a.account_key = i.account_key
         AND a.status IN ('ingesting','projecting','queued') AND a.run_type IN ('sync','sync_resume')
       ORDER BY (a.status = 'queued') LIMIT 1) AS activity
    FROM sources i
    LEFT JOIN sync_runs r ON r.id = (
      SELECT s.id FROM sync_runs s
      WHERE s.platform = i.platform AND s.account_key = i.account_key
        AND s.finished_at IS NOT NULL AND s.run_type IN ('sync','sync_resume')
        AND s.status IN ('completed','failed')
      ORDER BY s.finished_at DESC LIMIT 1
    )
    WHERE i.hidden = 0 AND (i.enabled = 1
       OR EXISTS (SELECT 1 FROM messages m
                  WHERE m.platform = i.platform AND m.account_key = i.account_key))
    ORDER BY i.platform, i.account_key
  )
  SELECT
    EXISTS(SELECT 1 FROM sources WHERE hidden <> 0) AS omittedAccounts,
    coalesce((SELECT max(rowid) FROM raw_events),0) >
      coalesce((SELECT projection_watermark FROM projection_state WHERE singleton_key='global'),0) AS projectionPending,
    EXISTS(SELECT 1 FROM raw_event_projection_failures) AS projectionFailures,
    (EXISTS(SELECT 1 FROM message_fts_conversation_queue)
      OR EXISTS(SELECT 1 FROM message_fts_index_queue WHERE status IN ('queued','indexing'))) AS searchPending,
    EXISTS(SELECT 1 FROM message_fts_index_queue WHERE status='failed') AS searchFailures,
    (SELECT json_group_array(json_object('platform',platform,'account',account_key,
      'enabled',enabled,'auth',auth_state,'activity',activity,'lastRun',status,'finishedAt',finished_at,
      'lastProjectionFailureAt',last_failure_at))
      FROM accounts) AS accounts
`;

export function decodeHealth(result: unknown) {
  const row = Array.isArray(result) && result.length === 1 ? result[0] : null;
  if (!row || typeof row.accounts !== "string") {
    throw new Error("Invalid health response from daemon");
  }
  const accounts: {
    platform: Platform;
    account: string;
    auth: string;
    enabled: number;
    activity: "running" | "queued" | null;
    lastRun: string | null;
    finishedAt: number | null;
    lastProjectionFailureAt: number | null;
  }[] = JSON.parse(row.accounts);
  return {
    omittedAccounts: Boolean(row.omittedAccounts),
    projectionPending: Boolean(row.projectionPending),
    projectionFailures: Boolean(row.projectionFailures),
    searchPending: Boolean(row.searchPending),
    searchFailures: Boolean(row.searchFailures),
    accounts: accounts.filter(
      (a) =>
        !isHiddenGeneratedPendingIntegrationRow({
          platform: a.platform,
          account_key: a.account,
          auth_state: a.auth,
        }),
    ),
  };
}
