export interface RealtimeCallbacks<Status> {
  onConnected?: (accountKey: string, status: Status, reconnected: boolean) => void;
  onDisconnected?: (accountKey: string, status: Status) => void;
  onStatusChange?: (accountKey: string, status: Status) => void;
}

interface RealtimeSession<Status> {
  start(): void;
  stop(): void;
  getStatus(): Status;
}

// Each provider owns session identity and transport. The supervisor keeps one
// running session per desired account and reports failures without a session.
export class RealtimeSupervisor<
  Input extends { accountKey: string },
  Status extends { accountKey: string; platform: string; state: string },
  Session extends RealtimeSession<Status>,
> {
  private readonly sessions = new Map<string, { desired: Input; session: Session }>();
  protected readonly degradedStatuses = new Map<string, Status>();

  constructor(
    private readonly config: {
      sameInput: (left: Input, right: Input) => boolean;
      createSession: (input: Input) => Session;
      degradedStatus: (status: Omit<Status, "platform">) => Status;
      onRemoved?: (accountKey: string) => void;
    },
  ) {}

  protected sessionCallbacks(accountKey: string, callbacks: RealtimeCallbacks<Status>) {
    return {
      onConnected: (status: Status, reconnected: boolean) =>
        callbacks.onConnected?.(accountKey, status, reconnected),
      onDisconnected: (status: Status) => callbacks.onDisconnected?.(accountKey, status),
      onStatusChange: (status: Status) => {
        this.degradedStatuses.delete(accountKey);
        callbacks.onStatusChange?.(accountKey, status);
      },
    };
  }

  reconcile(desiredInputs: Input[], degradedInputs?: Omit<Status, "platform">[]): void {
    const desiredByKey = new Map(desiredInputs.map((input) => [input.accountKey, input]));
    for (const [accountKey, existing] of this.sessions) {
      const desired = desiredByKey.get(accountKey);
      if (!desired || !this.config.sameInput(existing.desired, desired)) {
        existing.session.stop();
        this.sessions.delete(accountKey);
        this.config.onRemoved?.(accountKey);
      }
    }

    for (const desired of desiredInputs) {
      const existing = this.getSession(desired.accountKey);
      if (existing) {
        this.degradedStatuses.delete(desired.accountKey);
        const { state } = existing.getStatus();
        if (state === "stopped" || state === "degraded") {
          existing.start();
        }
        continue;
      }

      const session = this.config.createSession(desired);
      this.sessions.set(desired.accountKey, { desired, session });
      session.start();
    }

    this.degradedStatuses.clear();
    for (const degraded of degradedInputs ?? []) {
      this.degradedStatuses.set(degraded.accountKey, this.config.degradedStatus(degraded));
    }
  }

  stopAll(): void {
    for (const [accountKey, managed] of this.sessions) {
      managed.session.stop();
      this.config.onRemoved?.(accountKey);
    }
    this.sessions.clear();
    this.degradedStatuses.clear();
  }

  getSession(accountKey: string): Session | null {
    return this.sessions.get(accountKey)?.session ?? null;
  }

  getStatuses(): Status[] {
    return [
      ...[...this.sessions.values()].map((managed) => managed.session.getStatus()),
      ...this.degradedStatuses.values(),
    ].sort((left, right) => left.accountKey.localeCompare(right.accountKey));
  }
}
