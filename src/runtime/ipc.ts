import type { Readable } from "node:stream";

// Let the stream decoder carry partial UTF-8 characters across socket reads.
// An incomplete final line is never a complete request or response.
export function onDaemonLine(stream: Readable, receive: (line: string) => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let start = 0;
    let end = chunk.indexOf("\n");
    while (end >= 0) {
      receive(buffer + chunk.slice(start, end));
      buffer = "";
      start = end + 1;
      end = chunk.indexOf("\n", start);
    }
    buffer += chunk.slice(start);
  });
}

export type DaemonRequest =
  | { id: string; command: "ping" }
  // Keeps the connection open; the daemon then writes a DaemonEvent line whenever state the
  // UI shows has changed, so clients re-read instead of polling.
  | { id: string; command: "subscribe" }
  | { id: string; command: "health" }
  | { id: string; command: "status" }
  | { id: string; command: "doctor" }
  | { id: string; command: "telemetry-app-launched"; appVersion: string }
  | { id: string; command: "onboarding-status" }
  | { id: string; command: "onboarding-complete" }
  | {
      id: string;
      command: "onboarding-transition";
      transition: "start" | "complete";
      appVersion: string;
    }
  | {
      id: string;
      command: "onboarding-snapshot";
      refreshManagedIntegrations?: boolean;
      refreshPermissions?: boolean;
    }
  | { id: string; command: "permissions-status" }
  | { id: string; command: "sql"; query: string }
  | { id: string; command: "integrations-list" }
  | { id: string; command: "integrations-refresh" }
  | { id: string; command: "integrations-interaction-start"; sessionId?: string; ttlMs?: number }
  | { id: string; command: "integrations-interaction-end"; sessionId?: string }
  | { id: string; command: "integrations-connect"; platform: string; accountKey?: string }
  | { id: string; command: "integrations-disconnect"; platform: string; accountKey?: string }
  | { id: string; command: "integrations-remove"; platform: string; accountKey?: string }
  | { id: string; command: "integrations-enable"; platform: string; accountKey?: string }
  | { id: string; command: "integrations-disable"; platform: string; accountKey?: string }
  | {
      id: string;
      command: "attachments-list";
      messageId?: string;
      conversationId?: string;
      platform?: string;
      accountKey?: string;
      limit?: number;
    }
  | {
      id: string;
      command: "attachment-fetch";
      attachmentId: string;
      variant?: string;
      maxBytes?: number;
      allowLarge?: boolean;
      extractText?: boolean;
    }
  | {
      id: string;
      command: "attachments-search";
      query: string;
      platform?: string;
      accountKey?: string;
      conversationId?: string;
      limit?: number;
    }
  | { id: string; command: "sync-run"; source?: string }
  | { id: string; command: "sync-resume" }
  | { id: string; command: "shutdown-for-update" }
  | {
      id: string;
      command: "contacts-merge";
      primaryContactId: string;
      secondaryContactId: string;
      reason?: string;
    }
  | {
      id: string;
      command: "contacts-merge-batch";
      merges: Array<{
        primaryContactId: string;
        secondaryContactId: string;
        reason?: string | null;
      }>;
      apply: boolean;
    }
  | { id: string; command: "rebuild" }
  | { id: string; command: "reset"; source: string };

export type DaemonEventTopic = "status" | "local-access" | "skill";

/** Pushed, unrequested, on a subscribed connection. Distinguished from responses by `event`. */
export type DaemonEvent = {
  event: "changed";
  topics: DaemonEventTopic[];
};

export type DaemonResponse = {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
};
