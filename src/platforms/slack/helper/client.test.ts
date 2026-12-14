import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: spawnMock,
  };
});

import { isSlackAuthInvalidationError, SlackHelperClient, SlackHelperError } from "./client.js";

class MockChild extends EventEmitter {
  readonly exitCode = null;
  readonly signalCode = null;
  readonly kill = vi.fn();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdinWrites: string[] = [];
  readonly stdin = new Writable({
    write: (chunk, _encoding, callback) => {
      this.stdinWrites.push(chunk.toString());
      callback(null);
    },
  });
}

describe("slack helper client", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  const credentials = { token: "xoxc-test", cookie: "cookie-test" };
  it("reuses the sync process across retries and matches out-of-order pages", async () => {
    vi.stubEnv("CUED_SLACK_HELPER_BINARY", "/tmp/cued-slack-helper");
    const child = new MockChild();
    spawnMock.mockReturnValue(child);
    const result = SlackHelperClient.withSync(credentials, async (client) => {
      await client.testAuth();
      return Promise.all([client.getHistory("C1"), client.getHistory("C2")]);
    });
    const reply = (id: number, body: Record<string, unknown>) =>
      child.stdout.write(JSON.stringify({ id, protocolVersion: 1, ok: true, ...body }) + "\n");
    reply(1, { result: { ok: true } });
    await vi.waitFor(() => expect(child.stdinWrites).toHaveLength(3));
    reply(3, { result: { messages: [], nextCursor: "second" } });
    reply(2, { ok: false, retryable: true, retryAfterMs: 1, error: "rate limited" });
    await vi.waitFor(() => expect(child.stdinWrites).toHaveLength(4));
    reply(4, { result: { messages: [], nextCursor: "first" } });
    await expect(result).resolves.toMatchObject([
      { nextCursor: "first" },
      { nextCursor: "second" },
    ]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(child.stdinWrites.slice(1).map((s) => JSON.parse(s))).toEqual(
      ["C1", "C2", "C1"].map((channel, i) => ({ id: i + 2, command: "getHistory", channel })),
    );
    expect(child.stdin.writableEnded).toBe(true);
  });

  it("rejects every outstanding page and stops a malformed helper", async () => {
    vi.stubEnv("CUED_SLACK_HELPER_BINARY", "/tmp/cued-slack-helper");
    const child = new MockChild();
    spawnMock.mockReturnValue(child);
    const result = SlackHelperClient.withSync(credentials, (client) =>
      Promise.allSettled([client.getHistory("C1"), client.getHistory("C2")]),
    );
    child.stdout.write("invalid\n");
    expect((await result).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("continues on one-shot helpers when the first reply has no id", async () => {
    vi.stubEnv("CUED_SLACK_HELPER_BINARY", "/tmp/cued-slack-helper");
    const auth = new MockChild(),
      history = new MockChild();
    spawnMock.mockReturnValueOnce(auth).mockReturnValueOnce(history);
    const result = SlackHelperClient.withSync(credentials, async (client) => {
      await client.testAuth();
      return client.getHistory("C1");
    });
    auth.stdout.write('{"ok":true,"protocolVersion":1,"result":{"ok":true}}\n');
    auth.emit("close", 0);
    await vi.waitFor(() => expect(history.stdinWrites).toHaveLength(1));
    history.stdout.write('{"ok":true,"protocolVersion":1,"result":{"messages":[]}}\n');
    history.emit("close", 0);
    await expect(result).resolves.toEqual({ messages: [] });
    expect(JSON.parse(history.stdinWrites[0])).toEqual({ credentials, channel: "C1" });
  });

  it("writes credentials and payload to the helper stdin", async () => {
    const child = new MockChild();
    spawnMock.mockReturnValue(child);

    const client = new SlackHelperClient(
      { token: "xoxc-test", cookie: "cookie-test" },
      { helperPath: "/tmp/cued-slack-helper" },
    );

    const promise = client.listConversations("im,mpim", "cursor-a", 50);
    child.stdout.write(
      `${JSON.stringify({
        ok: true,
        protocolVersion: 1,
        result: {
          conversations: [],
          nextCursor: "next-cursor",
        },
      })}\n`,
    );
    child.emit("close", 0);

    await expect(promise).resolves.toEqual({
      conversations: [],
      nextCursor: "next-cursor",
    });
    expect(JSON.parse(child.stdinWrites[0] ?? "{}")).toEqual({
      credentials: {
        token: "xoxc-test",
        cookie: "cookie-test",
      },
      types: "im,mpim",
      cursor: "cursor-a",
      limit: 50,
    });
  });

  it("bounds auth preflight subprocesses and rejects a killed helper", async () => {
    const child = new MockChild();
    spawnMock.mockReturnValue(child);
    const client = new SlackHelperClient(
      { token: "xoxc-test", cookie: "cookie-test" },
      { helperPath: "/tmp/cued-slack-helper", timeoutMs: 10000, retryAttempts: 1 },
    );
    const promise = client.testAuth();
    expect(spawnMock).toHaveBeenCalledWith(
      "/tmp/cued-slack-helper",
      ["authTest"],
      expect.objectContaining({ timeout: 10000, killSignal: "SIGKILL" }),
    );
    child.emit("close", null);
    await expect(promise).rejects.toThrow();
  });

  it("surfaces helper envelope errors", async () => {
    const child = new MockChild();
    spawnMock.mockReturnValue(child);

    const client = new SlackHelperClient(
      { token: "xoxc-test", cookie: "cookie-test" },
      { helperPath: "/tmp/cued-slack-helper" },
    );

    const promise = client.testAuth();
    child.stdout.write(
      `${JSON.stringify({
        ok: false,
        protocolVersion: 1,
        error: "bad auth",
      })}\n`,
    );
    child.emit("close", 1);

    await expect(promise).rejects.toThrow("bad auth");
  });

  it("surfaces structured helper envelope errors", async () => {
    const child = new MockChild();
    spawnMock.mockReturnValue(child);

    const client = new SlackHelperClient(
      { token: "xoxc-test", cookie: "cookie-test" },
      { helperPath: "/tmp/cued-slack-helper" },
    );

    const promise = client.getHistory("C123");
    child.stdout.write(
      `${JSON.stringify({
        ok: false,
        protocolVersion: 1,
        error: "not_in_channel",
        errorKind: "slack_api",
        retryable: false,
        slackCode: "not_in_channel",
      })}\n`,
    );
    child.emit("close", 1);

    await expect(promise).rejects.toMatchObject({
      name: "SlackHelperError",
      message: "not_in_channel",
      errorKind: "slack_api",
      retryable: false,
      slackCode: "not_in_channel",
    } satisfies Partial<SlackHelperError>);
  });

  it("retries transient helper errors and returns the later success", async () => {
    const transientChild = new MockChild();
    const successChild = new MockChild();
    spawnMock.mockReturnValueOnce(transientChild).mockReturnValueOnce(successChild);

    const client = new SlackHelperClient(
      { token: "xoxc-test", cookie: "cookie-test" },
      {
        helperPath: "/tmp/cued-slack-helper",
        retryAttempts: 2,
        retryBaseMs: 0,
      },
    );

    const promise = client.getReplies("C123", "1710000001.000100");

    transientChild.stderr.write(
      'Post "https://slack.com/api/conversations.replies": net/http: TLS handshake timeout',
    );
    transientChild.emit("close", 1);

    await new Promise((resolve) => setTimeout(resolve, 10));

    successChild.stdout.write(
      `${JSON.stringify({
        ok: true,
        protocolVersion: 1,
        result: {
          messages: [],
          hasMore: false,
        },
      })}\n`,
    );
    successChild.emit("close", 0);

    await expect(promise).resolves.toEqual({
      messages: [],
      hasMore: false,
    });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  }, 10_000);
});

describe("Slack authentication failures", () => {
  it.each([
    "invalid_auth",
    "not_authed",
    "token_revoked",
    "token_expired",
    "account_inactive",
  ])("invalidates %s", (slackCode) => {
    expect(isSlackAuthInvalidationError(new SlackHelperError("failed", { slackCode }))).toBe(true);
  });
  it.each([
    "ratelimited",
    "missing_scope",
    "channel_not_found",
    "internal_error",
  ])("preserves auth on %s", (slackCode) => {
    expect(isSlackAuthInvalidationError(new SlackHelperError("failed", { slackCode }))).toBe(false);
  });
  it("does not infer invalidation from free text", () => {
    expect(isSlackAuthInvalidationError(new Error("invalid_auth"))).toBe(false);
  });
});
