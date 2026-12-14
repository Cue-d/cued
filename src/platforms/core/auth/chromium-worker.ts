import { execFile, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { promisify } from "node:util";
import {
  type BrowserContext,
  type Cookie,
  chromium,
  type Page,
  type Request,
} from "playwright-core";
import { cuedAuthKeychainService } from "../../../core/identity.js";
import { captureLinkedInSessionData } from "../../linkedin/auth/realtime-capture.js";
import { buildLinkedInRealtimeAuthResult } from "../../linkedin/auth/session-store.js";
import { SlackAppRedirectTracker } from "../../slack/auth/app-redirect.js";
import { SlackCaptureConfirmation } from "../../slack/auth/capture-confirmation.js";
import {
  createSlackCaptureReporter,
  type SlackCaptureReport,
} from "../../slack/auth/capture-diagnostics.js";
import {
  isSlackApiTokenRequest,
  SlackRequestTokenCapture,
} from "../../slack/auth/request-capture.js";
import { SlackVerificationState, verifySlackSession } from "../../slack/auth/verify-session.js";
import {
  SLACK_PENDING_ACCOUNT_KEY_PREFIX,
  selectSlackWorkspaceCredentials,
} from "../../slack/auth/workspace-selection.js";
import {
  BrowserUnavailableError,
  describeBrowserSetupFailure,
  launchFirstAvailableBrowser,
} from "./browser-launch.js";
import { type AuthBrowser, authBrowserProfileDir, listAuthBrowsers } from "./browser-resolver.js";
import {
  browserSetupFromDownload,
  createBrowserSetupReporter,
  formatBrowserSetupLine,
} from "./browser-setup.js";
import {
  type ChromiumAuthFailureCode,
  classifyChromiumAuthWaitFailure,
  openSignInPage,
} from "./chromium-failure.js";
import { installManagedChromium } from "./managed-browser.js";

const execFileAsync = promisify(execFile);

declare const localStorage: {
  getItem(key: string): string | null;
};

declare const navigator: {
  userAgent: string;
};

type Platform = "slack" | "linkedin" | "discord";
type AuthState = "authenticated" | "failed" | "cancelled";

type WorkerArgs = {
  platform: Platform;
  accountKey: string;
  sessionId: string;
  profileDir: string;
  launchTarget: string;
};

type WorkerResult = {
  sessionId: string;
  platform: Platform;
  accountKey: string;
  state: AuthState;
  keychainService: string | null;
  keychainAccount: string | null;
  resultSummary: Record<string, unknown> | null;
  errorSummary: string | null;
};

type ExtractedAuth = {
  keychainService: string;
  keychainAccount: string;
  secret: Record<string, unknown>;
  resultSummary: Record<string, unknown>;
};

function runtimeKind(): string {
  return "chromium";
}

function summarizeChromiumPageState(platform: Platform, url: string): string {
  if (!url || url === "about:blank") {
    return "blank";
  }
  if (platform === "linkedin") {
    if (isLinkedInAuthPage(url)) return "auth_page";
    if (isLinkedInMessagingUrl(url)) return "messaging_page";
    if (/linkedin\.com/i.test(url)) return "linkedin_page";
  }
  if (platform === "slack" && /slack\.com/i.test(url)) return "provider_page";
  if (platform === "discord" && /discord\.com/i.test(url)) return "provider_page";
  return "other";
}

function summarizeOpenPages(platform: Platform, pages: Page[]): Record<string, unknown> {
  const states = pages.map((page) => summarizeChromiumPageState(platform, page.url()));
  return {
    pageCount: pages.length,
    pageStates: [...new Set(states)].sort(),
  };
}

function buildChromiumFailureResult(input: {
  args: WorkerArgs;
  state?: Extract<AuthState, "failed" | "cancelled">;
  errorCode: ChromiumAuthFailureCode;
  stage: string;
  pageSummary?: Record<string, unknown>;
  errorSummary?: string;
}): WorkerResult {
  const errorSummaryByCode: Record<ChromiumAuthFailureCode, string> = {
    auth_window_closed: `${input.args.platform} login window closed before authentication completed`,
    auth_navigation_failed: `Could not load the ${input.args.platform} sign-in page. Check your connection and try again.`,
    auth_timeout: `${input.args.platform} authentication timed out`,
    auth_extraction_failed: `${input.args.platform} authentication data could not be extracted`,
    browser_runtime_failed: `${input.args.platform} browser auth runtime failed`,
    browser_unavailable: `No browser could be opened for the ${input.args.platform} sign-in window`,
    slack_browser_bound:
      "Slack keeps this workspace's sign-in tied to the browser, so Cued can't use it",
  };
  return {
    sessionId: input.args.sessionId,
    platform: input.args.platform,
    accountKey: input.args.accountKey,
    state: input.state ?? "failed",
    keychainService: null,
    keychainAccount: null,
    resultSummary: {
      provider: input.args.platform,
      runtime: runtimeKind(),
      errorCode: input.errorCode,
      stage: input.stage,
      ...input.pageSummary,
    },
    errorSummary: input.errorSummary ?? errorSummaryByCode[input.errorCode],
  };
}

const REQUIRED_ARGS = new Set([
  "--platform",
  "--account-key",
  "--session-id",
  "--profile-dir",
  "--launch-target",
]);

function parseArgs(argv: string[]): WorkerArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!REQUIRED_ARGS.has(key) || !value) {
      throw new Error(`Invalid argument sequence at ${key ?? "end"}`);
    }
    values.set(key, value);
  }

  const platform = values.get("--platform");
  if (platform !== "slack" && platform !== "linkedin" && platform !== "discord") {
    throw new Error(`Unsupported chromium auth platform: ${platform ?? "missing"}`);
  }

  return {
    platform,
    accountKey: values.get("--account-key")!,
    sessionId: values.get("--session-id")!,
    profileDir: values.get("--profile-dir")!,
    launchTarget: values.get("--launch-target")!,
  };
}

function getTimeoutMs(): number {
  const configured = Number(process.env.CUED_CHROMIUM_AUTH_TIMEOUT_MS ?? 15 * 60_000);
  return Number.isFinite(configured) && configured > 0 ? configured : 15 * 60_000;
}

/**
 * Brings the sign-in window forward by process id. The person's own copy of the same browser
 * shares its bundle id, so activating by bundle id could raise their window instead.
 */
async function bringAuthBrowserToFront(profileDir: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,args="]);
    const line = stdout
      .split("\n")
      .find(
        (entry) => entry.includes(`--user-data-dir=${profileDir}`) && !entry.includes("--type="),
      );
    const pid = Number(line?.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 0) return;
    await execFileAsync("/usr/bin/osascript", [
      "-l",
      "JavaScript",
      "-e",
      `ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activateWithOptions($.NSApplicationActivateAllWindows)`,
    ]);
  } catch {
    // Best-effort only: auth can still proceed if macOS refuses activation.
  }
}

const reportBrowserSetup = createBrowserSetupReporter((progress) => {
  process.stderr.write(`${formatBrowserSetupLine(progress)}\n`);
});

/**
 * Slack sign-in uses Cued's own Chromium first. Google Chrome (and other branded browsers)
 * support device-bound sessions, and Slack binds some workspaces' sessions to the browser that
 * made them: the session then only works inside that browser, so Cued cannot sync with it.
 * Cued's Chromium does not create device-bound sessions, as was the case when it was bundled.
 */
function prefersManagedBrowser(platform: Platform): boolean {
  return platform === "slack";
}

async function launchAuthContext(
  baseProfileDir: string,
  platform: Platform,
): Promise<{ context: BrowserContext; browser: AuthBrowser; profileDir: string }> {
  const configured = Boolean(process.env.CUED_CHROMIUM_EXECUTABLE_PATH?.trim());
  reportBrowserSetup({ stage: "finding", receivedBytes: null, totalBytes: null, error: null });
  const { result, browser } = await launchFirstAvailableBrowser({
    candidates: listAuthBrowsers(),
    preferManaged: !configured && prefersManagedBrowser(platform),
    installManaged: configured
      ? null
      : () =>
          installManagedChromium({
            onProgress: (progress) => reportBrowserSetup(browserSetupFromDownload(progress)),
          }),
    launch: async (candidate) => {
      reportBrowserSetup({
        stage: "launching",
        receivedBytes: null,
        totalBytes: null,
        error: null,
      });
      const profileDir = authBrowserProfileDir(baseProfileDir, candidate);
      mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      const context = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        executablePath: candidate.executablePath,
        args: ["--disable-blink-features=AutomationControlled"],
        viewport: { width: 1280, height: 900 },
      });
      return { context, profileDir };
    },
  });
  reportBrowserSetup({ stage: "ready", receivedBytes: null, totalBytes: null, error: null });
  return { ...result, browser };
}

function summarizeBrowser(browser: AuthBrowser | null): Record<string, unknown> {
  return browser
    ? { browser: { name: browser.name, version: browser.version, source: browser.source } }
    : {};
}

function storeInKeychain(service: string, account: string, secret: Record<string, unknown>): void {
  execFileSync(
    "security",
    ["add-generic-password", "-U", "-s", service, "-a", account, "-w", JSON.stringify(secret)],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
}

function domainMatches(cookie: Cookie, suffix: string): boolean {
  const domain = cookie.domain.replace(/^\./, "");
  return domain === suffix || domain.endsWith(`.${suffix}`);
}

function firstOpenPage(context: BrowserContext): Page | null {
  for (const page of context.pages().reverse()) {
    if (!page.isClosed()) {
      return page;
    }
  }
  return null;
}

function slackTeamIdFromUrl(url: string): string | undefined {
  return /^https:\/\/app\.slack\.com\/client\/([TE][A-Z0-9]+)/.exec(url)?.[1];
}

function isSlackWorkspaceUrl(url: string): boolean {
  return (
    url.startsWith("https://app.slack.com") ||
    /^https:\/\/[a-z0-9-]+\.slack\.com\/(client|messages|archives)/i.test(url)
  );
}

const slackAppRedirects = new SlackAppRedirectTracker<Page>();

async function continueSlackInBrowser(page: Page): Promise<void> {
  if (!page.url().includes("slack.com")) {
    return;
  }

  // Signed in, but parked on Slack's open-the-app page (for instance after "Open in Slack app"
  // was clicked): open the workspace in this browser so Cued can save it.
  const workspaceUrl = slackAppRedirects.next(page, page.url());
  if (workspaceUrl) {
    await page
      .goto(workspaceUrl, { waitUntil: "domcontentloaded", timeout: 15_000 })
      .catch(() => {});
    return;
  }

  const browserControlLabel = /(?:continue|open|use)(?:\s+slack)?\s+in\s+(?:your\s+)?browser/i;
  const continueControl = page
    .getByRole("link", { name: browserControlLabel })
    .or(page.locator("a").filter({ hasText: browserControlLabel }))
    .or(page.getByRole("button", { name: browserControlLabel }))
    .or(page.getByText(browserControlLabel))
    .first();
  if ((await continueControl.count().catch(() => 0)) === 0) {
    return;
  }

  await continueControl.click({ timeout: 1_000 }).catch(() => {});
}

function isLinkedInAuthPage(url: string): boolean {
  return url.includes("/login") || url.includes("/authwall") || url.includes("/checkpoint");
}

function isLinkedInMessagingUrl(url: string): boolean {
  return /linkedin\.com\/messaging/i.test(url);
}

function isDiscordAppUrl(url: string): boolean {
  return /^https:\/\/(ptb\.|canary\.)?discord\.com\/(app|channels)\b/i.test(url);
}

async function fetchDiscordCurrentUser(token: string): Promise<{
  id: string;
  username: string;
  global_name?: string | null;
}> {
  const response = await fetch("https://discord.com/api/v10/users/@me", {
    headers: {
      Authorization: token,
      Accept: "application/json",
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Cued/1.0",
    },
  });
  if (!response.ok) {
    throw new Error(`Discord auth verification failed (${response.status})`);
  }
  return (await response.json()) as {
    id: string;
    username: string;
    global_name?: string | null;
  };
}

async function extractSlackAuth(
  context: BrowserContext,
  page: Page,
  accountKey: string,
  requestTokens: SlackRequestTokenCapture,
  verificationState: SlackVerificationState,
  confirmation: SlackCaptureConfirmation,
  report: SlackCaptureReport,
): Promise<ExtractedAuth | null> {
  if (!isSlackWorkspaceUrl(page.url())) {
    return null;
  }

  const localConfigRaw = await page
    .evaluate(() => localStorage.getItem("localConfig_v2"))
    .catch(() => null);
  const team = selectSlackWorkspaceCredentials(localConfigRaw ?? "{}", accountKey, page.url());
  const explicitAccount =
    accountKey !== "default" && !accountKey.startsWith(SLACK_PENDING_ACCOUNT_KEY_PREFIX);
  const expectedTeamId = explicitAccount ? accountKey : team?.teamId;
  if (!expectedTeamId) {
    report("no_workspace_token", { team: slackTeamIdFromUrl(page.url()) });
    return null;
  }
  report("workspace_open", { team: expectedTeamId });
  // Each workspace waits out its own failures, so one that keeps failing cannot hold up
  // another open in the same window.
  if (!confirmation.ready(expectedTeamId)) return null;
  const cookies = await context.cookies(["https://slack.com", "https://app.slack.com", page.url()]);
  if (!cookies.some((cookie) => cookie.name === "d" && cookie.value)) {
    report("no_session_cookie", { team: expectedTeamId });
    return null;
  }
  const tokens = [...new Set([...requestTokens.candidates(), ...(team ? [team.token] : [])])].slice(
    0,
    5,
  );
  for (const token of tokens) {
    const verified = await verifySlackSession(
      token,
      expectedTeamId,
      cookies,
      fetch,
      verificationState,
    );
    if (!verified) continue;
    if (
      !(await confirmation.confirm(
        token,
        verified,
        async () => {
          const currentCookies = await context.cookies([
            "https://slack.com",
            "https://app.slack.com",
            page.url(),
          ]);
          if (
            !currentCookies.some(
              (cookie) => cookie.name === "d" && cookie.value === verified.cookie,
            )
          )
            return false;
          const rechecked = await verifySlackSession(
            token,
            expectedTeamId,
            currentCookies.filter((cookie) => cookie.value === verified.cookie),
            fetch,
            verificationState,
          );
          return rechecked?.cookie === verified.cookie && rechecked.userId === verified.userId;
        },
        undefined,
        () => verificationState.rejectPair(token, verified.cookie, expectedTeamId),
      ))
    )
      return null;
    const { teamId, teamName, userId } = verified;

    return {
      keychainService: cuedAuthKeychainService("slack"),
      keychainAccount: teamId,
      secret: {
        token,
        cookie: verified.cookie,
        teamId,
        teamName,
        userId,
        savedAt: Date.now(),
      },
      resultSummary: {
        provider: "slack",
        teamId,
        teamName,
        userId,
        cookieNames: cookies.map((cookie) => cookie.name).sort(),
      },
    };
  }
  return null;
}

async function extractLinkedInAuth(
  context: BrowserContext,
  page: Page,
  accountKey: string,
): Promise<ExtractedAuth | null> {
  if (isLinkedInAuthPage(page.url())) {
    return null;
  }

  const cookies = await context.cookies(["https://www.linkedin.com", "https://linkedin.com"]);
  const liAt = cookies.find(
    (cookie) => cookie.name === "li_at" && domainMatches(cookie, "linkedin.com"),
  );
  const jsession = cookies.find(
    (cookie) => cookie.name === "JSESSIONID" && domainMatches(cookie, "linkedin.com"),
  );
  if (!liAt?.value || !jsession?.value) {
    return null;
  }

  const userAgent = await page.evaluate(() => navigator.userAgent);
  const captured = await captureLinkedInSessionData(page);

  return {
    keychainService: cuedAuthKeychainService("linkedin"),
    keychainAccount: accountKey,
    secret: {
      cookies: cookies
        .filter((cookie) => domainMatches(cookie, "linkedin.com"))
        .map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          expires: cookie.expires,
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          sameSite: cookie.sameSite,
        })),
      userAgent,
      pageInstance: captured.pageInstance,
      xLiTrack: captured.xLiTrack,
      serviceVersion: captured.serviceVersion,
      realtimeQueryMap: captured.realtimeQueryMap,
      realtimeRecipeMap: captured.realtimeRecipeMap,
      savedAt: Date.now(),
    },
    resultSummary: {
      provider: "linkedin",
      runtime: runtimeKind(),
      cookieCount: cookies.length,
      userAgentCaptured: userAgent.length > 0,
      ...buildLinkedInRealtimeAuthResult(captured),
    },
  };
}

async function extractDiscordAuth(
  context: BrowserContext,
  page: Page,
  accountKey: string,
): Promise<ExtractedAuth | null> {
  if (!isDiscordAppUrl(page.url())) {
    return null;
  }

  const storageState = await context.storageState();
  const discordOrigin = storageState.origins.find((origin) =>
    /^https:\/\/(ptb\.|canary\.)?discord\.com$/i.test(origin.origin),
  );
  const tokenRaw =
    discordOrigin?.localStorage.find((entry) => entry.name === "token")?.value ?? null;
  if (typeof tokenRaw !== "string" || tokenRaw.length === 0) {
    throw new Error("Discord token missing from localStorage");
  }

  const token = tokenRaw.replace(/^"|"$/g, "").trim();
  if (!token || token === "null") {
    throw new Error("Discord token was empty after normalization");
  }

  const me = await fetchDiscordCurrentUser(token);

  return {
    keychainService: cuedAuthKeychainService("discord"),
    keychainAccount: accountKey,
    secret: {
      token,
      userId: me.id,
      username: me.username,
      globalName: me.global_name ?? null,
      savedAt: Date.now(),
    },
    resultSummary: {
      provider: "discord",
      userId: me.id,
      username: me.username,
      globalName: me.global_name ?? null,
      displayName: me.global_name ?? me.username,
      currentUrl: page.url(),
    },
  };
}

async function maybeExtractAuth(
  args: WorkerArgs,
  context: BrowserContext,
  page: Page,
  requestTokens: SlackRequestTokenCapture,
  verificationState: SlackVerificationState,
  confirmation: SlackCaptureConfirmation,
  report: SlackCaptureReport,
): Promise<ExtractedAuth | null> {
  switch (args.platform) {
    case "slack":
      return extractSlackAuth(
        context,
        page,
        args.accountKey,
        requestTokens,
        verificationState,
        confirmation,
        report,
      );
    case "discord":
      return extractDiscordAuth(context, page, args.accountKey);
    case "linkedin":
      return extractLinkedInAuth(context, page, args.accountKey);
  }
}

function listOpenPages(context: BrowserContext): Page[] {
  return context.pages().filter((page) => !page.isClosed());
}

// Not `page.waitForTimeout`: that throws once the person closes the page, and the sign-in
// would end as a crashed browser instead of a closed window.
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SLACK_BROWSER_BOUND_NOTICE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Cued can't connect this workspace</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 -apple-system, system-ui, sans-serif; max-width: 34rem; margin: 15vh auto; padding: 0 24px; }
  h1 { font-size: 22px; line-height: 1.3; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
</style></head>
<body>
  <h1>Cued can't connect this Slack workspace</h1>
  <p>Slack keeps this workspace's sign-in tied to this browser, so Cued can't use it to sync your messages. Signing in again won't change that.</p>
  <p>If another workspace is open in this window, go back to its tab and Cued will save it. Otherwise you can close this window.</p>
</body></html>`;

/** Opens a tab explaining why a workspace can't be connected. Best effort. */
async function showSlackBrowserBoundNotice(context: BrowserContext): Promise<void> {
  const notice = await context.newPage().catch(() => null);
  await notice?.setContent(SLACK_BROWSER_BOUND_NOTICE).catch(() => {});
  await notice?.bringToFront().catch(() => {});
}

function getFakeResult(args: WorkerArgs): WorkerResult | null {
  const raw = process.env.CUED_FAKE_CHROMIUM_AUTH_RESULT;
  if (!raw) {
    return null;
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return {
    sessionId: args.sessionId,
    platform: args.platform,
    accountKey: args.accountKey,
    state:
      parsed.state === "authenticated"
        ? "authenticated"
        : parsed.state === "cancelled"
          ? "cancelled"
          : "failed",
    keychainService: typeof parsed.keychainService === "string" ? parsed.keychainService : null,
    keychainAccount:
      typeof parsed.keychainAccount === "string" ? parsed.keychainAccount : args.accountKey,
    resultSummary:
      typeof parsed.resultSummary === "object" && parsed.resultSummary
        ? (parsed.resultSummary as Record<string, unknown>)
        : { provider: args.platform, fake: true },
    errorSummary: typeof parsed.errorSummary === "string" ? parsed.errorSummary : null,
  };
}

async function run(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const fake = getFakeResult(args);
  if (fake) {
    process.stdout.write(JSON.stringify(fake));
    return;
  }

  let context: BrowserContext | null = null;
  let browser: AuthBrowser | null = null;
  const requestTokens = new SlackRequestTokenCapture();
  const reportCaptureDiagnostic = createSlackCaptureReporter((line) => {
    process.stderr.write(`${line}\n`);
  });
  const verificationState = new SlackVerificationState(Date.now, reportCaptureDiagnostic);
  const confirmation = new SlackCaptureConfirmation(reportCaptureDiagnostic);
  let detachSlackCapture: (() => void) | null = null;
  try {
    let profileDir: string;
    try {
      ({ context, browser, profileDir } = await launchAuthContext(args.profileDir, args.platform));
    } catch (error) {
      if (!(error instanceof BrowserUnavailableError)) throw error;
      const browserSetup = {
        stage: "failed",
        receivedBytes: null,
        totalBytes: null,
        error: describeBrowserSetupFailure(error),
      } as const;
      reportBrowserSetup(browserSetup);
      process.stdout.write(
        JSON.stringify(
          buildChromiumFailureResult({
            args,
            errorCode: "browser_unavailable",
            stage: "browser_launch",
            pageSummary: { browserAttempts: error.attempts, browserSetup },
            errorSummary: error.message,
          }),
        ),
      );
      return;
    }

    if (args.platform === "slack") {
      const onSlackRequest = (request: Request) => {
        const url = request.url();
        const method = request.method();
        const headers = request.headers();
        const contentType = headers["content-type"] ?? "";
        if (!isSlackApiTokenRequest(url, method, contentType, headers["content-length"])) return;
        void requestTokens
          .observe({
            url,
            method,
            contentType,
            body: method === "POST" ? request.postData() : null,
          })
          .catch(() => {});
      };
      context.on("request", onSlackRequest);
      const captureContext = context;
      detachSlackCapture = () => captureContext.off("request", onSlackRequest);
    }
    let page = firstOpenPage(context) ?? (await context.newPage());
    const navigationFailure = await openSignInPage(page, args.launchTarget);
    if (navigationFailure) {
      process.stdout.write(
        JSON.stringify(
          buildChromiumFailureResult({
            args,
            ...navigationFailure,
            pageSummary: summarizeBrowser(browser),
          }),
        ),
      );
      return;
    }
    await page.bringToFront().catch(() => {});
    await bringAuthBrowserToFront(profileDir);

    const deadline = Date.now() + getTimeoutMs();
    let lastObservedUrls: string[] = [];
    let lastExtractionError: string | null = null;
    let browserBoundNoticeShown = false;
    // A sign-in that ends without saving anything, after Slack refused a workspace for being
    // tied to the browser, records that as the reason rather than a closed window or timeout.
    const browserBoundFailure = (stage: string) => {
      const teams = args.platform === "slack" ? verificationState.browserBoundTeams() : [];
      return teams.length === 0
        ? null
        : buildChromiumFailureResult({
            args,
            errorCode: "slack_browser_bound",
            stage,
            pageSummary: { ...summarizeBrowser(browser), browserBoundTeams: teams },
          });
    };
    while (Date.now() < deadline) {
      lastExtractionError = null;
      const openPages = listOpenPages(context);
      page = firstOpenPage(context) ?? page;
      lastObservedUrls = openPages.map((openPage) => openPage.url());
      if (openPages.length === 0 || !page || page.isClosed()) {
        process.stdout.write(
          JSON.stringify(
            browserBoundFailure("browser_closed") ??
              buildChromiumFailureResult({
                args,
                state: "cancelled",
                errorCode: "auth_window_closed",
                stage: "browser_closed",
                pageSummary: summarizeBrowser(browser),
              }),
          ),
        );
        return;
      }

      for (const candidatePage of openPages) {
        try {
          if (args.platform === "slack") {
            await continueSlackInBrowser(candidatePage);
          }
          const extracted = await maybeExtractAuth(
            args,
            context,
            candidatePage,
            requestTokens,
            verificationState,
            confirmation,
            reportCaptureDiagnostic,
          );
          if (!extracted) {
            continue;
          }
          try {
            storeInKeychain(extracted.keychainService, extracted.keychainAccount, extracted.secret);
          } catch {
            // The error can quote the command line, which holds the secret: report the step only.
            if (args.platform === "slack") {
              reportCaptureDiagnostic("store_failed", { team: extracted.keychainAccount });
            }
            throw new Error(`Could not save the ${args.platform} sign-in to the keychain`);
          }
          const result: WorkerResult = {
            sessionId: args.sessionId,
            platform: args.platform,
            accountKey: extracted.keychainAccount,
            state: "authenticated",
            keychainService: extracted.keychainService,
            keychainAccount: extracted.keychainAccount,
            resultSummary: {
              ...extracted.resultSummary,
              ...summarizeBrowser(browser),
            },
            errorSummary: null,
          };
          await context.close();
          process.stdout.write(JSON.stringify(result));
          return;
        } catch (error) {
          lastExtractionError = error instanceof Error ? error.message : String(error);
        }
      }

      if (
        !browserBoundNoticeShown &&
        args.platform === "slack" &&
        verificationState.browserBoundTeams().length > 0
      ) {
        browserBoundNoticeShown = true;
        await showSlackBrowserBoundNotice(context);
      }

      await sleep(1000);
    }

    const boundAtDeadline = browserBoundFailure("wait_for_auth");
    if (boundAtDeadline) {
      process.stdout.write(JSON.stringify(boundAtDeadline));
      return;
    }
    const pageSummary = {
      ...summarizeBrowser(browser),
      ...summarizeOpenPages(args.platform, listOpenPages(context)),
      lastPageStates: [
        ...new Set(lastObservedUrls.map((url) => summarizeChromiumPageState(args.platform, url))),
      ].sort(),
    };
    const failure = classifyChromiumAuthWaitFailure(lastExtractionError);
    const failed = buildChromiumFailureResult({
      args,
      errorCode: failure.errorCode,
      stage: failure.stage,
      pageSummary,
    });
    process.stdout.write(JSON.stringify(failed));
  } finally {
    detachSlackCapture?.();
    requestTokens.stop();
    await context?.close().catch(() => {});
  }
}

void run().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
