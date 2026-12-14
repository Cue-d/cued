import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

import { GmailClient, GmailRefreshError, isGmailAuthInvalidationError } from "./client.js";

const credentials = {
  clientId: "client",
  clientSecret: "secret",
  tokenUri: "https://oauth2.googleapis.com/token",
  accessToken: "old",
  refreshToken: "refresh",
  expiresAt: Date.now() + 3600_000,
  scope: "gmail",
  emailAddress: "test@example.com",
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function transportError(code: string) {
  const cause = Object.assign(new Error("private network details"), { code });
  return new TypeError("fetch failed", { cause });
}

describe("Gmail transport recovery", () => {
  it("retries the same history page after a dropped connection", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(transportError("ECONNRESET"))
      .mockResolvedValueOnce(Response.json({ historyId: "42" }));
    vi.stubGlobal("fetch", fetchMock);
    const page = new GmailClient(credentials, "test").listHistory({
      startHistoryId: "41",
      pageToken: "resume",
      maxResults: 10,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    await expect(page).resolves.toEqual({ historyId: "42" });
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
  });

  it("reports the transport code after a single retry without leaking connection details", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(transportError("UND_ERR_CONNECT_TIMEOUT"));
    vi.stubGlobal("fetch", fetchMock);
    const failed = expect(new GmailClient(credentials, "test").getProfile()).rejects.toThrow(
      /^Gmail read fetch failed after retry \(UND_ERR_CONNECT_TIMEOUT\)$/,
    );
    await vi.runAllTimersAsync();
    await failed;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never repeats an ambiguous refresh POST", async () => {
    const error = transportError("ECONNRESET");
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      new GmailClient({ ...credentials, expiresAt: 0 }, "test").getProfile(),
    ).rejects.toBe(error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Gmail credential recovery", () => {
  it("refreshes a rejected token even when the first DNS lookup for refresh fails", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockRejectedValueOnce(transportError("EAI_AGAIN"))
      .mockResolvedValueOnce(Response.json({ access_token: "new", expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ emailAddress: credentials.emailAddress }));
    vi.stubGlobal("fetch", fetchMock);
    const profile = new GmailClient(credentials, "test").getProfile();
    await vi.runAllTimersAsync();
    await expect(profile).resolves.toMatchObject({
      emailAddress: credentials.emailAddress,
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]).toEqual(fetchMock.mock.calls[1]);
    expect(fetchMock.mock.calls[3]?.[1].headers.authorization).toBe("Bearer new");
  });
  it("propagates revoked refresh credentials as an auth failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: "invalid_grant" }, { status: 400 })),
    );
    const error = await new GmailClient({ ...credentials, expiresAt: 0 }, "test")
      .getProfile()
      .catch((error) => error);
    expect(isGmailAuthInvalidationError(error)).toBe(true);
  });
  it.each([
    [429, "invalid_grant"],
    [503, "temporarily_unavailable"],
    [400, "invalid_client"],
  ])("does not invalidate on %s %s", (status, code) => {
    expect(isGmailAuthInvalidationError(new GmailRefreshError(Number(status), String(code)))).toBe(
      false,
    );
  });
  it("does not loop when the refreshed access token is also rejected", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: "new" }))
      .mockResolvedValueOnce(new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(new GmailClient(credentials, "test").getProfile()).rejects.toMatchObject({
      status: 401,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
