import { describe, expect, it, vi } from "vitest";
import { SlackVerificationState, verifySlackSession } from "./verify-session.js";

const cookies = ["stale-cookie", "valid-cookie"].map((value) => ({
  name: "d",
  domain: ".slack.com",
  value,
}));
const success = { ok: true, team_id: "TTARGET", user_id: "U1", team: "Target" };
describe("Slack credential verification", () => {
  it("only returns the cookie that the provider accepts for the intended workspace", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: false, error: "invalid_auth" }))
      .mockResolvedValueOnce(Response.json(success));
    await expect(verifySlackSession("xoxc-secret", "TTARGET", cookies, request)).resolves.toEqual({
      cookie: "valid-cookie",
      teamId: "TTARGET",
      userId: "U1",
      teamName: "Target",
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1].body.get("team_id")).toBe("TTARGET");
  });
  it("never returns credentials from a different enterprise or workspace", async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ ...success, team_id: "EOTHER" }));
    expect(
      await verifySlackSession("xoxc-secret", "TTARGET", cookies.slice(0, 1), request),
    ).toBeNull();
  });
  it("returns no session when every credential pair is rejected", async () => {
    const request = vi
      .fn()
      .mockImplementation(async () => Response.json({ ok: false, error: "invalid_auth" }));
    expect(await verifySlackSession("xoxc-secret", "TTARGET", cookies, request)).toBeNull();
  });
  it("does not expose tokens or cookies in network errors", async () => {
    const request = vi.fn().mockRejectedValue(new Error("xoxc-secret stale-cookie"));
    await expect(verifySlackSession("xoxc-secret", "TTARGET", cookies, request)).rejects.toThrow(
      "Slack credential verification request failed; retry connecting",
    );
  });
  it("stops on rate limiting without trying more cookies or marking a session valid", async () => {
    const request = vi.fn().mockResolvedValue(new Response("secret payload", { status: 429 }));
    await expect(verifySlackSession("xoxc-secret", "TTARGET", cookies, request)).rejects.toThrow(
      "HTTP 429",
    );
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("deduplicates cookies, rejects unrelated domains and bounds probes", async () => {
    const request = vi
      .fn()
      .mockImplementation(async () => Response.json({ ok: false, error: "invalid_auth" }));
    await verifySlackSession(
      "xoxc-secret",
      "TTARGET",
      [
        { name: "d", domain: "notslack.com", value: "wrong-domain" },
        ...cookies,
        ...cookies,
        ...Array.from({ length: 10 }, (_, i) => ({
          name: "d",
          domain: ".slack.com",
          value: String(i),
        })),
      ],
      request,
    );
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[0]?.[1].headers.cookie).toBe("d=stale-cookie");
  });
});

describe("Slack workspaces whose sign-in is tied to the browser", () => {
  it("stops checking the workspace after one refusal and leaves other workspaces alone", async () => {
    const report = vi.fn();
    const state = new SlackVerificationState(() => 0, report);
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ok: false, error: "invalid_auth" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ...success, team_id: "TOTHER" }));

    expect(await verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state)).toBeNull();
    // One request, not one per cookie: every pair would be refused the same way.
    expect(request).toHaveBeenCalledTimes(1);
    expect(state.ready("TTARGET")).toBe(false);
    expect(state.browserBoundTeams()).toEqual(["TTARGET"]);

    // Asking again sends nothing: repeated refused requests can get the browser signed out.
    expect(await verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    state.markBrowserBound("TTARGET");
    expect(report.mock.calls.filter(([event]) => event === "browser_bound")).toEqual([
      ["browser_bound", { team: "TTARGET" }],
    ]);

    await expect(
      verifySlackSession("xoxc-other", "TOTHER", cookies, request, state),
    ).resolves.toMatchObject({ teamId: "TOTHER" });
  });
});

describe("Slack auth-session request pacing", () => {
  it("does not retry rejected pairs until the credential pair or workspace changes", async () => {
    const state = new SlackVerificationState();
    const request = vi
      .fn()
      .mockImplementation(async () => Response.json({ ok: false, error: "invalid_auth" }));
    await verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state);
    await verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state);
    expect(request).toHaveBeenCalledTimes(2);
    await verifySlackSession("xoxc-fresh", "TTARGET", cookies.slice(0, 1), request, state);
    expect(request).toHaveBeenCalledTimes(3);
  });
  it.each([10, 120])("honors %ss retry-after without poisoning credentials", async (seconds) => {
    let time = 1000;
    const state = new SlackVerificationState(() => time);
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", { status: 429, headers: { "retry-after": String(seconds) } }),
      )
      .mockResolvedValueOnce(Response.json(success));
    await expect(
      verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state),
    ).rejects.toThrow("HTTP 429");
    time += seconds * 1000 - 1;
    expect(await verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    time++;
    expect(
      await verifySlackSession("xoxc-secret", "TTARGET", cookies, request, state),
    ).toMatchObject({ teamId: "TTARGET" });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

it("reports only the presence of a replacement session cookie", async () => {
  const report = vi.fn();
  const state = new SlackVerificationState(Date.now, report);
  const request = vi.fn(async () =>
    Response.json(success, { headers: { "set-cookie": "d=secret-replacement; Secure" } }),
  );
  await verifySlackSession("token", "TTARGET", cookies, request, state);
  expect(report.mock.calls).toEqual([["session_cookie_returned", { team: "TTARGET" }]]);
});

it("backs off one workspace without delaying another", async () => {
  let time = 0;
  const report = vi.fn();
  const state = new SlackVerificationState(() => time, report);
  const request = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const team = (init?.body as URLSearchParams).get("team_id");
    return team === "TBROKEN"
      ? Response.json({ ok: false, error: "two_factor_setup_required" })
      : Response.json({ ...success, team_id: team });
  });
  for (let round = 0; round < 3; round++) {
    await expect(
      verifySlackSession("xoxc-broken", "TBROKEN", cookies.slice(0, 1), request, state),
    ).rejects.toThrow("not successful");
    // The same round still reaches the healthy workspace in the next tab.
    expect(
      await verifySlackSession("xoxc-fine", "TTARGET", cookies.slice(0, 1), request, state),
    ).toMatchObject({ teamId: "TTARGET" });
    time += 30_000;
  }
  expect(report).toHaveBeenCalledWith("provider_error", {
    team: "TBROKEN",
    code: "two_factor_setup_required",
  });
});

it("reports why a pair was refused, by Slack's code and never by its text", async () => {
  const report = vi.fn();
  const state = new SlackVerificationState(Date.now, report);
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: false, error: "invalid_auth" }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: "xoxc-leaked secret!" }));
  expect(
    await verifySlackSession("xoxc-a", "TTARGET", cookies.slice(0, 1), request, state),
  ).toBeNull();
  await expect(
    verifySlackSession("xoxc-b", "TTARGET", cookies.slice(0, 1), request, state),
  ).rejects.toThrow();
  expect(report.mock.calls).toEqual([
    ["provider_rejected", { team: "TTARGET", code: "invalid_auth" }],
    ["provider_error", { team: "TTARGET", code: "unknown_error" }],
  ]);
});
