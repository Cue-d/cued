import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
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

import {
  parseSignalJsonRpcLine,
  SignalRealtimeSession,
  type SignalRealtimeSessionLike,
  SignalRealtimeSupervisor,
} from "./session.js";

class MockChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;

  kill = vi.fn((_signal?: string) => {
    this.killed = true;
    return true;
  });
}

describe("signal realtime", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it("parses JSON-RPC receive notifications", () => {
    const child = new MockChild();
    spawnMock.mockReturnValue(child);
    const onMessage = vi.fn();

    const session = new SignalRealtimeSession({
      accountKey: "default",
      account: "+14155550000",
      cliPath: "/opt/homebrew/bin/signal-cli",
      configDir: "/tmp/cued-signal/default",
      onMessage,
    });

    session.start();
    child.emit("spawn");

    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "receive",
        params: {
          envelope: {
            source: "+14155550123",
            sourceName: "Ben",
            timestamp: 1_710_000_000_000,
            serverGuid: "msg-1",
            dataMessage: {
              message: "Hello from Signal",
            },
          },
        },
      })}\n`,
    );

    expect(onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "msg-1",
        threadId: "dm:+14155550123",
        text: "Hello from Signal",
      }),
    );

    expect(parseSignalJsonRpcLine('{"jsonrpc":"2.0","method":"receive"}')).toEqual({
      jsonrpc: "2.0",
      method: "receive",
    });
    expect(parseSignalJsonRpcLine("not json")).toBeNull();

    session.stop();
  });

  it("reconnects after the JSON-RPC process exits", () => {
    vi.useFakeTimers();
    for (const key of [
      "SIGNAL_CLI_OPTS",
      "JAVA_OPTS",
      "JAVA_TOOL_OPTIONS",
      "JDK_JAVA_OPTIONS",
      "_JAVA_OPTIONS",
    ]) {
      vi.stubEnv(key, undefined);
    }
    const firstChild = new MockChild();
    const secondChild = new MockChild();
    spawnMock.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
    const onConnected = vi.fn();

    const session = new SignalRealtimeSession({
      accountKey: "default",
      account: "+14155550000",
      cliPath: "/opt/homebrew/bin/signal-cli",
      configDir: "/tmp/cued-signal/default",
      onConnected,
    });

    session.start();
    expect(spawnMock.mock.lastCall?.[2].env.SIGNAL_CLI_OPTS).toContain("-XX:+UseSerialGC");
    expect(process.env.SIGNAL_CLI_OPTS).toBeUndefined();
    firstChild.emit("spawn");
    expect(session.getStatus().state).toBe("connected");

    firstChild.emit("exit", 1, null);
    expect(session.getStatus().state).toBe("reconnecting");

    // A global collector flag must not compete with our process-local defaults.
    vi.stubEnv("JAVA_TOOL_OPTIONS", "-XX:+UseG1GC");
    vi.advanceTimersByTime(1_000);
    expect(spawnMock.mock.lastCall?.[2].env.SIGNAL_CLI_OPTS).toBeUndefined();
    secondChild.emit("spawn");

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(session.getStatus().state).toBe("connected");
    expect(onConnected).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        state: "connected",
      }),
      true,
    );

    session.stop();
  });

  it("waits for the JSON-RPC process to exit before resolving stopAndWait", async () => {
    const child = new MockChild();
    spawnMock.mockReturnValue(child);

    const session = new SignalRealtimeSession({
      accountKey: "default",
      account: "+14155550000",
      cliPath: "/opt/homebrew/bin/signal-cli",
      configDir: "/tmp/cued-signal/default",
    });

    session.start();
    child.emit("spawn");

    const stopped = session.stopAndWait();
    let resolved = false;
    void stopped.then(() => {
      resolved = true;
    });

    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(resolved).toBe(false);

    child.emit("exit", 0, null);
    await stopped;

    expect(resolved).toBe(true);
    expect(session.getStatus().state).toBe("stopped");
  });

  it("escalates to SIGKILL if the JSON-RPC process ignores SIGTERM", async () => {
    vi.useFakeTimers();
    const child = new MockChild();
    spawnMock.mockReturnValue(child);

    const session = new SignalRealtimeSession({
      accountKey: "default",
      account: "+14155550000",
      cliPath: "/opt/homebrew/bin/signal-cli",
      configDir: "/tmp/cued-signal/default",
    });

    session.start();
    child.emit("spawn");

    const stopped = session.stopAndWait();

    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");

    vi.advanceTimersByTime(5_000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");

    child.emit("exit", null, "SIGKILL");
    await stopped;
    expect(session.getStatus().state).toBe("stopped");
  });

  it("starts and stops managed sessions through the supervisor", async () => {
    const started: string[] = [];
    const stopped: string[] = [];

    const supervisor = new SignalRealtimeSupervisor({
      createSession: (input): SignalRealtimeSessionLike => ({
        start() {
          started.push(input.accountKey);
        },
        stop() {
          stopped.push(input.accountKey);
        },
        async stopAndWait() {
          stopped.push(input.accountKey);
        },
        getStatus() {
          return {
            platform: "signal",
            accountKey: input.accountKey,
            account: input.account,
            cliPath: input.cliPath,
            configDir: input.configDir,
            state: "connected",
            connectedAt: 1,
            lastNotificationAt: null,
            lastReconnectAt: null,
            reconnectAttempts: 0,
            lastSessionError: null,
          };
        },
      }),
    });

    supervisor.reconcile([
      {
        accountKey: "default",
        account: "+14155550000",
        cliPath: "/opt/homebrew/bin/signal-cli",
        configDir: "/tmp/cued-signal/default",
      },
    ]);
    expect(started).toEqual(["default"]);
    expect(supervisor.getStatuses()).toEqual([
      expect.objectContaining({
        accountKey: "default",
        state: "connected",
      }),
    ]);

    const session = supervisor.getSession("default");
    expect(session?.getStatus().state).toBe("connected");

    supervisor.reconcile([]);
    expect(stopped).toEqual(["default"]);
  });
});
