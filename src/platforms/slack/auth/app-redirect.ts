/**
 * After sign-in, Slack sends the browser to `https://<workspace>.slack.com/ssb/redirect`, a page
 * offering to open the desktop app. The browser is already signed in by then. Clicking "Open in
 * Slack app" hands the workspace to the desktop app and leaves the tab on this page, so Cued
 * would never see the workspace. Returns the address that opens the workspace in the browser
 * instead, or null for any other page.
 */
export function slackBrowserUrlForAppRedirect(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    !host.endsWith(".slack.com") ||
    host === "app.slack.com" ||
    !/^\/ssb\/redirect\/?$/.test(parsed.pathname)
  ) {
    return null;
  }
  return `https://${host}/`;
}

/** How long Cued waits on Slack's open-the-app page before opening the workspace itself. */
export const SLACK_APP_REDIRECT_GRACE_MS = 3_000;
/** Attempts per tab, so a workspace that keeps sending the browser back cannot loop forever. */
export const SLACK_APP_REDIRECT_MAX_ATTEMPTS = 3;

/**
 * Decides, once per poll, whether a tab has sat on Slack's open-the-app page long enough for
 * Cued to open the workspace in the browser itself. The grace period leaves the page's own
 * "open in browser" link a chance first.
 */
export class SlackAppRedirectTracker<Tab extends object> {
  private readonly seen = new WeakMap<Tab, { url: string; since: number; attempts: number }>();
  constructor(private readonly clock: () => number = Date.now) {}

  next(tab: Tab, url: string): string | null {
    const target = slackBrowserUrlForAppRedirect(url);
    const state = this.seen.get(tab);
    if (!target) {
      if (state) state.url = "";
      return null;
    }
    const now = this.clock();
    if (!state || state.url !== url) {
      this.seen.set(tab, { url, since: now, attempts: state?.attempts ?? 0 });
      return null;
    }
    if (now - state.since < SLACK_APP_REDIRECT_GRACE_MS) return null;
    if (state.attempts >= SLACK_APP_REDIRECT_MAX_ATTEMPTS) return null;
    state.attempts += 1;
    state.since = now;
    return target;
  }
}
