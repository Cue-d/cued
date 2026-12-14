import { describe, expect, it } from "vitest";
import { classifyChromiumAuthWaitFailure, openSignInPage } from "./chromium-failure.js";

describe("classifyChromiumAuthWaitFailure", () => {
  it("keeps ordinary wait exhaustion classified as an auth timeout", () => {
    expect(classifyChromiumAuthWaitFailure(null)).toEqual({
      errorCode: "auth_timeout",
      stage: "wait_for_auth",
    });
  });

  it("classifies current extraction errors separately from wait timeouts", () => {
    expect(classifyChromiumAuthWaitFailure("LinkedIn cookies were unavailable")).toEqual({
      errorCode: "auth_extraction_failed",
      stage: "extract_auth",
    });
  });
});

describe("openSignInPage", () => {
  it("lets sign-in proceed while scripts are still loading", async () => {
    const result = await openSignInPage(
      {
        url: () => "about:blank",
        isClosed: () => false,
        goto: async (_, options) => {
          if (options?.waitUntil !== "commit") throw new Error("DOMContentLoaded timed out");
          return null;
        },
      },
      "https://example.com",
    );
    expect(result).toBeNull();
  });

  it("keeps navigation errors private and leaves closed tabs to the window check", async () => {
    const page = {
      url: () => "about:blank",
      isClosed: () => false,
      goto: async () => {
        throw new Error("failed to load https://example.com/?private");
      },
    };
    expect(await openSignInPage(page, "https://example.com")).toEqual({
      errorCode: "auth_navigation_failed",
      stage: "browser_navigation",
    });
    expect(
      await openSignInPage({ ...page, isClosed: () => true }, "https://example.com"),
    ).toBeNull();
  });
});
