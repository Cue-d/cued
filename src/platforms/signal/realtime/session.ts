import { type ChildProcess, spawn } from "node:child_process";
import { createInterface, type Interface as ReadLineInterface } from "node:readline";
import { createLogger } from "../../../core/logging.js";
import { type RealtimeCallbacks, RealtimeSupervisor } from "../../core/realtime-supervisor.js";
import { type SignalReceivedMessage, toSignalMessage } from "../cli/client.js";

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const signalLogger = createLogger("signal");

// The persistent helper mostly waits for notifications. Keep its initial heap and JIT
// small without limiting heap growth when a backlog arrives. Mixing collector flags
// can prevent JVM startup, so leave any explicit launch options alone.
function realtimeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (
    env.SIGNAL_CLI_OPTS != null ||
    env.JAVA_OPTS ||
    env.JAVA_TOOL_OPTIONS ||
    env.JDK_JAVA_OPTIONS ||
    env._JAVA_OPTIONS
  ) {
    return env;
  }
  return { ...env, SIGNAL_CLI_OPTS: "-Xms16m -XX:+UseSerialGC -XX:TieredStopAtLevel=1" };
}

export type SignalRealtimeState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "degraded"
  | "stopped";

export interface SignalRealtimeStatus {
  platform: "signal";
  accountKey: string;
  account: string;
  cliPath: string;
  configDir: string;
  state: SignalRealtimeState;
  connectedAt: number | null;
  lastNotificationAt: number | null;
  lastReconnectAt: number | null;
  reconnectAttempts: number;
  lastSessionError: string | null;
}

interface SignalJsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
}

interface SignalRealtimeSessionOptions {
  accountKey: string;
  account: string;
  cliPath: string;
  configDir: string;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  spawnImpl?: typeof spawn;
  onMessage?: (message: SignalReceivedMessage) => void;
  onConnected?: (status: SignalRealtimeStatus, reconnected: boolean) => void;
  onDisconnected?: (status: SignalRealtimeStatus) => void;
  onStatusChange?: (status: SignalRealtimeStatus) => void;
}

export interface SignalRealtimeSessionLike {
  start(): void;
  stop(): void;
  stopAndWait(): Promise<void>;
  getStatus(): SignalRealtimeStatus;
}

export interface SignalRealtimeSupervisorSessionInput {
  accountKey: string;
  account: string;
  cliPath: string;
  configDir: string;
}

interface SignalRealtimeSupervisorOptions extends RealtimeCallbacks<SignalRealtimeStatus> {
  createSession?: (input: SignalRealtimeSupervisorSessionInput) => SignalRealtimeSessionLike;
  onMessage?: (accountKey: string, message: SignalReceivedMessage) => void;
}

export function parseSignalJsonRpcLine(line: string): SignalJsonRpcMessage | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed) as SignalJsonRpcMessage;
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

function now(): number {
  return Date.now();
}

function makeStatus(input: {
  accountKey: string;
  account: string;
  cliPath: string;
  configDir: string;
  state?: SignalRealtimeState;
  connectedAt?: number | null;
  lastNotificationAt?: number | null;
  lastReconnectAt?: number | null;
  reconnectAttempts?: number;
  lastSessionError?: string | null;
}): SignalRealtimeStatus {
  return {
    platform: "signal",
    accountKey: input.accountKey,
    account: input.account,
    cliPath: input.cliPath,
    configDir: input.configDir,
    state: input.state ?? "stopped",
    connectedAt: input.connectedAt ?? null,
    lastNotificationAt: input.lastNotificationAt ?? null,
    lastReconnectAt: input.lastReconnectAt ?? null,
    reconnectAttempts: input.reconnectAttempts ?? 0,
    lastSessionError: input.lastSessionError ?? null,
  };
}

export class SignalRealtimeSession implements SignalRealtimeSessionLike {
  private readonly accountKey: string;
  private readonly account: string;
  private readonly cliPath: string;
  private readonly configDir: string;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly spawnImpl: typeof spawn;
  private readonly onMessage?: (message: SignalReceivedMessage) => void;
  private readonly onConnected?: (status: SignalRealtimeStatus, reconnected: boolean) => void;
  private readonly onDisconnected?: (status: SignalRealtimeStatus) => void;
  private readonly onStatusChange?: (status: SignalRealtimeStatus) => void;

  private child: ChildProcess | null = null;
  private readLine: ReadLineInterface | null = null;
  private nextNotificationIndex = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private shouldReconnect = false;
  private hasEverConnected = false;
  private stopping = false;
  private status: SignalRealtimeStatus;

  constructor(options: SignalRealtimeSessionOptions) {
    this.accountKey = options.accountKey;
    this.account = options.account;
    this.cliPath = options.cliPath;
    this.configDir = options.configDir;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.onMessage = options.onMessage;
    this.onConnected = options.onConnected;
    this.onDisconnected = options.onDisconnected;
    this.onStatusChange = options.onStatusChange;
    this.status = makeStatus({
      accountKey: this.accountKey,
      account: this.account,
      cliPath: this.cliPath,
      configDir: this.configDir,
    });
  }

  start(): void {
    if (this.shouldReconnect && this.child) {
      return;
    }
    this.shouldReconnect = true;
    this.setStatus({
      state: this.hasEverConnected ? "reconnecting" : "connecting",
      lastSessionError: null,
    });
    this.spawnChild();
  }

  stop(): void {
    void this.stopAndWait();
  }

  async stopAndWait(): Promise<void> {
    this.shouldReconnect = false;
    this.clearReconnectTimer();
    const child = this.child;
    if (!child) {
      this.stopping = false;
      this.setStatus({
        state: "stopped",
        connectedAt: null,
        lastSessionError: null,
      });
      return;
    }

    this.stopping = true;
    await this.waitForChildExit(child);
  }

  getStatus(): SignalRealtimeStatus {
    return { ...this.status };
  }

  private spawnChild(): void {
    this.disposeChild();
    const child = this.spawnImpl(
      this.cliPath,
      [
        "--config",
        this.configDir,
        "-u",
        this.account,
        "-o",
        "json",
        "jsonRpc",
        "--receive-mode",
        "on-start",
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: realtimeEnvironment(process.env),
      },
    );

    this.child = child;
    this.readLine = createInterface({ input: child.stdout! });
    this.readLine.on("line", (line) => this.handleStdoutLine(line));

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const message = chunk.toString().trim();
      if (!message) {
        return;
      }
      this.setStatus({ lastSessionError: message });
      signalLogger.warn("realtime stderr", { accountKey: this.accountKey, message });
    });

    child.once("spawn", () => {
      const reconnected = this.hasEverConnected;
      this.hasEverConnected = true;
      this.setStatus({
        state: "connected",
        connectedAt: now(),
        reconnectAttempts: 0,
        lastSessionError: null,
      });
      this.onConnected?.(this.getStatus(), reconnected);
    });

    child.once("error", (error) => {
      this.handleExit(error instanceof Error ? error : new Error(String(error)));
    });

    child.once("exit", (code, signal) => {
      const reason =
        code && code !== 0
          ? `Bundled Signal helper jsonRpc exited with code ${code}`
          : signal
            ? `Bundled Signal helper jsonRpc exited with signal ${signal}`
            : "Bundled Signal helper jsonRpc exited";
      this.handleExit(new Error(reason));
    });
  }

  private handleStdoutLine(line: string): void {
    const message = parseSignalJsonRpcLine(line);
    if (!message) {
      return;
    }

    if (message.id != null || message.method !== "receive" || message.params == null) {
      return;
    }

    this.setStatus({ lastNotificationAt: now(), lastSessionError: null });
    const parsed = toSignalMessage(message.params, this.account, this.nextNotificationIndex++);
    if (parsed) {
      this.onMessage?.(parsed);
    }
  }

  private handleExit(error: Error): void {
    const wasActive = this.status.state !== "stopped";
    const intentionalStop = this.stopping;
    this.stopping = false;
    this.disposeChild();
    if (!wasActive) {
      return;
    }

    if (intentionalStop) {
      this.setStatus({
        state: "stopped",
        connectedAt: null,
        lastSessionError: null,
      });
      return;
    }

    const reconnectAttempts = this.shouldReconnect
      ? this.status.reconnectAttempts + 1
      : this.status.reconnectAttempts;
    this.setStatus({
      state: this.shouldReconnect ? "reconnecting" : "degraded",
      connectedAt: null,
      reconnectAttempts,
      lastReconnectAt: this.shouldReconnect ? now() : this.status.lastReconnectAt,
      lastSessionError: error.message,
    });
    this.onDisconnected?.(this.getStatus());

    if (!this.shouldReconnect) {
      return;
    }

    const delayMs = Math.min(
      this.reconnectBaseMs * Math.max(1, reconnectAttempts),
      this.reconnectMaxMs,
    );
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.shouldReconnect) {
        return;
      }
      this.setStatus({ state: "reconnecting" });
      this.spawnChild();
    }, delayMs);
  }

  private disposeChild(): void {
    this.readLine?.close();
    this.readLine = null;
    if (this.child) {
      this.child.removeAllListeners();
      if (!this.child.killed) {
        this.child.kill("SIGTERM");
      }
      this.child = null;
    }
  }

  private async waitForChildExit(child: ChildProcess): Promise<void> {
    if (child.exitCode != null || child.signalCode != null) {
      return;
    }

    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) {
          child.kill("SIGKILL");
        }
      }, 5_000);

      child.once("exit", finish);
      child.once("error", finish);
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(patch: Partial<SignalRealtimeStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
    };
    this.onStatusChange?.(this.getStatus());
  }
}

export class SignalRealtimeSupervisor extends RealtimeSupervisor<
  SignalRealtimeSupervisorSessionInput,
  SignalRealtimeStatus,
  SignalRealtimeSessionLike
> {
  constructor(options: SignalRealtimeSupervisorOptions = {}) {
    super({
      sameInput: sameDesiredSession,
      degradedStatus: (status) => ({ platform: "signal", ...status }),
      createSession:
        options.createSession ??
        ((input) =>
          new SignalRealtimeSession({
            ...input,
            ...this.sessionCallbacks(input.accountKey, options),
            onMessage: (message) => options.onMessage?.(input.accountKey, message),
          })),
    });
  }

  async stopSession(accountKey: string): Promise<void> {
    const session = this.getSession(accountKey);
    if (!session) {
      return;
    }

    await session.stopAndWait();
  }
}

function sameDesiredSession(
  left: SignalRealtimeSupervisorSessionInput,
  right: SignalRealtimeSupervisorSessionInput,
): boolean {
  return (
    left.account === right.account &&
    left.accountKey === right.accountKey &&
    left.cliPath === right.cliPath &&
    left.configDir === right.configDir
  );
}
