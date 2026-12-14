import type { Page } from "playwright-core";

export type ChromiumAuthFailureCode =
  | "auth_window_closed"
  | "auth_navigation_failed"
  | "auth_timeout"
  | "auth_extraction_failed"
  | "browser_runtime_failed"
  | "browser_unavailable"
  | "slack_browser_bound";

export function classifyChromiumAuthWaitFailure(lastExtractionError: string | null): {
  errorCode: ChromiumAuthFailureCode;
  stage: "extract_auth" | "wait_for_auth";
} {
  return lastExtractionError
    ? { errorCode: "auth_extraction_failed", stage: "extract_auth" }
    : { errorCode: "auth_timeout", stage: "wait_for_auth" };
}

export async function openSignInPage(
  page: Pick<Page, "url" | "goto" | "isClosed">,
  target: string,
): Promise<{ errorCode: "auth_navigation_failed"; stage: "browser_navigation" } | null> {
  const url = page.url();
  if (url && url !== "about:blank") return null;

  try {
    // Start polling once the document commits. Slow scripts can delay DOMContentLoaded
    // past Playwright's navigation timeout even when the sign-in page is usable.
    await page.goto(target, { waitUntil: "commit" });
  } catch {
    // Let the open-page loop handle a closed tab, including a move to a new tab.
    // Navigation errors may contain the full URL, so never forward the error text.
    if (!page.isClosed())
      return { errorCode: "auth_navigation_failed", stage: "browser_navigation" };
  }
  return null;
}
