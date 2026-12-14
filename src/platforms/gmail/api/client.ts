import { execFileSync } from "node:child_process";
import {
  GMAIL_KEYCHAIN_SERVICE,
  readGoogleOAuthClientConfigForCredentials,
  type StoredGmailCredentials,
} from "../oauth/client.js";

export interface GmailProfile {
  emailAddress: string;
  messagesTotal?: number;
  threadsTotal?: number;
  historyId?: string;
}

export interface GmailMessageListPage {
  messages?: Array<{ id: string; threadId: string }>;
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export interface GmailHistoryMessageRef {
  id: string;
  threadId: string;
}

export interface GmailHistoryRecord {
  id?: string;
  messages?: GmailHistoryMessageRef[];
  messagesAdded?: Array<{ message: GmailHistoryMessageRef }>;
}

export interface GmailHistoryListPage {
  history?: GmailHistoryRecord[];
  nextPageToken?: string;
  historyId?: string;
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  payload?: GmailMessagePayload;
}

export interface GmailMessagePayload {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name: string; value: string }>;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailMessagePayload[];
}

export interface GmailAttachment {
  attachmentId?: string;
  data: string;
  size?: number;
}

class GmailApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly responseBody: unknown,
  ) {
    super(`Gmail API request failed (${status}): ${JSON.stringify(responseBody)}`);
  }
}

export class GmailRefreshError extends Error {
  constructor(
    public readonly status: number,
    public readonly oauthError: string | null,
  ) {
    super(`Gmail token refresh failed (${status}): ${oauthError ?? "invalid_response"}`);
  }
}

export function isGmailAuthInvalidationError(error: unknown): boolean {
  return (
    error instanceof GmailRefreshError &&
    error.status === 400 &&
    error.oauthError === "invalid_grant"
  );
}

export function isGmailNotFoundError(error: unknown): boolean {
  return error instanceof GmailApiError && error.status === 404;
}

function readGmailSecret(accountKey: string): StoredGmailCredentials {
  const stdout = execFileSync(
    "security",
    ["find-generic-password", "-s", GMAIL_KEYCHAIN_SERVICE, "-a", accountKey, "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(stdout) as StoredGmailCredentials;
}

export function writeGmailSecret(accountKey: string, credentials: StoredGmailCredentials): void {
  execFileSync(
    "security",
    [
      "add-generic-password",
      "-U",
      "-s",
      GMAIL_KEYCHAIN_SERVICE,
      "-a",
      accountKey,
      "-w",
      JSON.stringify(credentials),
    ],
    { stdio: "ignore" },
  );
}

// A Gmail worker has no durable state until its bundle succeeds. Retry the
// individual request once instead of replaying an entire page on the next poll.
const BEFORE_CONNECT = new Set(["EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const READ_INTERRUPTED = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

async function gmailRequest<T>(phase: "read" | "refresh", send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const cause = error instanceof TypeError ? error.cause : null;
      const code = cause instanceof Error && "code" in cause ? cause.code : null;
      // Do not replay a refresh POST that may already have reached Google.
      if (
        typeof code !== "string" ||
        !(BEFORE_CONNECT.has(code) || (phase === "read" && READ_INTERRUPTED.has(code)))
      ) {
        throw error;
      }
      if (attempt > 0) {
        // Worker errors cross a JSON boundary. Include only a known code, never URLs or headers.
        throw new Error(`Gmail ${phase} fetch failed after retry (${code})`, { cause: error });
      }
      // Stagger retries across accounts when the network comes back.
      await new Promise((resolve) => setTimeout(resolve, 250 + Math.random() * 500));
    }
  }
}

export class GmailClient {
  private credentials: StoredGmailCredentials;

  constructor(
    credentials: StoredGmailCredentials,
    private readonly accountKeyForSecret: string,
  ) {
    this.credentials = credentials;
  }

  static fromKeychain(accountKey: string): GmailClient {
    return new GmailClient(readGmailSecret(accountKey), accountKey);
  }

  async getProfile(): Promise<GmailProfile> {
    return this.request<GmailProfile>("/gmail/v1/users/me/profile");
  }

  async listMessages(input: {
    pageToken?: string | null;
    maxResults: number;
  }): Promise<GmailMessageListPage> {
    const params = new URLSearchParams({
      includeSpamTrash: "false",
      maxResults: String(input.maxResults),
      q: "-in:spam -in:trash",
    });
    if (input.pageToken) {
      params.set("pageToken", input.pageToken);
    }
    return this.request<GmailMessageListPage>(`/gmail/v1/users/me/messages?${params}`);
  }

  async listHistory(input: {
    startHistoryId: string;
    pageToken?: string | null;
    maxResults: number;
  }): Promise<GmailHistoryListPage> {
    const params = new URLSearchParams({
      historyTypes: "messageAdded",
      maxResults: String(input.maxResults),
      startHistoryId: input.startHistoryId,
    });
    if (input.pageToken) {
      params.set("pageToken", input.pageToken);
    }
    return this.request<GmailHistoryListPage>(`/gmail/v1/users/me/history?${params}`);
  }

  async getMessage(id: string): Promise<GmailMessage> {
    const params = new URLSearchParams({ format: "full" });
    return this.request<GmailMessage>(
      `/gmail/v1/users/me/messages/${encodeURIComponent(id)}?${params}`,
    );
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<GmailAttachment> {
    return this.request<GmailAttachment>(
      `/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(
        attachmentId,
      )}`,
    );
  }

  private async request<T>(path: string): Promise<T> {
    await this.refreshIfNeeded();
    const send = (allowRefresh: boolean) =>
      gmailRequest("read", async () => {
        const response = await fetch(`https://gmail.googleapis.com${path}`, {
          headers: { authorization: `Bearer ${this.credentials.accessToken}` },
        });
        if (allowRefresh && response.status === 401) {
          await response.body?.cancel();
          return { response, parsed: null };
        }
        return { response, parsed: await response.json() };
      });
    let result = await send(true);
    if (result.response.status === 401) {
      await this.refreshIfNeeded(true);
      result = await send(false);
    }
    const { response, parsed } = result;
    if (!response.ok) {
      throw new GmailApiError(response.status, parsed);
    }
    return parsed as T;
  }

  private async refreshIfNeeded(force = false): Promise<void> {
    if (!force && this.credentials.expiresAt - Date.now() > 60_000) {
      return;
    }
    const { config } = readGoogleOAuthClientConfigForCredentials(this.credentials);
    const response = await gmailRequest("refresh", () =>
      fetch(config.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
          refresh_token: this.credentials.refreshToken,
        }),
      }),
    );
    const parsed = (await response.json()) as Record<string, unknown>;
    if (!response.ok || typeof parsed.access_token !== "string") {
      throw new GmailRefreshError(
        response.status,
        typeof parsed.error === "string" ? parsed.error : null,
      );
    }
    this.credentials = {
      ...this.credentials,
      accessToken: parsed.access_token,
      expiresAt: Date.now() + Number(parsed.expires_in ?? 3600) * 1000,
      scope: typeof parsed.scope === "string" ? parsed.scope : this.credentials.scope,
    };
    writeGmailSecret(this.accountKeyForSecret, this.credentials);
  }
}
