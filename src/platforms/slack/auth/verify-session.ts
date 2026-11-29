import { createHash } from "node:crypto";
import { isSlackAuthInvalidationCode } from "../helper/client.js";
import { type SlackCaptureReport, slackCaptureCode } from "./capture-diagnostics.js";

function credentialPairKey(token: string, cookie: string, teamId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([token, cookie, teamId]))
    .digest("hex");
}

export class SlackSessionVerificationError extends Error {}

interface TeamBackoff {
  retryAt: number;
  failures: number;
}

/**
 * What a sign-in has learned so far about each credential pair and workspace. Backoff is kept
 * per workspace: several can be open in one sign-in window, and one that Slack keeps refusing
 * must not hold up another that is fine.
 */
export class SlackVerificationState {
  private readonly rejected = new Set<string>();
  private readonly backoff = new Map<string, TeamBackoff>();
  private readonly browserBound = new Set<string>();
  constructor(
    private readonly clock: () => number = Date.now,
    private readonly report: SlackCaptureReport = () => {},
  ) {}

  observeResponse(response: Response, teamId: string): void {
    if (response.headers.getSetCookie().some((cookie) => /^d=/i.test(cookie)))
      this.report("session_cookie_returned", { team: teamId });
  }

  ready(teamId: string): boolean {
    if (this.browserBound.has(teamId)) return false;
    return this.clock() >= (this.backoff.get(teamId)?.retryAt ?? 0);
  }
  /**
   * Slack answers 403 when a workspace keeps its sign-in bound to the browser that made it
   * (Chrome's device-bound sessions): the session cookie alone is refused outside that browser.
   * That does not change during a sign-in, and repeated refused requests can make Slack sign
   * the browser out, so the workspace is never checked again in this sign-in.
   */
  markBrowserBound(teamId: string): void {
    if (this.browserBound.has(teamId)) return;
    this.browserBound.add(teamId);
    this.report("browser_bound", { team: teamId });
  }
  browserBoundTeams(): string[] {
    return [...this.browserBound];
  }
  wasRejected(key: string): boolean {
    return this.rejected.has(key);
  }
  rejectPair(token: string, cookie: string, teamId: string): void {
    this.reject(credentialPairKey(token, cookie, teamId));
  }
  reject(key: string, teamId?: string, code?: string): void {
    this.rejected.add(key);
    if (this.rejected.size > 256) this.rejected.delete(this.rejected.values().next().value!);
    if (teamId) this.report("provider_rejected", { team: teamId, code });
  }
  defer(teamId: string, code: string, retryAfter?: string | null): void {
    const failures = Math.min((this.backoff.get(teamId)?.failures ?? 0) + 1, 6);
    const requested = retryAfter == null ? NaN : Number(retryAfter) * 1000;
    const delay = Number.isFinite(requested)
      ? Math.max(1000, requested)
      : Math.min(30_000, 1000 * 2 ** failures);
    this.backoff.set(teamId, { retryAt: this.clock() + delay, failures });
    this.report("provider_error", { team: teamId, code });
  }
  accepted(teamId: string): void {
    this.backoff.delete(teamId);
  }
}

interface SlackCookie {
  name: string;
  domain: string;
  value: string;
}

export interface VerifiedSlackSession {
  cookie: string;
  teamId: string;
  teamName: string;
  userId: string;
}

// Probe only bounded, unique Slack cookies. Never persist an unverified pair.
export async function verifySlackSession(
  token: string,
  expectedTeamId: string,
  cookies: SlackCookie[],
  fetchImpl: typeof fetch = fetch,
  state = new SlackVerificationState(),
): Promise<VerifiedSlackSession | null> {
  if (!state.ready(expectedTeamId)) return null;
  const candidates = [
    ...new Set(
      cookies
        .filter((cookie) => {
          const domain = cookie.domain.replace(/^\./, "");
          return (
            cookie.name === "d" &&
            cookie.value &&
            (domain === "slack.com" || domain.endsWith(".slack.com"))
          );
        })
        .map((cookie) => cookie.value),
    ),
  ].slice(0, 5);
  for (const cookie of candidates) {
    const key = credentialPairKey(token, cookie, expectedTeamId);
    if (state.wasRejected(key)) continue;
    let response: Response;
    try {
      response = await fetchImpl("https://slack.com/api/auth.test", {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: `d=${cookie}` },
        body: new URLSearchParams({ token, team_id: expectedTeamId }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      state.defer(expectedTeamId, "network");
      throw new SlackSessionVerificationError(
        "Slack credential verification request failed; retry connecting",
      );
    }
    state.observeResponse(response, expectedTeamId);
    if (response.status === 403) {
      state.markBrowserBound(expectedTeamId);
      return null;
    }
    if (!response.ok) {
      state.defer(expectedTeamId, `http_${response.status}`, response.headers.get("retry-after"));
      throw new SlackSessionVerificationError(
        `Slack credential verification failed (HTTP ${response.status}); retry connecting`,
      );
    }
    let result: Record<string, unknown>;
    try {
      const body: unknown = await response.json();
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw new SlackSessionVerificationError();
      result = body as Record<string, unknown>;
    } catch {
      state.defer(expectedTeamId, "invalid_response");
      throw new SlackSessionVerificationError(
        "Slack credential verification returned an invalid response",
      );
    }
    if (result.ok !== true) {
      const code = slackCaptureCode(result.error, "unknown_error");
      if (isSlackAuthInvalidationCode(String(result.error))) {
        state.reject(key, expectedTeamId, code);
        continue;
      }
      state.defer(expectedTeamId, code, response.headers.get("retry-after"));
      throw new SlackSessionVerificationError(
        "Slack credential verification was not successful; retry connecting",
      );
    }
    if (
      result.team_id !== expectedTeamId ||
      typeof result.user_id !== "string" ||
      !result.user_id
    ) {
      // Expected when several workspaces share the window: a token answers for its own
      // workspace whatever `team_id` asks for, so this pair is simply not the one wanted.
      state.reject(key);
      continue;
    }
    state.accepted(expectedTeamId);
    return {
      cookie,
      teamId: expectedTeamId,
      teamName: typeof result.team === "string" ? result.team : expectedTeamId,
      userId: result.user_id,
    };
  }
  return null;
}
