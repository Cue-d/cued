import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type {
  SlackConversationsResult,
  SlackMessagesResult,
  SlackTransport,
  SlackUsersResult,
} from "../transport.js";
import type { SlackCredentials } from "../types.js";
import { resolveSlackHelperBinary } from "./binary.js";
import { SlackSyncPipe } from "./sync-pipe.js";

export interface SlackHelperCommandEnvelope {
  ok: boolean;
  protocolVersion: number;
  error?: string;
  errorKind?: string;
  retryAfterMs?: number;
  retryable?: boolean;
  slackCode?: string;
  result?: unknown;
}

type SpawnImpl = typeof spawn;

const DEFAULT_RETRY_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_MS = 500;

export class SlackHelperError extends Error {
  readonly errorKind?: string;
  readonly retryAfterMs?: number;
  readonly retryable?: boolean;
  readonly slackCode?: string;

  constructor(
    message: string,
    input: {
      errorKind?: string;
      retryAfterMs?: number;
      retryable?: boolean;
      slackCode?: string;
    } = {},
  ) {
    super(message);
    this.name = "SlackHelperError";
    this.errorKind = input.errorKind;
    this.retryAfterMs = input.retryAfterMs;
    this.retryable = input.retryable;
    this.slackCode = input.slackCode;
  }
}

export function isSlackAuthInvalidationCode(code: string): boolean {
  return [
    "invalid_auth",
    "not_authed",
    "token_revoked",
    "token_expired",
    "account_inactive",
  ].includes(code);
}

export function isSlackAuthInvalidationError(error: unknown): boolean {
  return error instanceof SlackHelperError && isSlackAuthInvalidationCode(error.slackCode ?? "");
}

export class SlackHelperClient implements SlackTransport {
  private readonly helperPath: string;
  private readonly spawnImpl: SpawnImpl;
  private pipe?: SlackSyncPipe;
  private readonly timeoutMs?: number;
  private readonly retryAttempts: number;
  private readonly retryBaseMs: number;

  constructor(
    private readonly credentials: SlackCredentials,
    options: {
      helperPath?: string | null;
      spawnImpl?: SpawnImpl;
      timeoutMs?: number;
      retryAttempts?: number;
      retryBaseMs?: number;
    } = {},
  ) {
    const helperPath = options.helperPath ?? resolveSlackHelperBinary();
    if (!helperPath) {
      throw new Error("Bundled Slack helper was not found");
    }

    this.helperPath = helperPath;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.timeoutMs = options.timeoutMs;
    this.retryAttempts = Math.max(1, options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  }

  static async withSync<T>(
    credentials: SlackCredentials,
    run: (client: SlackTransport) => Promise<T>,
  ): Promise<T> {
    const client = new SlackHelperClient(credentials);
    client.pipe = new SlackSyncPipe(client.helperPath, credentials);
    try {
      return await run(client);
    } finally {
      client.pipe.close();
    }
  }

  async testAuth(): Promise<{
    ok: boolean;
    error?: string;
    team?: string;
    user?: string;
    team_id?: string;
    user_id?: string;
  }> {
    return await this.request("authTest", {});
  }

  async listUsers(cursor?: string, limit?: number): Promise<SlackUsersResult> {
    return await this.request("listUsers", {
      cursor,
      limit,
    });
  }

  async listConversations(
    types: string,
    cursor?: string,
    limit?: number,
  ): Promise<SlackConversationsResult> {
    return await this.request("listConversations", {
      types,
      cursor,
      limit,
    });
  }

  async getConversationMembers(
    channel: string,
    cursor?: string,
    limit?: number,
  ): Promise<{ members: string[]; nextCursor?: string }> {
    return await this.request("getConversationMembers", {
      channel,
      cursor,
      limit,
    });
  }

  async getHistory(
    channel: string,
    options: {
      cursor?: string;
      oldest?: string;
      limit?: number;
    } = {},
  ): Promise<SlackMessagesResult> {
    return await this.request("getHistory", {
      channel,
      ...options,
    });
  }

  async getReplies(
    channel: string,
    threadTs: string,
    options: {
      cursor?: string;
      oldest?: string;
      limit?: number;
    } = {},
  ): Promise<SlackMessagesResult> {
    return await this.request("getReplies", {
      channel,
      threadTs,
      ...options,
    });
  }

  private async request<TResult>(
    command:
      | "authTest"
      | "listUsers"
      | "listConversations"
      | "getConversationMembers"
      | "getHistory"
      | "getReplies",
    payload: Record<string, unknown>,
  ): Promise<TResult> {
    let attempt = 0;
    let lastError: unknown;

    while (attempt < this.retryAttempts) {
      try {
        const envelope = await (this.pipe && !this.pipe.oneShot
          ? this.pipe.request(command, payload)
          : this.requestOnce(command, payload));
        if (envelope.protocolVersion !== 1) {
          throw new Error(
            `Slack helper protocol mismatch (${envelope.protocolVersion}) for ${command}`,
          );
        }
        if (!envelope.ok)
          throw buildSlackHelperError(envelope, `Slack helper command failed: ${command}`);
        return envelope.result as TResult;
      } catch (error) {
        lastError = error;
        attempt += 1;
        if (attempt >= this.retryAttempts || !isRetryableSlackHelperError(error)) {
          break;
        }
        const retryAfterMs =
          error instanceof SlackHelperError && Number.isFinite(error.retryAfterMs)
            ? Math.max(0, error.retryAfterMs ?? 0)
            : null;
        await delay(retryAfterMs ?? this.retryBaseMs * 2 ** (attempt - 1), undefined, {
          signal: this.pipe?.signal,
        });
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async requestOnce(
    command: string,
    payload: Record<string, unknown>,
  ): Promise<SlackHelperCommandEnvelope> {
    const child = this.spawnImpl(this.helperPath, [command], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: this.timeoutMs,
      killSignal: "SIGKILL",
      env: process.env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout?.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));

    const input = JSON.stringify({
      credentials: this.credentials,
      ...payload,
    });

    return await new Promise<SlackHelperCommandEnvelope>((resolve, reject) => {
      child.once("error", reject);
      child.stdin?.on("error", reject);
      child.once("close", (code) => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
        const parsed = tryParseHelperEnvelope(stdout);
        if (code !== 0 && !parsed?.error) {
          reject(
            new Error(
              Buffer.concat(stderrChunks).toString("utf8").trim() ||
                `Slack helper exited with code ${code ?? "unknown"} for ${command}`,
            ),
          );
        } else if (!parsed) {
          reject(new Error(`Slack helper returned invalid JSON for ${command}`));
        } else {
          resolve(parsed);
        }
      });
      child.stdin?.end(input);
    });
  }
}

function buildSlackHelperError(
  envelope: Pick<
    SlackHelperCommandEnvelope,
    "error" | "errorKind" | "retryAfterMs" | "retryable" | "slackCode"
  >,
  fallback = "Slack helper command failed",
): SlackHelperError {
  return new SlackHelperError(envelope.error ?? fallback, {
    errorKind: envelope.errorKind,
    retryAfterMs: envelope.retryAfterMs,
    retryable: envelope.retryable,
    slackCode: envelope.slackCode,
  });
}

function tryParseHelperEnvelope(raw: string): SlackHelperCommandEnvelope | null {
  try {
    return JSON.parse(raw) as SlackHelperCommandEnvelope;
  } catch {
    return null;
  }
}

function isRetryableSlackHelperError(error: unknown): boolean {
  if (error instanceof SlackHelperError && error.retryable === false) {
    return false;
  }
  if (error instanceof SlackHelperError && error.retryable === true) {
    return true;
  }
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("tls handshake timeout") ||
    message.includes("context deadline exceeded") ||
    message.includes("timeout") ||
    message.includes("econnreset") ||
    message.includes("connection reset") ||
    message.includes("unexpected eof") ||
    message.includes("client timeout") ||
    message.includes("too many requests") ||
    message.includes("rate limit") ||
    message.includes("temporarily unavailable")
  );
}
