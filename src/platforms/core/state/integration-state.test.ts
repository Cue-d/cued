import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveHostOS } from "../../../core/platform-capabilities.js";
import { CuedDatabase } from "../../../db/database.js";
import { openSqliteDatabase } from "../../../db/sqlite.js";
import {
  buildDiscordContactEvent,
  buildDiscordConversationEvent,
} from "../../discord/sync/events.js";
import { importLinkedInStoredAuth } from "../../linkedin/auth/keychain-import.js";
import { storeSlackSession } from "../../slack/auth/session-store.js";
import { startQrNativeAuthSession } from "../auth/qr-native.js";
import { refreshLocalIntegrationStates } from "./local-refresh.js";
import {
  completeAuthSession,
  invalidateIntegrationAuth,
  markAuthSessionInProgress,
  removeIntegration,
  requestIntegrationAccess,
  setIntegrationEnabled,
} from "./mutations.js";
import {
  refreshManagedHelperIntegrationStates,
  refreshManagedIntegrationStates,
} from "./refresh.js";
import {
  buildIntegrationStatus,
  getAuthSessionSummary,
  getIntegrationSummary,
  listIntegrationStates,
  reconcileAbandonedAuthSessions,
} from "./status.js";

describe("integration state management", () => {
  const tempDirs: string[] = [];
  const originalPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = originalPath;
    delete process.env.CUED_CONTACTS_NATIVE_BINARY;
    delete process.env.CUED_IMESSAGE_DB_PATH;
    delete process.env.CUED_SIGNAL_DIR;
    delete process.env.CUED_SLACK_APP_BINARY;
    delete process.env.CUED_SLACK_HELPER_BINARY;
    delete process.env.CUED_AUTH_NATIVE_BINARY;
    delete process.env.CUED_APP_PATH;
    delete process.env.CUED_WHATSAPP_HELPER_BINARY;
    delete process.env.CUED_GOOGLE_OAUTH_CLIENT_FILE;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createDb(): CuedDatabase {
    const dir = createTempDir("cued-integrations-db-");
    const db = new CuedDatabase(join(dir, "local.db"));
    db.migrate();
    return db;
  }

  type RawSql = {
    prepare(sql: string): {
      run(...params: unknown[]): unknown;
      get(...params: unknown[]): unknown;
    };
  };

  function rawSql(db: CuedDatabase): RawSql {
    return (db as unknown as { sqlite: RawSql }).sqlite;
  }

  function createPackagedSignalHelper(version = "0.12.9"): string {
    process.env.CUED_SIGNAL_DIR = createTempDir("cued-signal-config-");
    const appPath = join(createTempDir("cued-app-"), "Cued.app");
    const helperPath = join(
      appPath,
      "Contents",
      "Resources",
      "helpers",
      "signal-cli",
      "cued-signal-cli",
    );
    mkdirSync(join(helperPath, ".."), { recursive: true });
    writeFileSync(helperPath, `#!/bin/sh\necho "signal-cli ${version}"\n`);
    chmodSync(helperPath, 0o755);
    return appPath;
  }

  function createSlackHelper(version = "0.1.0"): string {
    const helperPath = join(createTempDir("cued-slack-helper-bin-"), "cued-slack-helper");
    writeFileSync(
      helperPath,
      `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '{"version":"${version}","protocolVersion":1}'
  exit 0
fi
if [ "$1" = "status" ]; then
  echo '{"helperVersion":"${version}","protocolVersion":1}'
  exit 0
fi
exit 1
`,
    );
    chmodSync(helperPath, 0o755);
    return helperPath;
  }

  function createWhatsAppHelper(
    input: { authenticated?: boolean; accountJid?: string | null } = {},
  ): string {
    const helperPath = join(createTempDir("cued-whatsapp-helper-bin-"), "cued-whatsapp-helper");
    const authenticated = input.authenticated === true;
    const accountJid =
      input.accountJid === undefined
        ? authenticated
          ? "15551234567@s.whatsapp.net"
          : null
        : input.accountJid;
    const pushName = authenticated && accountJid ? "Avery" : null;
    writeFileSync(
      helperPath,
      `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '{"version":"0.1.0"}'
  exit 0
fi
if [ "$1" = "status" ]; then
  echo '{"authenticated":${authenticated ? "true" : "false"},"accountJid":${JSON.stringify(accountJid)},"pushName":${JSON.stringify(pushName)},"helperVersion":"0.1.0"}'
  exit 0
fi
exit 1
`,
    );
    chmodSync(helperPath, 0o755);
    return helperPath;
  }

  function createSecurityTool(
    secretByServiceAndAccount: Record<string, Record<string, unknown>>,
  ): string {
    const binDir = createTempDir("cued-security-bin-");
    const securityPath = join(binDir, "security");
    writeFileSync(
      securityPath,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const entries = ${JSON.stringify(secretByServiceAndAccount)};
if (args[0] === "find-generic-password" && args[1] === "-s" && args[3] === "-a" && args[5] === "-w") {
  const service = args[2];
  const account = args[4];
  const entry = entries[\`\${service}:\${account}\`];
  if (!entry) process.exit(44);
  process.stdout.write(JSON.stringify(entry));
  process.exit(0);
}
if (args[0] === "add-generic-password") {
  process.exit(0);
}
if (args[0] === "delete-generic-password") {
  process.exit(0);
}
process.exit(44);
`,
    );
    chmodSync(securityPath, 0o755);
    return binDir;
  }

  function installSecurityTool(
    secretByServiceAndAccount: Record<string, Record<string, unknown>>,
  ): void {
    process.env.PATH = `${createSecurityTool(secretByServiceAndAccount)}:${originalPath ?? ""}`;
  }

  function installLocalSources() {
    const nativeBinaryDir = createTempDir("cued-native-binary-");
    const nativeBinaryPath = join(nativeBinaryDir, "CuedNative");
    writeFileSync(
      nativeBinaryPath,
      '#!/bin/sh\nif [ "$1" = "contacts" ] && [ "$2" = "status" ]; then\n  echo \'{"status":"authorized"}\'\n  exit 0\nfi\nexit 1\n',
    );
    chmodSync(nativeBinaryPath, 0o755);

    process.env.CUED_CONTACTS_NATIVE_BINARY = nativeBinaryPath;
    process.env.CUED_IMESSAGE_DB_PATH = join(createTempDir("cued-imessage-"), "missing.db");
  }

  it("refreshes local and helper states without scanning message history", async () => {
    installSecurityTool({});
    installLocalSources();
    process.env.CUED_SLACK_APP_BINARY = join(createTempDir("cued-no-slack-app-"), "Slack");
    process.env.CUED_APP_PATH = createPackagedSignalHelper();
    process.env.CUED_WHATSAPP_HELPER_BINARY = join(
      createTempDir("cued-no-whatsapp-helper-"),
      "cued-whatsapp-helper",
    );

    const db = createDb();
    const historicalStats = vi.spyOn(db, "getIntegrationProjectionStats");
    const latestRun = vi.spyOn(db, "getLatestFinishedSyncRun");
    const { integrations, refreshed } = await refreshManagedIntegrationStates(db);
    expect(refreshed).toBe(4);
    expect(getIntegrationSummary(db, "contacts", "local").authState).toBe("authorized");
    expect(historicalStats).not.toHaveBeenCalled();
    expect(latestRun).not.toHaveBeenCalled();
    expect(integrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "contacts",
          accountKey: "local",
          authState: "authorized",
        }),
        expect.objectContaining({
          platform: "imessage",
          accountKey: "local",
          authState: "missing",
        }),
        expect.objectContaining({
          platform: "signal",
          accountKey: "default",
          authState: "outdated",
        }),
        expect.objectContaining({
          platform: "whatsapp",
          accountKey: "default",
          authState: "blocked",
        }),
      ]),
    );
    const { setupIntegrations } = buildIntegrationStatus(db);
    expect(
      setupIntegrations.find((row) => row.platform === "contacts")?.capability.availability,
    ).toBe(resolveHostOS() === "macos" ? "available" : "unsupported");
    expect(
      setupIntegrations.find((row) => row.platform === "linkedin")?.capability.availability,
    ).toBe("available");
    expect(setupIntegrations.find((row) => row.platform === "signal")?.metadata).toMatchObject({
      authManagedBy: "signal-helper-runtime",
    });
    db.close();
  });

  it("moves a temporary Slack sign-in to the workspace key and supports reconnection", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "slack");
    expect(requested.integration).toMatchObject({
      authState: "requested",
      accountKey: "default",
      runtimeKind: "chromium",
      metadata: { authManagedBy: "chromium-runtime" },
    });
    expect(requested.authSession).toMatchObject({ state: "requested", platform: "slack" });
    const running = markAuthSessionInProgress(db, requested.authSession.id, 12345);
    expect(running.state).toBe("in_progress");
    expect(getAuthSessionSummary(db, requested.authSession.id)?.nativePid).toBe(12345);

    const result = {
      state: "authenticated" as const,
      keychainService: "so.cued.desktop.auth.slack",
      keychainAccount: "T123",
      resultSummary: { teamId: "T123", teamName: "Acme" },
    };
    const completed = completeAuthSession(db, requested.authSession.id, result);
    expect(completed.integration).toMatchObject({
      authState: "authenticated",
      accountKey: "T123",
      displayName: "Acme",
    });
    expect(completed.authSession).toMatchObject({
      keychainService: result.keychainService,
      accountKey: "T123",
    });
    expect(db.getIntegrationState("slack", "default")).toBeNull();
    expect(setIntegrationEnabled(db, "slack", "T123", false).enabled).toBe(false);
    expect(removeIntegration(db, "slack", "T123").accountKey).toBe("T123");
    const again = requestIntegrationAccess(db, "slack");
    expect(again.integration.accountKey).toBe("default");
    expect(completeAuthSession(db, again.authSession.id, result).integration?.accountKey).toBe(
      "T123",
    );
    expect(listIntegrationStates(db)).toContainEqual(
      expect.objectContaining({
        platform: "slack",
        accountKey: "T123",
        authState: "authenticated",
        enabled: true,
      }),
    );
    db.close();
  });

  it("prefers live local permissions over stale setup integration rows", () => {
    installLocalSources();

    const db = createDb();
    db.upsertIntegrationState({
      platform: "contacts",
      accountKey: "local",
      displayName: "Contacts.app",
      authState: "not_determined",
      enabled: true,
      connectionKind: "native",
      syncCapable: false,
      launchStrategy: "system-settings",
      launchTarget: "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
      importedFrom: "local-system",
      metadata: {
        runtimeKind: "native",
        supportedByDaemon: true,
      },
    });

    const { setupIntegrations } = buildIntegrationStatus(db);
    expect(setupIntegrations).toContainEqual(
      expect.objectContaining({
        platform: "contacts",
        authState: "authorized",
        syncCapable: true,
      }),
    );
    expect(setupIntegrations).toContainEqual(
      expect.objectContaining({ platform: "imessage", authState: "missing" }),
    );

    db.close();
  });

  it("can build setup status without live local permission probes", () => {
    const db = createDb();

    expect(
      buildIntegrationStatus(db, {
        includeLiveLocalIntegrations: false,
      }).setupIntegrations.map((integration) => ({
        platform: integration.platform,
        authState: integration.authState,
      })),
    ).toEqual([
      { platform: "contacts", authState: "unknown" },
      { platform: "imessage", authState: "unknown" },
      { platform: "slack", authState: "missing" },
      { platform: "discord", authState: "missing" },
      { platform: "gmail", authState: "missing" },
      { platform: "linkedin", authState: "missing" },
      { platform: "whatsapp", authState: "missing" },
      { platform: "signal", authState: "missing" },
    ]);

    db.close();
  });

  it.each([
    "missing",
    "invalid",
  ])("blocks Gmail setup with %s OAuth client configuration", (state) => {
    const path = join(createTempDir("cued-google-oauth-"), "client.json");
    if (state === "invalid") writeFileSync(path, JSON.stringify({ installed: { client_id: "" } }));
    process.env.CUED_GOOGLE_OAUTH_CLIENT_FILE = path;
    const db = createDb();
    const { setupIntegrations } = buildIntegrationStatus(db, {
      includeLiveLocalIntegrations: false,
    });
    expect(setupIntegrations.find((row) => row.platform === "gmail")?.capability).toMatchObject({
      availability: "requires_helper",
      reason: "Google OAuth client is not configured",
    });
    db.close();
  });

  it("clears discord blocked metadata after successful reauthentication", () => {
    const db = createDb();

    const requested = requestIntegrationAccess(db, "discord");
    expect(requested.integration).toMatchObject({
      platform: "discord",
      runtimeKind: "chromium",
      launchTarget: "https://discord.com/login",
    });
    db.upsertIntegrationState({
      platform: "discord",
      accountKey: requested.integration.accountKey,
      displayName: requested.integration.displayName,
      authState: "blocked",
      enabled: true,
      connectionKind: requested.integration.connectionKind,
      syncCapable: false,
      launchStrategy: requested.integration.launchStrategy,
      launchTarget: requested.integration.launchTarget,
      importedFrom: requested.integration.importedFrom,
      artifactPaths: requested.integration.artifactPaths,
      metadata: {
        ...(requested.integration.metadata ?? {}),
        blockedAt: 123,
        blockedReason: "discord_auth_invalidated",
        lastAuthError: "Discord API GET /users/@me failed (401)",
      },
    });

    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "authenticated",
      keychainService: "so.cued.desktop.auth.discord",
      keychainAccount: "default",
      resultSummary: {
        provider: "discord",
        userId: "123",
        username: "the0t",
        displayName: "avery",
      },
    });

    expect(completed.integration?.authState).toBe("authenticated");
    expect(completed.integration?.metadata).toEqual(
      expect.objectContaining({
        blockedAt: null,
        blockedReason: null,
        lastAuthError: null,
      }),
    );

    db.close();
  });

  it.each([
    "linkedin",
    "slack",
    "gmail",
  ] as const)("invalidated %s stops scheduled sync until reconnect", (platform) => {
    const db = createDb();
    db.upsertIntegrationState({
      platform,
      accountKey: "default",
      displayName: platform,
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {
        authenticatedAt: 123,
        keychainService: `so.cued.desktop.auth.${platform}`,
        keychainAccount: "default",
      },
    });

    const invalidated = invalidateIntegrationAuth(db, platform, "default", {
      errorSummary: "Authentication failed: 302 Found",
      reason: `${platform}_auth_invalidated`,
    });

    expect(invalidated).toMatchObject({
      authState: "needs_auth",
      enabled: true,
      syncCapable: false,
      metadata: expect.objectContaining({
        authenticatedAt: null,
        lastAuthError: "Authentication failed: 302 Found",
        authInvalidationReason: `${platform}_auth_invalidated`,
      }),
    });
    expect(db.listEnabledSyncTargets()).not.toContainEqual({
      platform,
      account_key: "default",
    });

    const requested = requestIntegrationAccess(db, platform, "default");
    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "authenticated",
      keychainService: `so.cued.desktop.auth.${platform}`,
      keychainAccount: "default",
      resultSummary: { provider: platform },
    });
    expect(completed.integration?.metadata).toEqual(
      expect.objectContaining({
        authInvalidatedAt: null,
        authInvalidationReason: null,
        lastAuthError: null,
      }),
    );

    db.close();
  });

  it("keeps invalidated LinkedIn auth paused across refresh until authentication completes", async () => {
    installSecurityTool({
      "so.cued.desktop.auth.linkedin:default": {
        cookies: [
          { name: "li_at", value: "rejected-token" },
          { name: "JSESSIONID", value: '"ajax:123"' },
        ],
      },
    });
    const db = createDb();
    db.upsertIntegrationState({
      platform: "linkedin",
      accountKey: "default",
      displayName: "LinkedIn",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {
        authenticatedAt: 123,
        keychainService: "so.cued.desktop.auth.linkedin",
        keychainAccount: "default",
      },
    });

    const invalidated = invalidateIntegrationAuth(db, "linkedin", "default", {
      errorSummary: "Authentication failed: 302 Found",
      reason: "linkedin_auth_invalidated",
    });

    expect(invalidated).toMatchObject({
      authState: "needs_auth",
      enabled: true,
      syncCapable: false,
      metadata: expect.objectContaining({
        authenticatedAt: null,
        lastAuthError: "Authentication failed: 302 Found",
        authInvalidationReason: "linkedin_auth_invalidated",
      }),
    });
    expect(db.listEnabledSyncTargets()).not.toContainEqual({
      platform: "linkedin",
      account_key: "default",
    });

    expect(importLinkedInStoredAuth(db)).toEqual([]);
    expect(importLinkedInStoredAuth(db, { reviveUserRemoved: true })).toEqual([]);
    await refreshManagedIntegrationStates(db);
    expect(db.getIntegrationState("linkedin", "default")).toMatchObject({
      auth_state: "needs_auth",
      sync_capable: 0,
    });
    expect(db.listEnabledSyncTargets()).not.toContainEqual({
      platform: "linkedin",
      account_key: "default",
    });

    const requested = requestIntegrationAccess(db, "linkedin", "default");
    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "authenticated",
      keychainService: "so.cued.desktop.auth.linkedin",
      keychainAccount: "default",
      resultSummary: { provider: "linkedin" },
    });
    expect(completed.integration?.metadata).toEqual(
      expect.objectContaining({
        authInvalidatedAt: null,
        authInvalidationReason: null,
        lastAuthError: null,
      }),
    );

    db.close();
  });

  it("includes projection stats in integration status", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "discord");
    const currentUser = {
      id: "u-self",
      username: "avery",
      global_name: "Avery",
    };

    db.insertRawEvents([
      buildDiscordContactEvent({
        accountKey: requested.integration.accountKey,
        observedAt: 1_710_000_000_000,
        user: {
          id: "u-peer",
          username: "ava",
          global_name: "Ava",
        },
      }),
      buildDiscordConversationEvent({
        accountKey: requested.integration.accountKey,
        observedAt: 1_710_000_000_000,
        channel: {
          id: "dm-1",
          type: 1,
          recipients: [
            {
              id: "u-peer",
              username: "ava",
              global_name: "Ava",
            },
          ],
          last_message_id: "100",
        },
        currentUser,
      }),
    ]);

    const integration = buildIntegrationStatus(db).integrations.find(
      (entry) => entry.platform === "discord",
    );

    expect(integration?.projectionStats).toEqual({
      rawEvents: 2,
      rawEventsBySchema: {
        "contact.observed@1": 1,
        "conversation.observed@1": 1,
      },
      projectedContacts: 0,
      projectedConversations: 0,
      projectedMessages: 0,
    });

    db.close();
  });

  it("includes latest sync diagnostics in integration status", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "discord");

    const runId = db.queueSyncRun({
      platform: "discord",
      accountKey: requested.integration.accountKey,
      runType: "sync",
      trigger: "test",
    });
    const claimed = db.claimNextQueuedRun(["sync"], "ingesting");
    expect(claimed?.id).toBe(runId);
    db.finishRun(runId, {
      diagnostics: {
        discordHydration: {
          selectedChannelCount: 100,
          attemptedChannelCount: 78,
          completedChannelCount: 77,
          messageLimitPerChannel: 50,
          partial: true,
          breakChannelId: "dm-break",
          error: "Discord API rate limited",
          rateLimited: true,
        },
      },
    });

    const integration = buildIntegrationStatus(db).integrations.find(
      (entry) => entry.platform === "discord",
    );

    expect(integration?.latestSyncDiagnostics).toEqual({
      status: "completed",
      finishedAt: expect.any(Number),
      diagnostics: {
        discordHydration: {
          selectedChannelCount: 100,
          attemptedChannelCount: 78,
          completedChannelCount: 77,
          messageLimitPerChannel: 50,
          partial: true,
          breakChannelId: "dm-break",
          error: "Discord API rate limited",
          rateLimited: true,
        },
      },
    });

    db.close();
  });

  it("ignores legacy persisted integrations for unknown platforms", () => {
    const db = createDb();
    const sqlite = openSqliteDatabase(db.dbPath);
    sqlite
      .prepare(
        `INSERT INTO integration_states (
          id,
          platform,
          account_key,
          display_name,
          auth_state,
          enabled,
          connection_kind,
          sync_capable,
          launch_strategy,
          launch_target,
          imported_from,
          artifact_paths_json,
          metadata_json,
          last_seen_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "legacy-telegram",
        "telegram",
        "default",
        "Telegram",
        "failed",
        1,
        "browser-session",
        0,
        "chromium-auth",
        "https://web.telegram.org/",
        "legacy",
        null,
        null,
        1,
        1,
        1,
      );
    sqlite.close();

    expect(() => buildIntegrationStatus(db)).not.toThrow();
    expect(
      listIntegrationStates(db).some((integration) => String(integration.platform) === "telegram"),
    ).toBe(false);

    db.close();
  });

  it("refreshes only local integrations when using the local refresh path", () => {
    installLocalSources();
    process.env.CUED_APP_PATH = createPackagedSignalHelper();
    process.env.CUED_WHATSAPP_HELPER_BINARY = join(
      createTempDir("cued-no-whatsapp-helper-"),
      "cued-whatsapp-helper",
    );

    const db = createDb();

    refreshLocalIntegrationStates(db);
    const persisted = listIntegrationStates(db);
    expect(persisted).toHaveLength(2);
    expect(persisted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ platform: "contacts", authState: "authorized" }),
        expect.objectContaining({ platform: "imessage", authState: "missing" }),
      ]),
    );

    db.close();
  });

  it("repairs stale linkedin sync capability on refresh", async () => {
    installSecurityTool({});
    process.env.CUED_SLACK_APP_BINARY = join(createTempDir("cued-no-slack-app-"), "Slack");

    const db = createDb();
    db.upsertIntegrationState({
      platform: "linkedin",
      accountKey: "default",
      displayName: "LinkedIn",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: false,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {
        supportedByDaemon: false,
      },
    });

    await refreshManagedIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "linkedin",
          accountKey: "default",
          authState: "authenticated",
          syncCapable: true,
          metadata: expect.objectContaining({
            supportedByDaemon: true,
          }),
        }),
      ]),
    );
    db.close();
  });

  it("uses synced LinkedIn source account name for connected account display", () => {
    const db = createDb();
    db.upsertIntegrationState({
      platform: "linkedin",
      accountKey: "default",
      displayName: "LinkedIn",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {},
    });
    db.upsertSourceAccount({
      platform: "linkedin",
      accountKey: "default",
      displayName: "Avery Example",
    });

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "linkedin",
          accountKey: "default",
          displayName: "Avery Example",
        }),
      ]),
    );
    db.close();
  });

  it("imports stored LinkedIn auth into a fresh database on refresh", async () => {
    installSecurityTool({
      "so.cued.desktop.auth.linkedin:default": {
        cookies: [
          { name: "li_at", value: "li_at-token" },
          { name: "JSESSIONID", value: '"ajax:123"' },
        ],
        pageInstance: "urn:li:page:messaging;test",
        xLiTrack: "{}",
        realtimeQueryMap: "{}",
        realtimeRecipeMap: "{}",
        savedAt: 1234,
      },
    });
    process.env.CUED_SLACK_APP_BINARY = join(createTempDir("cued-no-slack-app-"), "Slack");

    const db = createDb();
    await refreshManagedIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "linkedin",
          accountKey: "default",
          authState: "authenticated",
          syncCapable: true,
          metadata: expect.objectContaining({
            keychainService: "so.cued.desktop.auth.linkedin",
            keychainAccount: "default",
            importedSavedAt: 1234,
            authResult: expect.objectContaining({ realtimeReady: true }),
          }),
        }),
      ]),
    );
    expect(db.getLatestAuthSession("linkedin", "default")).toMatchObject({
      state: "authenticated",
      keychain_service: "so.cued.desktop.auth.linkedin",
      keychain_account: "default",
    });

    db.close();
  });

  it("keeps cookie-only LinkedIn auth sync capable with degraded realtime", async () => {
    installSecurityTool({
      "so.cued.desktop.auth.linkedin:default": {
        cookies: [
          { name: "li_at", value: "li_at-token" },
          { name: "JSESSIONID", value: '"ajax:123"' },
        ],
      },
    });
    process.env.CUED_SLACK_APP_BINARY = join(createTempDir("cued-no-slack-app-"), "Slack");

    const db = createDb();
    db.upsertIntegrationState({
      platform: "linkedin",
      accountKey: "default",
      displayName: "LinkedIn",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {
        keychainService: "so.cued.desktop.auth.linkedin",
        keychainAccount: "default",
        authResult: { realtimeReady: true },
      },
    });

    await refreshManagedIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "linkedin",
          authState: "authenticated",
          syncCapable: true,
          metadata: expect.objectContaining({
            authResult: expect.objectContaining({ realtimeReady: false }),
          }),
        }),
      ]),
    );
    db.close();
  });

  it("repairs realtime metadata from a complete stored LinkedIn session", async () => {
    installSecurityTool({
      "so.cued.desktop.auth.linkedin:default": {
        cookies: [
          { name: "li_at", value: "li_at-token" },
          { name: "JSESSIONID", value: '"ajax:123"' },
        ],
        pageInstance: "urn:li:page:messaging;test",
        xLiTrack: "{}",
        realtimeQueryMap: "{}",
        realtimeRecipeMap: "{}",
      },
    });
    process.env.CUED_SLACK_APP_BINARY = join(createTempDir("cued-no-slack-app-"), "Slack");

    const db = createDb();
    db.upsertIntegrationState({
      platform: "linkedin",
      accountKey: "default",
      displayName: "LinkedIn",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {
        keychainService: "so.cued.desktop.auth.linkedin",
        keychainAccount: "default",
        authResult: { realtimeReady: false },
      },
    });

    await refreshManagedIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "linkedin",
          authState: "authenticated",
          metadata: expect.objectContaining({
            authResult: expect.objectContaining({ realtimeReady: true }),
          }),
        }),
      ]),
    );
    db.close();
  });

  it("revives user-removed LinkedIn auth only during explicit connect import", () => {
    installSecurityTool({
      "so.cued.desktop.auth.linkedin:default": {
        cookies: [
          { name: "li_at", value: "li_at-token" },
          { name: "JSESSIONID", value: '"ajax:123"' },
        ],
        pageInstance: "urn:li:page:messaging;test",
        xLiTrack: "{}",
        realtimeQueryMap: "{}",
        realtimeRecipeMap: "{}",
        savedAt: 1234,
      },
    });

    const db = createDb();
    db.upsertIntegrationState({
      platform: "linkedin",
      accountKey: "default",
      displayName: "LinkedIn",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://www.linkedin.com/login",
      importedFrom: "local-cli",
      metadata: {
        keychainService: "so.cued.desktop.auth.linkedin",
        keychainAccount: "default",
      },
    });

    removeIntegration(db, "linkedin", "default");
    expect(importLinkedInStoredAuth(db)).toEqual([]);
    expect(db.getIntegrationState("linkedin", "default")).toMatchObject({
      auth_state: "cancelled",
    });

    expect(importLinkedInStoredAuth(db, { reviveUserRemoved: true })).toEqual([
      { platform: "linkedin", accountKey: "default", imported: true },
    ]);
    expect(db.getIntegrationState("linkedin", "default")).toMatchObject({
      auth_state: "authenticated",
      enabled: 1,
    });
    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "linkedin",
          accountKey: "default",
          metadata: expect.objectContaining({
            keychainService: "so.cued.desktop.auth.linkedin",
            keychainAccount: "default",
            userRemoved: false,
            removedAt: null,
          }),
        }),
      ]),
    );

    db.close();
  });

  it("revives user-removed Slack desktop credentials only when explicitly requested", () => {
    installSecurityTool({});

    const db = createDb();
    db.upsertIntegrationState({
      platform: "slack",
      accountKey: "T123",
      displayName: "Acme",
      authState: "cancelled",
      enabled: false,
      connectionKind: "browser-session",
      syncCapable: false,
      launchStrategy: "chromium-auth",
      launchTarget: "https://slack.com/signin",
      importedFrom: "slack-desktop-cdp",
      metadata: {
        userRemoved: true,
        removedAt: 1000,
      },
    });

    const payload = {
      accountKey: "T123",
      teamId: "T123",
      teamName: "Acme",
      userId: "U123",
      token: "xoxc-token",
      cookie: "d-cookie",
      savedAt: 2000,
      sourcePath: "/Users/test/Library/Application Support/Slack",
      importMethod: "slack-desktop-cdp",
    };

    expect(storeSlackSession(db, payload)).toMatchObject({
      imported: false,
    });
    expect(db.getIntegrationState("slack", "T123")).toMatchObject({
      auth_state: "cancelled",
      enabled: 0,
    });

    expect(storeSlackSession(db, payload, { reviveUserRemoved: true })).toMatchObject({
      imported: true,
    });
    expect(db.getIntegrationState("slack", "T123")).toMatchObject({
      auth_state: "authenticated",
      enabled: 1,
    });
    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "slack",
          accountKey: "T123",
          metadata: expect.objectContaining({
            keychainService: "so.cued.desktop.auth.slack",
            keychainAccount: "T123",
            userRemoved: false,
            removedAt: null,
          }),
        }),
      ]),
    );

    db.close();
  });

  it("repairs stale slack sync capability only when the helper is available", async () => {
    installSecurityTool({});
    process.env.CUED_SLACK_HELPER_BINARY = createSlackHelper();

    const db = createDb();
    db.upsertIntegrationState({
      platform: "slack",
      accountKey: "T123",
      displayName: "Acme",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: false,
      launchStrategy: "chromium-auth",
      launchTarget: "https://slack.com/signin",
      importedFrom: "slack-desktop-cdp",
      metadata: {
        authManagedBy: "chromium-runtime",
      },
    });

    await refreshManagedIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "slack",
          accountKey: "T123",
          authState: "authenticated",
          syncCapable: true,
          metadata: expect.objectContaining({
            syncTransport: "slack-helper",
            slackHelperVersion: "0.1.0",
            slackHelperVersionSupported: true,
          }),
        }),
      ]),
    );
    db.close();
  });

  it("marks bundled QR helpers without linked devices as needing auth", async () => {
    process.env.CUED_APP_PATH = createPackagedSignalHelper("0.14.1");
    process.env.CUED_WHATSAPP_HELPER_BINARY = createWhatsAppHelper({ authenticated: false });

    const db = createDb();
    await refreshManagedHelperIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "signal",
          accountKey: "default",
          authState: "needs_auth",
          syncCapable: false,
          capability: expect.objectContaining({
            availability: "available",
          }),
        }),
        expect.objectContaining({
          platform: "whatsapp",
          accountKey: "default",
          authState: "needs_auth",
          syncCapable: false,
          capability: expect.objectContaining({
            availability: "available",
          }),
        }),
      ]),
    );
    db.close();
  });

  it("does not trust WhatsApp helper authentication without a durable account jid", async () => {
    process.env.CUED_APP_PATH = createPackagedSignalHelper("0.14.1");
    process.env.CUED_WHATSAPP_HELPER_BINARY = createWhatsAppHelper({
      authenticated: true,
      accountJid: null,
    });

    const db = createDb();
    db.upsertIntegrationState({
      platform: "whatsapp",
      accountKey: "default",
      displayName: "WhatsApp",
      authState: "authenticated",
      enabled: true,
      connectionKind: "qr-link",
      syncCapable: true,
      launchStrategy: "qr-native",
      launchTarget: null,
      importedFrom: "bundled-helper",
      metadata: {
        authResult: {
          accountJid: "15551234567:27@s.whatsapp.net",
        },
      },
    });

    await refreshManagedHelperIntegrationStates(db);

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "whatsapp",
          accountKey: "default",
          authState: "needs_auth",
          syncCapable: false,
          metadata: expect.objectContaining({
            whatsappAccountJid: null,
          }),
        }),
      ]),
    );
    db.close();
  });

  it("uses the linked Signal account as the display label after auth", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "signal");

    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "authenticated",
      resultSummary: { linkedAccount: "+15551234567" },
    });

    expect(completed.integration?.platform).toBe("signal");
    expect(completed.integration?.displayName).toBe("+15551234567");
    db.close();
  });

  it("prefers the WhatsApp push name as the display label after auth", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "whatsapp");

    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "authenticated",
      resultSummary: {
        accountJid: "15551234567@s.whatsapp.net",
        pushName: "Avery",
      },
    });

    expect(completed.integration?.platform).toBe("whatsapp");
    expect(completed.integration?.displayName).toBe("Avery");
    db.close();
  });

  it("removes a requestable integration when its browser profile is already gone", () => {
    const db = createDb();
    const profileDir = join(createTempDir("cued-slack-profile-root-"), "missing-profile");

    db.upsertIntegrationState({
      platform: "slack",
      accountKey: "T123",
      displayName: "Acme",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://slack.com/signin",
      importedFrom: "local-cli",
      metadata: {
        browserProfileDir: profileDir,
      },
    });

    expect(listIntegrationStates(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "slack",
          accountKey: "T123",
        }),
      ]),
    );

    const removed = removeIntegration(db, "slack", "T123");
    expect(removed).toEqual({
      platform: "slack",
      accountKey: "T123",
      removed: true,
    });
    expect(db.getIntegrationState("slack", "T123")).toMatchObject({
      platform: "slack",
      account_key: "T123",
      auth_state: "cancelled",
      enabled: 0,
      sync_capable: 0,
    });
    expect(listIntegrationStates(db)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "slack",
          accountKey: "T123",
        }),
      ]),
    );

    db.close();
  });

  it("rejects account keys that could escape runtime directories", () => {
    const db = createDb();

    for (const accountKey of ["../victim", "..", ".", "team/default", "team\\default"]) {
      expect(() => requestIntegrationAccess(db, "slack", accountKey)).toThrow(
        "Integration account key",
      );
    }

    expect(requestIntegrationAccess(db, "slack", "avery@example.com").integration).toMatchObject({
      platform: "slack",
      accountKey: "avery@example.com",
    });
    db.close();
  });

  it("rejects provider-derived account keys that could escape runtime directories", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "slack");

    expect(() =>
      completeAuthSession(db, requested.authSession.id, {
        state: "authenticated",
        resultSummary: { teamId: "../victim", teamName: "Acme" },
      }),
    ).toThrow("Integration account key");
    db.close();
  });

  it("does not delete metadata runtime paths outside owned runtime roots", () => {
    const db = createDb();
    const outsideDir = createTempDir("cued-outside-profile-");
    const sentinelPath = join(outsideDir, "sentinel");
    writeFileSync(sentinelPath, "keep");

    db.upsertIntegrationState({
      platform: "slack",
      accountKey: "T123",
      displayName: "Acme",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://slack.com/signin",
      importedFrom: "local-cli",
      metadata: {
        browserProfileDir: outsideDir,
      },
    });

    expect(() => removeIntegration(db, "slack", "T123")).toThrow("outside Cued runtime root");
    expect(existsSync(sentinelPath)).toBe(true);
    db.close();
  });

  it("deletes Signal config and keeps the removed account hidden across refresh", async () => {
    process.env.CUED_APP_PATH = createPackagedSignalHelper("0.14.1");
    process.env.CUED_WHATSAPP_HELPER_BINARY = join(
      createTempDir("cued-missing-whatsapp-helper-"),
      "cued-whatsapp-helper",
    );

    const db = createDb();
    const signalRoot = process.env.CUED_SIGNAL_DIR!;
    const configDir = join(signalRoot, "default");
    mkdirSync(configDir, { recursive: true });
    db.upsertIntegrationState({
      platform: "signal",
      accountKey: "default",
      displayName: "Signal",
      authState: "authenticated",
      enabled: true,
      connectionKind: "local-cli",
      syncCapable: true,
      launchStrategy: "qr-native",
      launchTarget: null,
      importedFrom: "local-cli",
      metadata: { configDir },
    });

    expect(removeIntegration(db, "signal", "default")).toEqual({
      platform: "signal",
      accountKey: "default",
      removed: true,
    });
    expect(existsSync(configDir)).toBe(false);
    expect(listIntegrationStates(db)).not.toContainEqual(
      expect.objectContaining({ platform: "signal" }),
    );
    await refreshManagedHelperIntegrationStates(db);

    expect(db.getIntegrationState("signal", "default")).toMatchObject({
      platform: "signal",
      account_key: "default",
      auth_state: "cancelled",
      enabled: 0,
      sync_capable: 0,
    });
    expect(listIntegrationStates(db)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ platform: "signal" })]),
    );

    db.close();
  });

  it("does not resolve a removed integration when no account key is provided", () => {
    const db = createDb();
    db.upsertIntegrationState({
      platform: "signal",
      accountKey: "default",
      displayName: "Signal",
      authState: "authenticated",
      enabled: true,
      connectionKind: "local-cli",
      syncCapable: true,
      launchStrategy: "qr-native",
      launchTarget: null,
      importedFrom: "local-cli",
      metadata: {},
    });

    removeIntegration(db, "signal", "default");

    expect(() => setIntegrationEnabled(db, "signal", undefined, true)).toThrow(
      "Integration not found: signal",
    );

    db.close();
  });

  it("clears account-scoped sync state when removing an integration", () => {
    const db = createDb();
    db.upsertIntegrationState({
      platform: "signal",
      accountKey: "default",
      displayName: "Signal",
      authState: "authenticated",
      enabled: true,
      connectionKind: "local-cli",
      syncCapable: true,
      launchStrategy: "qr-native",
      launchTarget: null,
      importedFrom: "local-cli",
      metadata: {},
    });
    db.upsertSourceAccount({
      platform: "signal",
      accountKey: "default",
      displayName: "Signal",
    });
    db.upsertCheckpoint({
      platform: "signal",
      accountKey: "default",
      syncMode: "incremental",
      sourceCursor: { cursor: "stale" },
      lastSuccessAt: Date.now(),
    });
    db.upsertSyncProof({
      platform: "signal",
      accountKey: "default",
      proof: {
        scope: { kind: "account", key: "default" },
        proofKind: "messages",
        status: "complete",
        syncMode: "incremental",
        observedAt: Date.now(),
      },
    });
    db.queueSyncRun({
      platform: "signal",
      accountKey: "default",
      runType: "sync",
      trigger: "test",
    });

    expect(db.getOverview().sourceAccounts).toBe(1);
    expect(db.getCheckpoint("signal", "default")).not.toBeNull();
    expect(db.listSyncProofs("signal", "default")).toHaveLength(1);
    expect(db.hasQueuedOrRunningRun("signal", "default")).toBe(true);

    removeIntegration(db, "signal", "default");

    expect(db.getOverview().sourceAccounts).toBe(0);
    expect(db.getCheckpoint("signal", "default")).toBeNull();
    expect(db.listSyncProofs("signal", "default")).toHaveLength(0);
    expect(db.hasQueuedOrRunningRun("signal", "default")).toBe(false);

    db.close();
  });

  it("clears legacy Slack backfill proofs when removing a Slack integration", () => {
    const db = createDb();
    const timestamp = Date.now();
    db.upsertIntegrationState({
      platform: "slack",
      accountKey: "T123",
      displayName: "Acme",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://slack.com/signin",
      importedFrom: "local-cli",
      metadata: {},
    });
    rawSql(db)
      .prepare(
        `INSERT INTO slack_backfill_proofs (
          id,
          account_key,
          team_id,
          conversation_id,
          conversation_name,
          conversation_family,
          sync_mode,
          scan_started_at,
          known_conversation_count,
          conversation_phase,
          history_complete,
          history_cursor,
          thread_root_count,
          completed_thread_count,
          pending_thread_count,
          active_thread_ts,
          replies_cursor,
          oldest_message_ts,
          newest_message_ts,
          first_discovered_at,
          history_complete_at,
          replies_complete_at,
          last_observed_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "proof-1",
        "T123",
        "T123",
        "C123",
        "general",
        "channel",
        "full",
        timestamp,
        1,
        "complete",
        1,
        null,
        0,
        0,
        0,
        null,
        null,
        null,
        null,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
        timestamp,
      );

    expect(
      rawSql(db)
        .prepare("SELECT COUNT(*) AS count FROM slack_backfill_proofs WHERE account_key = ?")
        .get("T123"),
    ).toEqual({ count: 1 });

    removeIntegration(db, "slack", "T123");

    expect(
      rawSql(db)
        .prepare("SELECT COUNT(*) AS count FROM slack_backfill_proofs WHERE account_key = ?")
        .get("T123"),
    ).toEqual({ count: 0 });

    db.close();
  });

  it("cancels an in-flight auth session before removing the integration", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "slack");

    markAuthSessionInProgress(db, requested.authSession.id, 12345);

    const removed = removeIntegration(db, "slack", requested.integration.accountKey);
    expect(removed).toEqual({
      platform: "slack",
      accountKey: requested.integration.accountKey,
      removed: true,
    });

    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "authenticated",
      keychainService: "so.cued.desktop.auth.slack",
      keychainAccount: "T123",
      resultSummary: { teamId: "T123", teamName: "Acme" },
    });
    expect(completed.integration).toBeNull();
    expect(completed.authSession).toBeNull();
    expect(db.getIntegrationState("slack", requested.integration.accountKey)).toMatchObject({
      auth_state: "cancelled",
      enabled: 0,
      sync_capable: 0,
    });

    db.close();
  });

  it("refreshes each saved helper account without enabling paused accounts or creating defaults", async () => {
    process.env.CUED_WHATSAPP_HELPER_BINARY = join(
      createTempDir("cued-missing-whatsapp-helper-"),
      "cued-whatsapp-helper",
    );
    const db = createDb();
    for (const platform of ["signal", "whatsapp"] as const) {
      for (const suffix of ["a", "b"]) {
        const accountKey = `${platform}-${suffix}`;
        db.upsertIntegrationState({
          platform,
          accountKey,
          authState: "authenticated",
          enabled: suffix === "a",
          syncCapable: true,
          connectionKind: platform === "signal" ? "local-cli" : "qr-link",
          metadata:
            platform === "signal"
              ? { configDir: `/tmp/old-${accountKey}` }
              : { storeDir: `/tmp/old-${accountKey}` },
        });
      }
    }
    const { integrations } = await refreshManagedHelperIntegrationStates(db);
    expect(integrations).toHaveLength(4);
    expect(integrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "signal",
          accountKey: "signal-a",
          enabled: true,
          metadata: expect.objectContaining({ configDir: expect.stringContaining("/signal-a") }),
        }),
        expect.objectContaining({
          platform: "signal",
          accountKey: "signal-b",
          enabled: false,
          metadata: expect.objectContaining({ configDir: expect.stringContaining("/signal-b") }),
        }),
        expect.objectContaining({
          platform: "whatsapp",
          accountKey: "whatsapp-a",
          enabled: true,
          metadata: expect.objectContaining({ storeDir: expect.stringContaining("/whatsapp-a") }),
        }),
        expect.objectContaining({
          platform: "whatsapp",
          accountKey: "whatsapp-b",
          enabled: false,
          metadata: expect.objectContaining({ storeDir: expect.stringContaining("/whatsapp-b") }),
        }),
      ]),
    );
    db.close();
  });

  it("falls back safely when persisted integration and auth JSON is malformed", () => {
    const db = createDb();

    db.upsertIntegrationState({
      platform: "slack",
      accountKey: "T123",
      displayName: "Acme",
      authState: "authenticated",
      enabled: true,
      connectionKind: "browser-session",
      syncCapable: true,
      launchStrategy: "chromium-auth",
      launchTarget: "https://slack.com/signin",
      importedFrom: "local-cli",
      artifactPaths: ["/tmp/profile"],
      metadata: { browserProfileDir: "/tmp/profile", supportedByDaemon: true },
    });

    const sessionId = db.createAuthSession({
      platform: "slack",
      accountKey: "T123",
      integrationStateId: "slack:T123",
      state: "requested",
    });
    db.updateAuthSessionState({
      id: sessionId,
      state: "authenticated",
      resultSummary: { teamId: "T123" },
    });

    const sqlite = (
      db as unknown as {
        sqlite: {
          prepare: (sql: string) => {
            run: (...params: unknown[]) => void;
          };
        };
      }
    ).sqlite;
    sqlite
      .prepare(
        `
          UPDATE integration_states
          SET metadata_json = ?, artifact_paths_json = ?
          WHERE platform = ? AND account_key = ?
        `,
      )
      .run("{", '{"not":"an-array"}', "slack", "T123");
    sqlite
      .prepare("UPDATE auth_sessions SET result_summary_json = ? WHERE id = ?")
      .run("{", sessionId);

    const integration = buildIntegrationStatus(db).integrations.find(
      (entry) => entry.platform === "slack" && entry.accountKey === "T123",
    );
    const authSession = getAuthSessionSummary(db, sessionId);

    expect(integration).toEqual(
      expect.objectContaining({
        platform: "slack",
        accountKey: "T123",
        metadata: null,
        artifactPaths: [],
      }),
    );
    expect(authSession).toEqual(
      expect.objectContaining({
        id: sessionId,
        resultSummary: null,
      }),
    );
    db.close();
  });

  it("cancels older pending auth sessions before creating a new request", () => {
    const db = createDb();

    const first = requestIntegrationAccess(db, "whatsapp");
    const second = requestIntegrationAccess(db, "whatsapp");

    expect(db.getAuthSession(first.authSession.id)?.state).toBe("cancelled");
    expect(db.getAuthSession(first.authSession.id)?.error_summary).toBe(
      "Superseded by a newer auth session request",
    );
    expect(second.authSession.state).toBe("requested");
    db.close();
  });

  it("cancels every unfinished sign-in after a restart and stops only its own process", async () => {
    const db = createDb();
    const orphaned = requestIntegrationAccess(db, "slack", "pending-slack-test");
    // Stands in for the sign-in worker the previous daemon started for this session.
    const worker = spawn(process.execPath, [
      "-e",
      "setInterval(() => {}, 1000)",
      "--",
      orphaned.authSession.id,
    ]);
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    try {
      markAuthSessionInProgress(db, orphaned.authSession.id, worker.pid ?? 0);
      const reusedPid = requestIntegrationAccess(db, "gmail", "pending-gmail-test");
      markAuthSessionInProgress(db, reusedPid.authSession.id, unrelated.pid ?? 0);
      const workerExit = new Promise((resolve) => worker.once("exit", resolve));

      // With its owner still running, a live sign-in is left alone.
      expect(reconcileAbandonedAuthSessions(db)).toBe(0);
      expect(reconcileAbandonedAuthSessions(db, { ownerGone: true })).toBe(2);
      await workerExit;

      expect(db.getAuthSession(orphaned.authSession.id)).toMatchObject({
        state: "cancelled",
        native_pid: null,
        error_summary: "Cued restarted before this sign-in finished",
      });
      expect(db.getIntegrationState("slack", "pending-slack-test")).toMatchObject({
        auth_state: "cancelled",
        enabled: 0,
      });
      expect(db.getAuthSession(reusedPid.authSession.id)?.state).toBe("cancelled");
      // A process that was not started for the session is not touched.
      expect(unrelated.exitCode).toBeNull();
      expect(unrelated.signalCode).toBeNull();
    } finally {
      worker.kill("SIGKILL");
      unrelated.kill("SIGKILL");
    }
    db.close();
  });

  it("hides abandoned generated Gmail auth rows when their helper process is gone", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "gmail", "pending-gmail-test");
    markAuthSessionInProgress(db, requested.authSession.id, 999_999_999);

    expect(reconcileAbandonedAuthSessions(db)).toBe(1);
    expect(db.getAuthSession(requested.authSession.id)).toMatchObject({
      state: "cancelled",
      native_pid: null,
      error_summary: "Auth session ended before Cued received a completion event",
    });
    expect(db.getIntegrationState("gmail", "pending-gmail-test")).toMatchObject({
      auth_state: "cancelled",
      enabled: 0,
      sync_capable: 0,
    });
    expect(listIntegrationStates(db)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "gmail",
          accountKey: "pending-gmail-test",
        }),
      ]),
    );
    expect(buildIntegrationStatus(db).setupIntegrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "gmail",
          authState: "missing",
        }),
      ]),
    );

    db.close();
  });

  it("keeps QR native auth sessions active while their runtime sentinel is alive", async () => {
    const helperPath = join(createTempDir("cued-whatsapp-helper-bin-"), "cued-whatsapp-helper");
    writeFileSync(
      helperPath,
      `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '{"version":"0.1.0"}'
  exit 0
fi
if [ "$1" = "status" ]; then
  echo '{"authenticated":false,"accountJid":null,"pushName":null,"helperVersion":"0.1.0"}'
  exit 0
fi
if [ "$1" = "pair" ]; then
  echo '{"event":"qr","data":{"code":"whatsapp-test-qr"}}'
  sleep 1
  exit 1
fi
exit 1
`,
    );
    chmodSync(helperPath, 0o755);
    process.env.CUED_WHATSAPP_HELPER_BINARY = helperPath;

    const nativePath = join(createTempDir("cued-native-qr-bin-"), "CuedNative");
    writeFileSync(nativePath, "#!/bin/sh\nsleep 30\n");
    chmodSync(nativePath, 0o755);
    process.env.CUED_AUTH_NATIVE_BINARY = nativePath;

    const db = createDb();
    const requested = requestIntegrationAccess(db, "whatsapp");
    const handle = startQrNativeAuthSession(db, requested.authSession, requested.integration);
    const running = markAuthSessionInProgress(
      db,
      requested.authSession.id,
      handle.child.pid ?? process.pid,
    );

    expect(running.nativePid).toBe(handle.child.pid);
    expect(reconcileAbandonedAuthSessions(db)).toBe(0);
    expect(db.getAuthSession(requested.authSession.id)?.state).toBe("in_progress");

    handle.child.kill("SIGTERM");
    await handle.completion.catch(() => {});
    db.close();
  });

  it("returns privacy-safe WhatsApp QR missing helper failures", async () => {
    process.env.CUED_WHATSAPP_HELPER_BINARY = join(
      createTempDir("cued-missing-whatsapp-helper-"),
      "cued-whatsapp-helper",
    );

    const db = createDb();
    const requested = requestIntegrationAccess(db, "whatsapp");
    const handle = startQrNativeAuthSession(db, requested.authSession, requested.integration);
    const result = await handle.completion;

    expect(result).toMatchObject({
      platform: "whatsapp",
      accountKey: "default",
      state: "failed",
      errorSummary:
        "WhatsApp helper was not found. Build native/helpers/whatsapp-go first or set CUED_WHATSAPP_HELPER_BINARY.",
      resultSummary: {
        runtime: "qr_native",
        helper: "cued-whatsapp-helper",
        helperAvailable: false,
        errorCode: "helper_missing",
        phase: "start_pairing",
      },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /storeDir|helperPath|whatsapp\.net|whatsapp-test-qr/,
    );
    db.close();
  });

  it("sanitizes WhatsApp QR helper runtime failures", async () => {
    const helperPath = join(createTempDir("cued-whatsapp-helper-bin-"), "cued-whatsapp-helper");
    writeFileSync(
      helperPath,
      `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '{"version":"0.1.0"}'
  exit 0
fi
if [ "$1" = "status" ]; then
  echo '{"authenticated":false,"accountJid":null,"pushName":null,"helperVersion":"0.1.0"}'
  exit 0
fi
if [ "$1" = "pair" ]; then
  echo '{"event":"error","data":{"message":"pair failed for 15551234567@s.whatsapp.net at /tmp/private with qr whatsapp-test-qr"}}'
  exit 1
fi
exit 1
`,
    );
    chmodSync(helperPath, 0o755);
    process.env.CUED_WHATSAPP_HELPER_BINARY = helperPath;

    const db = createDb();
    const requested = requestIntegrationAccess(db, "whatsapp");
    const handle = startQrNativeAuthSession(db, requested.authSession, requested.integration);
    const result = await handle.completion;

    expect(result).toMatchObject({
      platform: "whatsapp",
      accountKey: "default",
      state: "failed",
      errorSummary: "WhatsApp QR pairing failed in the helper runtime.",
      resultSummary: {
        runtime: "qr_native",
        helper: "cued-whatsapp-helper",
        helperAvailable: true,
        helperVersion: "0.1.0",
        errorCode: "helper_pair_failed",
        phase: "start_pairing",
      },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /15551234567|whatsapp\.net|\/tmp\/private|whatsapp-test-qr|storeDir|helperPath/,
    );
    db.close();
  });

  it("marks closed WhatsApp QR windows as privacy-safe cancellations", async () => {
    const helperPath = join(createTempDir("cued-whatsapp-helper-bin-"), "cued-whatsapp-helper");
    writeFileSync(
      helperPath,
      `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '{"version":"0.1.0"}'
  exit 0
fi
if [ "$1" = "status" ]; then
  echo '{"authenticated":false,"accountJid":null,"pushName":null,"helperVersion":"0.1.0"}'
  exit 0
fi
if [ "$1" = "pair" ]; then
  echo '{"event":"qr","data":{"code":"whatsapp-test-qr"}}'
  sleep 30
  exit 1
fi
exit 1
`,
    );
    chmodSync(helperPath, 0o755);
    process.env.CUED_WHATSAPP_HELPER_BINARY = helperPath;

    const nativePath = join(createTempDir("cued-native-qr-bin-"), "CuedNative");
    writeFileSync(nativePath, "#!/bin/sh\nexit 0\n");
    chmodSync(nativePath, 0o755);
    process.env.CUED_AUTH_NATIVE_BINARY = nativePath;

    const db = createDb();
    const requested = requestIntegrationAccess(db, "whatsapp");
    const handle = startQrNativeAuthSession(db, requested.authSession, requested.integration);
    const result = await handle.completion;

    expect(result).toMatchObject({
      platform: "whatsapp",
      accountKey: "default",
      state: "cancelled",
      errorSummary: "WhatsApp QR pairing cancelled.",
      resultSummary: {
        runtime: "qr_native",
        helper: "cued-whatsapp-helper",
        helperAvailable: true,
        helperVersion: "0.1.0",
        errorCode: "qr_cancelled",
        phase: "pairing",
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/whatsapp-test-qr|storeDir|helperPath/);
    db.close();
  });

  it("distinguishes missing native QR window binaries from missing WhatsApp helpers", async () => {
    const helperPath = join(createTempDir("cued-whatsapp-helper-bin-"), "cued-whatsapp-helper");
    writeFileSync(
      helperPath,
      `#!/bin/sh
if [ "$1" = "version" ]; then
  echo '{"version":"0.1.0"}'
  exit 0
fi
if [ "$1" = "status" ]; then
  echo '{"authenticated":false,"accountJid":null,"pushName":null,"helperVersion":"0.1.0"}'
  exit 0
fi
if [ "$1" = "pair" ]; then
  echo '{"event":"qr","data":{"code":"whatsapp-test-qr"}}'
  sleep 30
  exit 1
fi
exit 1
`,
    );
    chmodSync(helperPath, 0o755);
    process.env.CUED_WHATSAPP_HELPER_BINARY = helperPath;
    process.env.CUED_AUTH_NATIVE_BINARY = join(
      createTempDir("cued-missing-native-qr-bin-"),
      "CuedNative",
    );

    const db = createDb();
    const requested = requestIntegrationAccess(db, "whatsapp");
    const handle = startQrNativeAuthSession(db, requested.authSession, requested.integration);
    const result = await handle.completion;

    expect(result).toMatchObject({
      platform: "whatsapp",
      accountKey: "default",
      state: "failed",
      errorSummary: "WhatsApp QR window could not be opened.",
      resultSummary: {
        runtime: "qr_native",
        helper: "cued-whatsapp-helper",
        helperAvailable: true,
        helperVersion: "0.1.0",
        errorCode: "native_qr_unavailable",
        phase: "pairing",
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/whatsapp-test-qr|storeDir|helperPath/);
    db.close();
  });

  it("hides generated Gmail auth rows after OAuth timeout failures", () => {
    const db = createDb();
    const requested = requestIntegrationAccess(db, "gmail", "pending-gmail-timeout");
    const completed = completeAuthSession(db, requested.authSession.id, {
      state: "failed",
      errorSummary: "Google OAuth timed out after 300000ms waiting for loopback redirect",
    });

    expect(completed.integration?.accountKey).toBe("pending-gmail-timeout");
    expect(db.getIntegrationState("gmail", "pending-gmail-timeout")).toMatchObject({
      auth_state: "failed",
      enabled: 0,
      sync_capable: 0,
    });
    expect(
      JSON.parse(db.getIntegrationState("gmail", "pending-gmail-timeout")?.metadata_json ?? "{}"),
    ).toMatchObject({
      userRemoved: true,
      keychainService: null,
      keychainAccount: null,
      lastAuthError: "Google OAuth timed out after 300000ms waiting for loopback redirect",
    });
    expect(listIntegrationStates(db)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "gmail",
          accountKey: "pending-gmail-timeout",
        }),
      ]),
    );
    expect(buildIntegrationStatus(db).setupIntegrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "gmail",
          authState: "missing",
        }),
      ]),
    );

    db.close();
  });

  it("filters stale generated Gmail failure rows even before metadata cleanup", () => {
    const db = createDb();
    db.upsertIntegrationState({
      platform: "gmail",
      accountKey: "pending-gmail-old",
      displayName: "Gmail pending-gmail-old",
      authState: "failed",
      enabled: true,
      connectionKind: "local-cli",
      syncCapable: false,
      launchStrategy: "native-auth",
      launchTarget: null,
      importedFrom: "local-cli",
      metadata: {
        runtimeKind: "oauth",
        userRemoved: false,
      },
    });

    expect(listIntegrationStates(db)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "gmail",
          accountKey: "pending-gmail-old",
        }),
      ]),
    );
    expect(buildIntegrationStatus(db).setupIntegrations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          platform: "gmail",
          authState: "missing",
        }),
      ]),
    );

    db.close();
  });

  it("uses authenticated Gmail accounts as setup representatives while generated auth is pending", () => {
    const db = createDb();
    db.upsertIntegrationState({
      platform: "gmail",
      accountKey: "me@example.com",
      displayName: "me@example.com",
      authState: "authenticated",
      enabled: true,
      connectionKind: "local-cli",
      syncCapable: true,
      launchStrategy: "native-auth",
      launchTarget: null,
      importedFrom: "local-cli",
      metadata: {
        runtimeKind: "oauth",
      },
    });
    requestIntegrationAccess(db, "gmail", "pending-gmail-test");

    const gmailSetup = buildIntegrationStatus(db).setupIntegrations.find(
      (integration) => integration.platform === "gmail",
    );

    expect(gmailSetup).toEqual(
      expect.objectContaining({
        platform: "gmail",
        accountKey: "me@example.com",
        authState: "authenticated",
      }),
    );

    db.close();
  });
});
