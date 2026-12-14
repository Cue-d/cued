import { createLogger } from "../../core/logging.js";
import type { AdapterPlatform } from "../../core/types/provider.js";
import type { CuedDatabase } from "../../db/database.js";
import { DiscordRealtimeSupervisor } from "../../platforms/discord/realtime/session.js";
import { LinkedInRealtimeSupervisor } from "../../platforms/linkedin/realtime/session.js";
import { SignalRealtimeSupervisor } from "../../platforms/signal/realtime/session.js";
import { SlackRealtimeSupervisor } from "../../platforms/slack/realtime/session.js";
import { WhatsAppRealtimeSupervisor } from "../../platforms/whatsapp/realtime/session.js";
import { queueNativeTriggeredSync } from "./native-watchers.js";
import type { createRealtimeIngest } from "./realtime-ingest.js";
import {
  blockDiscordIntegration,
  collectDesiredDiscordSessions,
  collectDesiredLinkedInSessions,
  collectDesiredSignalSessions,
  collectDesiredSlackSessions,
  collectDesiredWhatsAppSessions,
} from "./realtime-sessions.js";
import { now } from "./settings.js";
import type { AutoSyncPacing } from "./sync-pacing.js";

type RealtimeIngestHandlers = ReturnType<typeof createRealtimeIngest>;

/** What the realtime supervisors read from the daemon that runs them. */
export type RealtimeSupervisorsDeps = {
  db: CuedDatabase;
  schedulers: { wakeIngest: (delayMs?: number) => void };
  autoSyncPacing: AutoSyncPacing;
  shouldRunRealtimePlatform: (platform: AdapterPlatform) => boolean;
  signalReconnectSyncCooldownMs: number;
  handleSlackRealtimeEvent: RealtimeIngestHandlers["handleSlackRealtimeEvent"];
  handleDiscordRealtimeEvent: RealtimeIngestHandlers["handleDiscordRealtimeEvent"];
  ingestLinkedInRealtimeEnvelope: RealtimeIngestHandlers["ingestLinkedInRealtimeEnvelope"];
  ingestSignalRealtimeMessages: RealtimeIngestHandlers["ingestSignalRealtimeMessages"];
  handleWhatsAppRealtimeEvent: RealtimeIngestHandlers["handleWhatsAppRealtimeEvent"];
};

/**
 * The Discord, Slack, LinkedIn, Signal and WhatsApp realtime supervisors, and the reconcile
 * loops that start and stop their sessions to match the authenticated integrations.
 */
export function createRealtimeSupervisors(deps: RealtimeSupervisorsDeps) {
  const {
    db,
    schedulers,
    autoSyncPacing,
    shouldRunRealtimePlatform,
    signalReconnectSyncCooldownMs,
    handleSlackRealtimeEvent,
    handleDiscordRealtimeEvent,
    ingestLinkedInRealtimeEnvelope,
    ingestSignalRealtimeMessages,
    handleWhatsAppRealtimeEvent,
  } = deps;
  const lastSignalReconnectSyncQueuedAt = new Map<string, number>();
  const suppressNextSignalReconnectSync = new Set<string>();

  function queueReconnectSync(platform: AdapterPlatform, accountKey: string) {
    queueNativeTriggeredSync(
      db,
      platform,
      accountKey,
      `${platform}_realtime_reconnected`,
      schedulers.wakeIngest,
    );
  }

  const runSignalSyncExclusively = async <T>(
    accountKey: string,
    task: () => Promise<T>,
  ): Promise<T> => {
    const activeSession = signalRealtime.getSession(accountKey);
    if (!activeSession) {
      return await task();
    }

    suppressNextSignalReconnectSync.add(accountKey);
    await signalRealtime.stopSession(accountKey);

    try {
      return await task();
    } finally {
      reconcileRealtime.signal();
    }
  };

  const discordRealtime = new DiscordRealtimeSupervisor({
    onEvent: (accountKey, event) => {
      autoSyncPacing.reset(`discord:${accountKey}`);
      void handleDiscordRealtimeEvent(accountKey, event);
    },
    onAuthInvalidated: (accountKey, _status, reason) => {
      blockDiscordIntegration(db, accountKey, reason);
      reconcileRealtime.discord();
    },
    onConnected: (accountKey, _status, reconnected) => {
      if (reconnected) queueReconnectSync("discord", accountKey);
    },
  });
  const slackRealtime = new SlackRealtimeSupervisor({
    onEvent: (accountKey, event) => {
      autoSyncPacing.reset(`slack:${accountKey}`);
      void handleSlackRealtimeEvent(accountKey, event);
    },
    onConnected: (accountKey, _status, reconnected) => {
      if (reconnected) queueReconnectSync("slack", accountKey);
    },
  });
  const linkedInRealtime = new LinkedInRealtimeSupervisor({
    onEvent: (accountKey, event, userEntityUrn) => {
      autoSyncPacing.reset(`linkedin:${accountKey}`);
      void ingestLinkedInRealtimeEnvelope(accountKey, event, userEntityUrn);
    },
    onConnected: (accountKey, _status, reconnected) => {
      if (reconnected) queueReconnectSync("linkedin", accountKey);
    },
  });
  const signalRealtime = new SignalRealtimeSupervisor({
    onMessage: (accountKey, message) => {
      autoSyncPacing.reset(`signal:${accountKey}`);
      void ingestSignalRealtimeMessages(accountKey, [message]);
    },
    onConnected: (accountKey, _status, reconnected) => {
      if (!reconnected) {
        return;
      }
      if (suppressNextSignalReconnectSync.has(accountKey)) {
        suppressNextSignalReconnectSync.delete(accountKey);
        return;
      }
      const queuedAt = now();
      const lastQueuedAt = lastSignalReconnectSyncQueuedAt.get(accountKey) ?? 0;
      if (queuedAt - lastQueuedAt < signalReconnectSyncCooldownMs) {
        return;
      }
      lastSignalReconnectSyncQueuedAt.set(accountKey, queuedAt);
      queueReconnectSync("signal", accountKey);
    },
  });
  const whatsAppRealtime = new WhatsAppRealtimeSupervisor({
    recoverMissingSession: (): Promise<void> | undefined => reconcileRealtime.whatsapp(),
    onEvent: (accountKey, event) => {
      autoSyncPacing.reset(`whatsapp:${accountKey}`);
      void handleWhatsAppRealtimeEvent(accountKey, event);
    },
    onConnected: (accountKey, _status, reconnected) => {
      if (reconnected) queueReconnectSync("whatsapp", accountKey);
    },
  });

  // Each platform runs independently. Overlapping requests share the active pass
  // (WhatsApp recovery awaits it) and queue one fresh read after it settles.
  function createReconciler<Desired, Degraded>(
    platform: AdapterPlatform,
    supervisor: {
      stopAll(): void;
      reconcile: (desired: Desired[], degraded: Degraded[]) => void;
    },
    collect: (db: CuedDatabase) => Promise<{ desired: Desired[]; degraded: Degraded[] }>,
  ) {
    const logger = createLogger(platform);
    let active: Promise<void> | undefined;
    let queued = false;

    async function reconcile() {
      const { desired, degraded } = await collect(db);
      // Shutdown can stop the sessions while a helper is still responding.
      if (shouldRunRealtimePlatform(platform)) supervisor.reconcile(desired, degraded);
    }

    return function request(): Promise<void> | undefined {
      if (!shouldRunRealtimePlatform(platform)) {
        supervisor.stopAll();
        return;
      }
      if (active) {
        queued = true;
        return active;
      }
      active = reconcile()
        .catch((error) => logger.warn("realtime reconcile failed", error))
        .finally(() => {
          active = undefined;
          if (queued) {
            queued = false;
            request();
          }
        });
      return active;
    };
  }

  const reconcileRealtime = {
    discord: createReconciler("discord", discordRealtime, collectDesiredDiscordSessions),
    slack: createReconciler("slack", slackRealtime, collectDesiredSlackSessions),
    linkedin: createReconciler("linkedin", linkedInRealtime, collectDesiredLinkedInSessions),
    signal: createReconciler("signal", signalRealtime, collectDesiredSignalSessions),
    whatsapp: createReconciler("whatsapp", whatsAppRealtime, collectDesiredWhatsAppSessions),
  };

  return {
    discordRealtime,
    slackRealtime,
    linkedInRealtime,
    signalRealtime,
    whatsAppRealtime,
    reconcileRealtime,
    requestAllRealtimeReconciles() {
      for (const request of Object.values(reconcileRealtime)) request();
    },
    runSignalSyncExclusively,
  };
}
