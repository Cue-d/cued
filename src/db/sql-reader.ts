import { type ChildProcess, fork } from "node:child_process";

type Result = { ok: true; result: unknown[] } | { ok: false; error: string };

// Two independent read connections keep a second agent responsive during a slow query.
// Reuse each briefly so a sequence of short reads only opens the encrypted file once.
export class SqlReader {
  private readonly readers = new Set<ChildProcess>();
  private readonly idle = new Map<ChildProcess, NodeJS.Timeout>();
  private closed = false;

  constructor(
    private readonly dbPath: string,
    private readonly timeoutMs = 30_000,
  ) {}

  private stop(child: ChildProcess) {
    const idleTimer = this.idle.get(child);
    clearTimeout(idleTimer);
    this.idle.delete(child);
    if (!this.readers.delete(child) || child.exitCode !== null || child.signalCode) return;
    if (idleTimer && child.connected) child.disconnect();
    else child.kill("SIGKILL");
  }

  close() {
    this.closed = true;
    for (const child of this.readers) this.stop(child);
  }

  private acquire() {
    if (this.closed) throw new Error("SQL reader closed");
    const available = this.idle.keys().next().value;
    if (available) {
      clearTimeout(this.idle.get(available));
      this.idle.delete(available);
      return available;
    }
    if (this.readers.size >= 2) throw new Error("Both SQL readers are busy. Retry shortly.");
    const source = import.meta.url.endsWith(".ts");
    const child = fork(
      new URL(source ? "./sql-reader-process.ts" : "./sql-reader-process.js", import.meta.url),
      [this.dbPath],
      {
        execArgv: source ? ["--import", "tsx"] : [],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    this.readers.add(child);
    child.on("error", () => this.stop(child));
    child.once("exit", () => this.stop(child));
    return child;
  }

  async query(query: string, signal: AbortSignal): Promise<unknown[]> {
    signal.throwIfAborted();
    const child = this.acquire();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        child.off("message", receive);
        child.off("exit", exit);
        child.off("error", fail);
      };
      const fail = (error: Error) => {
        cleanup();
        this.stop(child);
        reject(error);
      };
      const exit = () => fail(new Error("SQL reader exited before returning a result"));
      const abort = () => fail(new Error("SQL client disconnected"));
      const timer = setTimeout(() => fail(new Error("SQL time limit exceeded")), this.timeoutMs);
      const receive = (message: Result) => {
        cleanup();
        if (this.readers.has(child))
          this.idle.set(child, setTimeout(() => this.stop(child), 15_000).unref());
        if (message.ok) resolve(message.result);
        else reject(new Error(message.error));
      };
      child.once("exit", exit);
      child.once("error", fail);
      child.once("message", receive);
      signal.addEventListener("abort", abort, { once: true });
      try {
        child.send(query);
      } catch (error) {
        fail(error as Error);
      }
    });
  }
}
