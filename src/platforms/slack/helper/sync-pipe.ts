import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { SlackCredentials } from "../types.js";
import type { SlackHelperCommandEnvelope } from "./client.js";

type Pending = {
  resolve: (value: SlackHelperCommandEnvelope) => void;
  reject: (error: Error) => void;
};

// Two conversation families may be in flight at once. The helper replies in
// completion order and enforces a separate deadline on each Slack request.
export class SlackSyncPipe {
  private child?: ChildProcessByStdio<Writable, Readable, null>;
  oneShot = false;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;

  constructor(
    private readonly path: string,
    private readonly credentials: SlackCredentials,
  ) {}

  private start(command: string) {
    // Older v1 helpers ignore --sync, answer the first request without an ID
    // and exit. Continue with one-shot requests in that case.
    const child = spawn(this.path, [command, "--sync"], { stdio: ["pipe", "pipe", "ignore"] });
    child.once("error", (error) => this.close(error));
    child.once("close", () => {
      if (!this.oneShot) this.close(new Error("Slack sync helper exited"));
    });
    child.stdin.on("error", (error) => this.close(error));
    const lines = createInterface({ input: child.stdout });
    lines.on("error", (error) => this.close(error));
    lines.on("line", (line) => {
      let envelope: SlackHelperCommandEnvelope & { id: number };
      try {
        envelope = JSON.parse(line);
      } catch {
        this.close(new Error("Slack sync helper returned invalid JSON"));
        return;
      }
      if (
        envelope &&
        envelope.id === undefined &&
        this.nextId === 2 &&
        typeof envelope.ok === "boolean"
      ) {
        this.oneShot = true;
        envelope.id = 1;
      }
      const pending = this.pending.get(envelope?.id);
      if (!pending) {
        this.close(new Error("Unexpected Slack sync response"));
        return;
      }
      this.pending.delete(envelope.id);
      pending.resolve(envelope);
    });
    return child;
  }

  request(command: string, payload: Record<string, unknown>): Promise<SlackHelperCommandEnvelope> {
    this.signal.throwIfAborted();
    this.child ??= this.start(command);
    const child = this.child;
    const id = this.nextId++;
    const credentials = id === 1 ? this.credentials : undefined;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, command, credentials, ...payload }) + "\n");
    });
  }

  close(error = new Error("Slack sync finished")) {
    if (this.signal.aborted) return;
    this.controller.abort(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.child?.stdin.end();
    if (this.child?.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
    this.child = undefined;
  }
}
