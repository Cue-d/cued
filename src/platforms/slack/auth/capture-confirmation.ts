import {
  isSlackAuthInvalidationError,
  SlackHelperClient,
  SlackHelperError,
} from "../helper/client.js";
import { type SlackCaptureReport, slackCaptureCode } from "./capture-diagnostics.js";
import type { VerifiedSlackSession } from "./verify-session.js";

type Probe = () => Promise<{ ok: boolean; team_id?: string; user_id?: string }>;

const RETRY_AFTER_FAILURE_MS = 30_000;

// Keep the browser open unless both the actual sync transport and a fresh
// browser/provider recheck accept the same credentials.
//
// The wait after a failed attempt is per workspace. A sign-in window can hold several, and
// they are tried in tab order: with one shared wait, a workspace that fails every time would
// be retried first after each wait and no other workspace would ever get its turn.
export class SlackCaptureConfirmation {
  private readonly nextProbeAt = new Map<string, number>();
  constructor(
    private readonly report: SlackCaptureReport = () => {},
    private readonly clock: () => number = Date.now,
  ) {}

  ready(teamId: string): boolean {
    return this.clock() >= (this.nextProbeAt.get(teamId) ?? 0);
  }

  async confirm(
    token: string,
    session: VerifiedSlackSession,
    recheck: () => Promise<boolean>,
    probe: Probe = () =>
      new SlackHelperClient(
        { token, cookie: session.cookie },
        {
          retryAttempts: 1,
          timeoutMs: 10_000,
        },
      ).testAuth(),
    rejectPair: () => void = () => {},
  ): Promise<boolean> {
    const team = session.teamId;
    if (!this.ready(team)) return false;
    try {
      const result = await probe();
      if (!result.ok || result.team_id !== session.teamId || result.user_id !== session.userId)
        throw new SlackHelperError("identity mismatch", { slackCode: "identity_mismatch" });
    } catch (error) {
      const helperError = error instanceof SlackHelperError ? error : null;
      this.report("helper_rejected", {
        team,
        code: slackCaptureCode(
          helperError?.slackCode ?? helperError?.errorKind,
          helperError ? "helper_error" : "helper_unavailable",
        ),
      });
      const rejected =
        isSlackAuthInvalidationError(error) || helperError?.slackCode === "identity_mismatch";
      if (rejected) {
        try {
          this.report((await recheck()) ? "node_recheck_accepted" : "node_recheck_rejected", {
            team,
          });
        } catch {
          this.report("node_recheck_error", { team });
        }
        rejectPair();
      }
      this.nextProbeAt.set(
        team,
        this.clock() + Math.max(RETRY_AFTER_FAILURE_MS, helperError?.retryAfterMs ?? 0),
      );
      return false;
    }
    this.report("helper_accepted", { team });
    try {
      if (await recheck()) {
        this.report("node_recheck_accepted", { team });
        this.report("confirmed", { team });
        return true;
      }
      this.report("node_recheck_rejected", { team });
    } catch {
      this.report("node_recheck_error", { team });
    }
    this.nextProbeAt.set(team, this.clock() + RETRY_AFTER_FAILURE_MS);
    return false;
  }
}
