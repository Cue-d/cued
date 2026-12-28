import type { CuedDatabase } from "../db/database.js";
import { buildTelemetryEnvelope, isTelemetryEnabled, sendTelemetryEnvelope } from "./client.js";
import type { TelemetryEnvelope, TelemetryEventName, TelemetryProperties } from "./events.js";

const MAX_PENDING_EVENTS = 128;
const SAMPLE_INTERVAL_MS = 60 * 60_000;
const MAX_SAMPLE_KEYS = 256;
const SAMPLED_EVENTS = new Set<TelemetryEventName>([
  "sync_started",
  "sync_completed",
  "sync_failed",
  "helper_started",
  "helper_failed",
]);
const DRAIN_DELAY_MS = 250;
const SHUTDOWN_TIMEOUT_MS = 500;

/** Daemon-only best-effort delivery. Short-lived CLI commands retain awaited sends. */
export class DaemonTelemetryQueue {
  private readonly sampledAt = new Map<string, number>();
  private readonly pending: TelemetryEnvelope[] = [];
  private readonly abort = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private draining: Promise<void> | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;

  constructor(
    private readonly db: CuedDatabase,
    private readonly options: { fetchImpl?: typeof fetch } = {},
  ) {}

  enqueue(event: TelemetryEventName, properties: TelemetryProperties = {}): void {
    try {
      if (
        this.closed ||
        this.pending.length + Number(this.draining !== null) >= MAX_PENDING_EVENTS ||
        !isTelemetryEnabled(this.db)
      ) {
        return;
      }
      // Only sanitized envelopes are retained; no caller objects, database handles per event,
      // durable spool, or retry backlog. Overload drops newest events.
      const envelope = buildTelemetryEnvelope(this.db, event, properties);
      if (this.isRepeat(envelope)) return;
      this.pending.push(envelope);
      this.scheduleDrain();
    } catch {
      // Diagnostics must not interrupt ingestion, including during DB contention.
    }
  }

  // Limit chatter independently of the request queue. Never key on account or run IDs.
  private isRepeat({ event_name, properties }: TelemetryEnvelope): boolean {
    if (!SAMPLED_EVENTS.has(event_name) || !properties.platform) return false;
    const key = JSON.stringify([event_name, properties.platform, properties.fingerprint]);
    const now = performance.now();
    const last = this.sampledAt.get(key);
    if (last !== undefined && now - last < SAMPLE_INTERVAL_MS) return true;
    this.sampledAt.delete(key);
    if (this.sampledAt.size >= MAX_SAMPLE_KEYS) {
      const oldest = this.sampledAt.keys().next().value;
      if (oldest !== undefined) this.sampledAt.delete(oldest);
    }
    this.sampledAt.set(key, now);
    return false;
  }

  private scheduleDrain(): void {
    if (this.closed || this.timer || this.draining || this.pending.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, DRAIN_DELAY_MS);
    this.timer.unref();
  }

  close(): Promise<void> {
    this.closing ??= this.finish();
    return this.closing;
  }

  private async finish(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    let deadline: NodeJS.Timeout | undefined;
    await Promise.race([
      this.drain(),
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(deadline);
    this.pending.length = 0;
    this.abort.abort();
  }

  private drain(): Promise<void> {
    if (!this.draining) {
      this.draining = this.deliver().finally(() => {
        this.draining = null;
        this.scheduleDrain();
      });
    }
    return this.draining;
  }

  private async deliver(): Promise<void> {
    while (this.pending.length > 0 && !this.abort.signal.aborted) {
      const envelope = this.pending.shift()!;
      try {
        // Honor opt-out changes made while events were queued.
        if (!isTelemetryEnabled(this.db)) {
          this.pending.length = 0;
          this.sampledAt.clear();
          return;
        }
        // Keep the existing single-envelope endpoint contract. One request in flight,
        // no retries; scheduling is coalesced without inventing a batch API.
        await sendTelemetryEnvelope(envelope, {
          ...this.options,
          signal: this.abort.signal,
        });
      } catch {
        // Drop failed events. A diagnostic endpoint outage must not create retry work.
      }
    }
  }
}
