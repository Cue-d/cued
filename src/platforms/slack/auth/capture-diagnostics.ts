export const SLACK_CAPTURE_DIAGNOSTICS = [
  // A tab reached a workspace, and what Cued could read from it.
  "workspace_open",
  "no_workspace_token",
  "no_session_cookie",
  // Slack's answer to the credentials, asked from outside the browser.
  "provider_rejected",
  "provider_error",
  "browser_bound",
  "session_cookie_returned",
  // The sync helper's answer, then a second check that the browser still agrees.
  "helper_accepted",
  "helper_rejected",
  "node_recheck_accepted",
  "node_recheck_rejected",
  "node_recheck_error",
  "confirmed",
  "store_failed",
] as const;
export type SlackCaptureDiagnostic = (typeof SLACK_CAPTURE_DIAGNOSTICS)[number];

export interface SlackCaptureDetail {
  /** Workspace or organisation id the step was about. */
  team?: string;
  /** Slack's error code, or a short reason of Cued's own (`http_429`, `timeout`). */
  code?: string;
}

export interface SlackCaptureEvent extends SlackCaptureDetail {
  event: SlackCaptureDiagnostic;
}

export type SlackCaptureReport = (
  event: SlackCaptureDiagnostic,
  detail?: SlackCaptureDetail,
) => void;

const TEAM_ID = /^[TE][A-Z0-9]{2,20}$/;
const CODE = /^[a-z0-9_]{1,48}$/;

function sanitize(detail: SlackCaptureDetail | undefined): SlackCaptureDetail {
  return {
    ...(detail?.team && TEAM_ID.test(detail.team) ? { team: detail.team } : {}),
    ...(detail?.code && CODE.test(detail.code) ? { code: detail.code } : {}),
  };
}

/** Turns whatever an error carried into a code that is safe to log, or `fallback`. */
export function slackCaptureCode(value: unknown, fallback: string): string {
  const code = typeof value === "string" ? value.trim().toLowerCase() : "";
  return CODE.test(code) ? code : fallback;
}

/**
 * Reports each distinct step once per workspace. A sign-in that keeps failing the same way
 * retries every 30 seconds for up to 15 minutes; one line says as much as thirty.
 */
export function createSlackCaptureReporter(write: (line: string) => void): SlackCaptureReport {
  const seen = new Set<string>();
  return (event, detail) => {
    const safe = sanitize(detail);
    const key = `${safe.team ?? ""}|${event}|${safe.code ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    write(JSON.stringify({ provider: "slack", captureDiagnostic: event, ...safe }));
  };
}

// Never forward arbitrary browser stderr or payload fields into daemon logs: only a known
// step, a workspace id and a short error code, each checked against its own pattern.
export function parseSlackCaptureDiagnostic(line: string): SlackCaptureEvent | null {
  if (line.length > 256) return null;
  try {
    const data: unknown = JSON.parse(line);
    if (
      !data ||
      typeof data !== "object" ||
      !("provider" in data) ||
      data.provider !== "slack" ||
      !("captureDiagnostic" in data)
    )
      return null;
    const event = SLACK_CAPTURE_DIAGNOSTICS.find((known) => known === data.captureDiagnostic);
    if (!event) return null;
    const team = "team" in data && typeof data.team === "string" ? data.team : undefined;
    const code = "code" in data && typeof data.code === "string" ? data.code : undefined;
    return { event, ...sanitize({ team, code }) };
  } catch {
    return null;
  }
}
