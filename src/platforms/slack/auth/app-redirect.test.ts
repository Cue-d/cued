import { describe, expect, it } from "vitest";
import {
  SLACK_APP_REDIRECT_GRACE_MS,
  SLACK_APP_REDIRECT_MAX_ATTEMPTS,
  SlackAppRedirectTracker,
  slackBrowserUrlForAppRedirect,
} from "./app-redirect.js";

describe("slackBrowserUrlForAppRedirect", () => {
  it("opens the workspace in the browser from Slack's open-the-app page", () => {
    expect(slackBrowserUrlForAppRedirect("https://example-team.slack.com/ssb/redirect")).toBe(
      "https://example-team.slack.com/",
    );
    expect(
      slackBrowserUrlForAppRedirect("https://acme.enterprise.slack.com/ssb/redirect?x=1#y"),
    ).toBe("https://acme.enterprise.slack.com/");
  });

  it("leaves every other page alone", () => {
    for (const url of [
      "https://slack.com/signin",
      "https://example-team.slack.com/",
      "https://app.slack.com/ssb/redirect",
      "https://app.slack.com/client/T0123",
      "https://example-team.slack.com/ssb/redirect-elsewhere",
      "http://example-team.slack.com/ssb/redirect",
      "https://example-team.slack.com:8443/ssb/redirect",
      "https://slack.com.example.org/ssb/redirect",
      "slack://open",
      "not a url",
    ]) {
      expect(slackBrowserUrlForAppRedirect(url)).toBeNull();
    }
  });
});

describe("SlackAppRedirectTracker", () => {
  const page = "https://example-team.slack.com/ssb/redirect";

  it("waits for the grace period before taking the tab to the workspace", () => {
    let now = 0;
    const tracker = new SlackAppRedirectTracker<object>(() => now);
    const tab = {};
    expect(tracker.next(tab, page)).toBeNull();
    now = SLACK_APP_REDIRECT_GRACE_MS - 1;
    expect(tracker.next(tab, page)).toBeNull();
    now = SLACK_APP_REDIRECT_GRACE_MS;
    expect(tracker.next(tab, page)).toBe("https://example-team.slack.com/");
  });

  it("starts over when the tab moves on, and gives up after a few attempts", () => {
    let now = 0;
    const tracker = new SlackAppRedirectTracker<object>(() => now);
    const tab = {};
    let opened = 0;
    for (let step = 0; step < 40; step += 1) {
      if (step % 5 === 4) {
        // Slack sends the browser back to the open-the-app page each time.
        expect(tracker.next(tab, "https://example-team.slack.com/")).toBeNull();
      } else if (tracker.next(tab, page)) {
        opened += 1;
      }
      now += 1_000;
    }
    expect(opened).toBe(SLACK_APP_REDIRECT_MAX_ATTEMPTS);
  });

  it("tracks each tab on its own", () => {
    let now = 0;
    const tracker = new SlackAppRedirectTracker<object>(() => now);
    const first = {};
    const second = {};
    tracker.next(first, page);
    now = SLACK_APP_REDIRECT_GRACE_MS;
    expect(tracker.next(second, page)).toBeNull();
    expect(tracker.next(first, page)).not.toBeNull();
  });
});
