import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";
import {
  isUnsupportedDaemonCommand,
  parseFlagValue,
  printDaemonResult,
  printJson,
  resolvePermissionsScriptPath,
} from "./cli-common.js";
import { runContactsCommand } from "./cli-contacts.js";
import { runIntegrationCommand } from "./cli-integrations.js";
import { runTelemetryCommand } from "./cli-telemetry.js";
import { DaemonRequestTimeoutError, sendDaemonRequest } from "./client.js";
import { getCurrentAppVersion, getCurrentReleaseChannel } from "./core/app-metadata.js";
import { CUED_DB_PATH, CUED_SOCKET_PATH, ensureCuedDirs } from "./core/config.js";
import { resolveHostOS } from "./core/platform-capabilities.js";
import {
  openCuedDatabase,
  openCuedDatabaseReadOnly,
  openExistingCuedDatabase,
} from "./db/database.js";
import {
  disableLoginItem,
  enableLoginItem,
  getAppBundleInfo,
  getCLISymlinkStatus,
  getLoginItemStatus,
  installCLISymlink,
  installMacOSApp,
  resolveInstalledAppPath,
} from "./macos/install.js";
import { getAuthBrowserStatus } from "./platforms/core/auth/browser-resolver.js";
import {
  browserSetupFromDownload,
  createBrowserSetupReporter,
  describeBrowserSetup,
} from "./platforms/core/auth/browser-setup.js";
import { installManagedChromium } from "./platforms/core/auth/managed-browser.js";
import {
  listIntegrationStates,
  listMenuBarIntegrationStates,
} from "./platforms/core/state/status.js";
import { runDaemon } from "./runtime/daemon/server.js";
import { buildDoctorReport, buildPermissionStatus } from "./runtime/doctor.js";
import {
  doctorHooksConfig,
  HOOK_EVENT_NAMES,
  initHooksConfig,
  testHookEvent,
} from "./runtime/hooks.js";
import {
  followLogs,
  getDaemonLogPath,
  parseLogsCommandArgs,
  readRecentLogLines,
} from "./runtime/logs.js";
import { readMenuBarStatusCache } from "./runtime/menu-bar-status-cache.js";
import { buildOnboardingSnapshot, transitionOnboarding } from "./runtime/onboarding.js";
import { hydrateIntegrationProjectionCounts } from "./runtime/status.js";
import {
  checkForUpdates,
  clearUpdateHelperPendingState,
  getUpdateStatus,
  installAvailableUpdate,
  runUpdateHelperHealthCheck,
  runUpdatePreflight,
  setUpdateHelperLastError,
} from "./runtime/updater/service.js";
import { runSetupTUI } from "./setup.js";
import { getGlobalCuedSkillStatus, installGlobalCuedSkill } from "./skills/install.js";
import {
  durationBucket,
  errorTelemetryProperties,
  sendTelemetryEventSafe,
} from "./telemetry/context.js";

function printHelp(): void {
  console.log(`cued

Usage:
  cued help
  cued install
  cued daemon
  cued health
  cued status
  cued doctor
  cued browser status|install
  cued logs
  cued setup
  cued update status
  cued update check [--force]
  cued update install [--expected-version <version>]
  cued cli install|status
  cued login-item enable|disable|status
  cued onboarding start|complete|snapshot|status [--refresh-managed] [--refresh-permissions]
  cued telemetry status|enable|disable|smoke
  cued skill install-global|status
  cued permissions doctor|status|request [--all|--contacts|--full-disk-access]
  cued sql <query>
  cued integrations list
  cued integrations status
  cued integrations capabilities
  cued integrations refresh
  cued integrations interaction start [--session-id <id>] [--ttl-ms <ms>]
  cued integrations interaction end [--session-id <id>]
  cued integrations connect <platform> [account]
  cued integrations disconnect <platform> [account]
  cued integrations remove <platform> [account]
  cued integrations enable <platform> [account]
  cued integrations disable <platform> [account]
  cued contacts merge <primary-contact-id> <secondary-contact-id> [--reason TEXT]
  cued contacts merge-batch <merges.json> [--apply]
  cued contacts memory add <contact-id> <memory> [--source SOURCE] [--confidence 0-100] [--evidence JSON] [--supersedes MEMORY_ID]
  cued contacts memory list <contact-id> [--all] [--limit N]
  cued contacts memory invalidate <memory-id>
  cued attachments list [--message ID] [--conversation ID] [--platform PLATFORM] [--account ACCOUNT] [--limit N]
  cued attachments fetch <attachment-id> [--variant original] [--max-bytes N] [--allow-large] [--no-extract]
  cued attachments search <query> [--conversation ID] [--platform PLATFORM] [--account ACCOUNT] [--limit N]
  cued hooks init
  cued hooks doctor
  cued hooks test <event>
  cued sync run [source]
  cued sync resume
  cued rebuild
  cued reset --source <source>

Paths:
  db: ${CUED_DB_PATH}
  socket: ${CUED_SOCKET_PATH}
`);
}

function isDaemonTimeout(error: unknown): error is DaemonRequestTimeoutError {
  return error instanceof DaemonRequestTimeoutError;
}

function getAppStatusMetadata(db: ReturnType<typeof openCuedDatabase>) {
  return {
    hostOs: resolveHostOS(),
    version: getCurrentAppVersion(),
    releaseChannel: getCurrentReleaseChannel(),
    install: db.getAppMetadata(),
  };
}

async function buildLocalStatusFallback(error: DaemonRequestTimeoutError) {
  const cached = readCachedStatusSnapshot();
  if (cached) {
    return {
      ...cached,
      socketRunning: existsSync(CUED_SOCKET_PATH),
      daemonResponsive: false,
      daemonBusyError: error.message,
      staleCache: true,
      dbPath:
        typeof cached.dbPath === "string" && cached.dbPath.length > 0
          ? cached.dbPath
          : CUED_DB_PATH,
    };
  }
  try {
    const db = openExistingCuedDatabase(undefined, { readonly: true });
    try {
      return {
        app: getAppStatusMetadata(db),
        daemon: db.getDaemonState(),
        overview: db.getOverview(),
        projection: db.getProjectionBacklog({ initializeProjectionState: false }),
        checkpoints: db.listCheckpointSummary(),
        recentRuns: db.listRecentRuns(),
        integrations: listIntegrationStates(db),
        hooks: doctorHooksConfig(),
        update: getUpdateStatus(db),
        socketRunning: existsSync(CUED_SOCKET_PATH),
        daemonResponsive: false,
        daemonBusyError: error.message,
        dbPath: db.dbPath,
      };
    } finally {
      db.close();
    }
  } catch (fallbackError) {
    return {
      socketRunning: existsSync(CUED_SOCKET_PATH),
      daemonResponsive: false,
      daemonBusyError: error.message,
      fallbackError: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      dbPath: CUED_DB_PATH,
    };
  }
}

function readCachedStatusSnapshot(): Record<string, unknown> | null {
  return readMenuBarStatusCache()?.snapshot ?? null;
}

async function buildLocalDoctorFallback(error: DaemonRequestTimeoutError) {
  try {
    const db = openExistingCuedDatabase(undefined, { readonly: true });
    try {
      return {
        app: getAppStatusMetadata(db),
        ...(await buildDoctorReport(db)),
        projection: db.getProjectionBacklog({ initializeProjectionState: false }),
        hooks: doctorHooksConfig(),
        update: getUpdateStatus(db),
        socketRunning: existsSync(CUED_SOCKET_PATH),
        daemonResponsive: false,
        daemonBusyError: error.message,
        dbPath: db.dbPath,
      };
    } finally {
      db.close();
    }
  } catch (fallbackError) {
    return {
      socketRunning: existsSync(CUED_SOCKET_PATH),
      daemonResponsive: false,
      daemonBusyError: error.message,
      fallbackError: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
      dbPath: CUED_DB_PATH,
    };
  }
}

export async function runCommand(): Promise<void> {
  ensureCuedDirs();

  const args = process.argv.slice(2);
  const [command, subcommand, ...rest] = args;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "daemon") {
    await runDaemon();
    return;
  }

  if (command === "setup") {
    await runSetupTUI();
    return;
  }

  if (command === "install") {
    printJson(installMacOSApp());
    return;
  }

  if (command === "browser") {
    switch (subcommand) {
      case "status":
        printJson(getAuthBrowserStatus());
        return;
      case "install": {
        const report = createBrowserSetupReporter((progress) => {
          process.stderr.write(`${describeBrowserSetup(progress)}\n`);
        });
        const browser = await installManagedChromium({
          onProgress: (progress) => {
            if (progress.stage !== "installed") report(browserSetupFromDownload(progress));
          },
        });
        printJson(browser);
        return;
      }
      default:
        throw new Error("Usage: cued browser status | install");
    }
  }

  if (command === "update") {
    switch (subcommand) {
      case "status": {
        const db = openCuedDatabase();
        try {
          printJson(getUpdateStatus(db));
        } finally {
          db.close();
        }
        return;
      }
      case "check": {
        const db = openCuedDatabase();
        try {
          printJson(await checkForUpdates(db, { force: rest.includes("--force") }));
        } finally {
          db.close();
        }
        return;
      }
      case "install": {
        const expectedVersion = parseFlagValue(rest, "--expected-version");
        if (rest.length && (rest.length !== 2 || !expectedVersion)) {
          throw new Error("Usage: cued update install [--expected-version <version>]");
        }
        const db = openCuedDatabase();
        try {
          printJson(await installAvailableUpdate(db, expectedVersion));
        } finally {
          db.close();
        }
        return;
      }
      case "preflight": {
        const dbPathFlagIndex = rest.findIndex((value) => value === "--db-path");
        const dbPath = dbPathFlagIndex >= 0 ? rest[dbPathFlagIndex + 1] : undefined;
        if (!dbPath) {
          throw new Error("Usage: cued update preflight --db-path <path>");
        }
        printJson(runUpdatePreflight(dbPath));
        return;
      }
      case "helper-health": {
        const dbPathFlagIndex = rest.findIndex((value) => value === "--db-path");
        const expectedVersionFlagIndex = rest.findIndex((value) => value === "--expected-version");
        const dbPath = dbPathFlagIndex >= 0 ? rest[dbPathFlagIndex + 1] : undefined;
        const expectedVersion =
          expectedVersionFlagIndex >= 0 ? rest[expectedVersionFlagIndex + 1] : undefined;
        if (!dbPath || !expectedVersion) {
          throw new Error(
            "Usage: cued update helper-health --db-path <path> --expected-version <version>",
          );
        }
        const healthy = runUpdateHelperHealthCheck(dbPath, expectedVersion);
        printJson({ healthy });
        if (!healthy) {
          process.exitCode = 1;
        }
        return;
      }
      case "helper-clear-pending": {
        const dbPathFlagIndex = rest.findIndex((value) => value === "--db-path");
        const dbPath = dbPathFlagIndex >= 0 ? rest[dbPathFlagIndex + 1] : undefined;
        if (!dbPath) {
          throw new Error("Usage: cued update helper-clear-pending --db-path <path>");
        }
        clearUpdateHelperPendingState(dbPath);
        printJson({ cleared: true });
        return;
      }
      case "helper-set-last-error": {
        const dbPathFlagIndex = rest.findIndex((value) => value === "--db-path");
        const messageFlagIndex = rest.findIndex((value) => value === "--message");
        const dbPath = dbPathFlagIndex >= 0 ? rest[dbPathFlagIndex + 1] : undefined;
        const message = messageFlagIndex >= 0 ? rest[messageFlagIndex + 1] : undefined;
        if (!dbPath) {
          throw new Error(
            "Usage: cued update helper-set-last-error --db-path <path> [--message <text>]",
          );
        }
        setUpdateHelperLastError(dbPath, message ?? null);
        printJson({ cleared: message == null });
        return;
      }
      default:
        throw new Error("Usage: cued update status | check [--force] | install");
    }
  }

  if (command === "logs") {
    const options = parseLogsCommandArgs(
      [subcommand, ...rest].filter((value): value is string => Boolean(value)),
    );
    if (options.pathOnly) {
      console.log(getDaemonLogPath());
      return;
    }
    if (options.follow) {
      await followLogs({ tail: options.tail });
      return;
    }
    const lines = readRecentLogLines(options.tail);
    if (lines.length === 0) {
      console.log(`No daemon logs found at ${getDaemonLogPath()}`);
      return;
    }
    console.log(lines.join("\n"));
    return;
  }

  if (command === "status" && [subcommand, ...rest].includes("--menu-bar")) {
    const db = openExistingCuedDatabase(undefined, { readonly: true });
    try {
      const overview = db.getMenuBarOverview();
      const phoneCalls = db.countObservedPhoneCalls();
      printJson({
        app: getAppStatusMetadata(db),
        daemon: db.getDaemonState(),
        overview,
        relationshipSummary: {
          messages: overview.messages,
          contacts: overview.contacts,
          phoneCalls,
          pendingProjectionEvents: 0,
          lastUpdatedAt: Date.now(),
          source: "menu_bar_cache",
        },
        integrations: hydrateIntegrationProjectionCounts(
          listMenuBarIntegrationStates(db),
          overview.integrationBreakdown,
        ),
        update: getUpdateStatus(db),
        socketRunning: existsSync(CUED_SOCKET_PATH),
        dbPath: db.dbPath,
      });
    } finally {
      db.close();
    }
    return;
  }

  if ((command === "status" || command === "doctor") && !existsSync(CUED_SOCKET_PATH)) {
    const readOnlyStatus = command === "status" && [subcommand, ...rest].includes("--read-only");
    const db = readOnlyStatus
      ? openExistingCuedDatabase(undefined, { readonly: true })
      : openCuedDatabase();
    try {
      printJson(
        command === "doctor"
          ? {
              app: getAppStatusMetadata(db),
              ...(await buildDoctorReport(db)),
              projection: db.getProjectionBacklog(),
              hooks: doctorHooksConfig(),
              update: getUpdateStatus(db),
            }
          : {
              app: getAppStatusMetadata(db),
              daemon: db.getDaemonState(),
              overview: db.getOverview(),
              projection: db.getProjectionBacklog({
                initializeProjectionState: !readOnlyStatus,
              }),
              checkpoints: db.listCheckpointSummary(),
              recentRuns: db.listRecentRuns(),
              integrations: listIntegrationStates(db),
              hooks: doctorHooksConfig(),
              update: getUpdateStatus(db),
              socketRunning: false,
              dbPath: db.dbPath,
            },
      );
    } finally {
      db.close();
    }
    return;
  }

  if (command === "hooks") {
    switch (subcommand) {
      case "init":
        printJson(initHooksConfig(rest.includes("--force")));
        return;
      case "doctor":
        printJson(doctorHooksConfig());
        return;
      case "test":
        if (!rest[0] || !HOOK_EVENT_NAMES.includes(rest[0] as (typeof HOOK_EVENT_NAMES)[number])) {
          throw new Error(`Usage: cued hooks test <event>\nEvents: ${HOOK_EVENT_NAMES.join(", ")}`);
        }
        printJson(await testHookEvent(rest[0] as (typeof HOOK_EVENT_NAMES)[number]));
        return;
      default:
        throw new Error(
          `Usage: cued hooks init | doctor | test <event>\nEvents: ${HOOK_EVENT_NAMES.join(", ")}`,
        );
    }
  }

  let response: Awaited<ReturnType<typeof sendDaemonRequest>>;

  switch (command) {
    case "cli":
      switch (subcommand) {
        case "install": {
          const appPath = resolveInstalledAppPath();
          if (!appPath) {
            throw new Error("Cued.app is not installed.");
          }
          const db = openCuedDatabase();
          try {
            const cliSymlinkPath = installCLISymlink(appPath);
            db.setAppSetting("cli_symlink_installed", "1");
            printJson({
              appPath,
              cliSymlinkPath,
              status: getCLISymlinkStatus(),
            });
          } finally {
            db.close();
          }
          return;
        }
        case "status":
          printJson(getCLISymlinkStatus());
          return;
        default:
          throw new Error("Usage: cued cli install | status");
      }
    case "onboarding": {
      const refreshManaged = rest.includes("--refresh-managed");
      const refreshPermissions = rest.includes("--refresh-permissions");
      let daemonResponse: Awaited<ReturnType<typeof sendDaemonRequest>> | null = null;
      try {
        switch (subcommand) {
          case "start":
          case "complete":
            daemonResponse = await sendDaemonRequest({
              command: "onboarding-transition",
              transition: subcommand,
              appVersion: getCurrentAppVersion(),
            });
            break;
          case "snapshot":
            daemonResponse = await sendDaemonRequest({
              command: "onboarding-snapshot",
              refreshManagedIntegrations: refreshManaged,
              refreshPermissions,
            });
            break;
          case "status":
            daemonResponse = await sendDaemonRequest({ command: "onboarding-status" });
            break;
        }
      } catch {
        daemonResponse = null;
      }
      if (daemonResponse && !isUnsupportedDaemonCommand(daemonResponse)) {
        if (!daemonResponse.ok) {
          throw new Error(daemonResponse.error ?? "Daemon onboarding request failed");
        }
        printJson(daemonResponse.result ?? null);
        return;
      }

      const db =
        subcommand === "snapshot" && !refreshManaged && !refreshPermissions
          ? openCuedDatabaseReadOnly()
          : openCuedDatabase();
      try {
        switch (subcommand) {
          case "start":
          case "complete":
            printJson(await transitionOnboarding(db, subcommand));
            return;
          case "snapshot":
            printJson(
              await buildOnboardingSnapshot(db, {
                refreshManagedIntegrations: refreshManaged,
              }),
            );
            return;
          case "status":
            printJson(db.getAppMetadata());
            return;
          default:
            throw new Error(
              "Usage: cued onboarding start | complete | snapshot [--refresh-managed] [--refresh-permissions] | status",
            );
        }
      } finally {
        db.close();
      }
    }
    case "skill":
      switch (subcommand) {
        case "install-global":
          printJson(installGlobalCuedSkill());
          return;
        case "status":
          printJson(getGlobalCuedSkillStatus());
          return;
        default:
          throw new Error("Usage: cued skill install-global | status");
      }
    case "telemetry":
      return runTelemetryCommand(subcommand, rest);
    case "login-item":
      switch (subcommand) {
        case "enable":
          printJson(enableLoginItem());
          return;
        case "disable":
          printJson(disableLoginItem());
          return;
        case "status":
          printJson(getLoginItemStatus());
          return;
        default:
          throw new Error("Usage: cued login-item enable | disable | status");
      }
    case "permissions":
      switch (subcommand) {
        case "doctor":
          {
            const db = openCuedDatabase();
            const startedAt = Date.now();
            try {
              const doctor = await buildDoctorReport(db);
              const checks = Array.isArray(doctor.checks) ? doctor.checks : [];
              await sendTelemetryEventSafe(db, "doctor_started", {
                component: "doctor",
                operation: "permissions",
              });
              for (const check of checks) {
                const record = check as { id?: unknown; status?: unknown };
                if (record.status === "error") {
                  await sendTelemetryEventSafe(db, "doctor_check_failed", {
                    component: "doctor",
                    operation: "permissions",
                    doctor_check_id: String(record.id ?? "unknown"),
                    ...errorTelemetryProperties("doctor check failed", "doctor_check_failed"),
                  });
                }
              }
              await sendTelemetryEventSafe(db, "doctor_completed", {
                component: "doctor",
                operation: "permissions",
                duration_bucket: durationBucket(Date.now() - startedAt),
              });
              printJson({
                app: getAppBundleInfo(),
                doctor,
              });
            } finally {
              db.close();
            }
          }
          return;
        case "status":
          {
            let daemonResponse: Awaited<ReturnType<typeof sendDaemonRequest>> | null = null;
            try {
              daemonResponse = await sendDaemonRequest({ command: "permissions-status" });
            } catch {
              // Fall back for development shells or older daemons that are not running yet.
            }
            if (daemonResponse && !isUnsupportedDaemonCommand(daemonResponse)) {
              if (!daemonResponse.ok) {
                throw new Error(daemonResponse.error ?? "Daemon permissions status failed");
              }
              printJson(daemonResponse.result ?? null);
              return;
            }
            const db = openCuedDatabaseReadOnly();
            try {
              printJson(
                await buildPermissionStatus({
                  mode: "passive",
                  db,
                }),
              );
            } finally {
              db.close();
            }
          }
          return;
        case "request": {
          const flags = rest.length > 0 ? rest : ["--all"];
          const scriptPath = resolvePermissionsScriptPath();
          printJson({
            app: getAppBundleInfo(),
            requested: flags,
            command: ["bash", scriptPath, ...flags],
          });
          execFileSync("bash", [scriptPath, ...flags], { stdio: "inherit" });
          return;
        }
        default:
          throw new Error(
            "Usage: cued permissions doctor | status | request [--all|--contacts|--full-disk-access]",
          );
      }
    case "status":
      try {
        response = await sendDaemonRequest({ command: "status" });
      } catch (error) {
        if (!isDaemonTimeout(error)) {
          throw error;
        }
        printJson(await buildLocalStatusFallback(error));
        return;
      }
      break;
    case "doctor":
      try {
        response = await sendDaemonRequest({ command: "doctor" });
      } catch (error) {
        if (!isDaemonTimeout(error)) {
          throw error;
        }
        printJson(await buildLocalDoctorFallback(error));
        return;
      }
      break;
    case "integrations":
      return runIntegrationCommand(subcommand, rest);
    case "attachments":
      switch (subcommand) {
        case "list":
          response = await sendDaemonRequest({
            command: "attachments-list",
            messageId: parseFlagValue(rest, "--message"),
            conversationId: parseFlagValue(rest, "--conversation"),
            platform: parseFlagValue(rest, "--platform"),
            accountKey: parseFlagValue(rest, "--account"),
            limit: Number.parseInt(parseFlagValue(rest, "--limit") ?? "", 10) || undefined,
          });
          break;
        case "fetch":
          if (!rest[0]) {
            throw new Error(
              "Usage: cued attachments fetch <attachment-id> [--variant original] [--max-bytes N] [--allow-large] [--no-extract]",
            );
          }
          response = await sendDaemonRequest({
            command: "attachment-fetch",
            attachmentId: rest[0],
            variant: parseFlagValue(rest.slice(1), "--variant"),
            maxBytes:
              Number.parseInt(parseFlagValue(rest.slice(1), "--max-bytes") ?? "", 10) || undefined,
            allowLarge: rest.includes("--allow-large"),
            extractText: !rest.includes("--no-extract"),
          });
          break;
        case "search":
          if (!rest[0]) {
            throw new Error(
              "Usage: cued attachments search <query> [--conversation ID] [--platform PLATFORM] [--account ACCOUNT] [--limit N]",
            );
          }
          response = await sendDaemonRequest({
            command: "attachments-search",
            query: rest[0],
            conversationId: parseFlagValue(rest.slice(1), "--conversation"),
            platform: parseFlagValue(rest.slice(1), "--platform"),
            accountKey: parseFlagValue(rest.slice(1), "--account"),
            limit: Number.parseInt(parseFlagValue(rest.slice(1), "--limit") ?? "", 10) || undefined,
          });
          break;
        default:
          throw new Error(
            "Usage: cued attachments list [--message ID] [--conversation ID] [--platform PLATFORM] [--account ACCOUNT] [--limit N] | cued attachments fetch <attachment-id> [--variant original] [--max-bytes N] [--allow-large] [--no-extract] | cued attachments search <query> [--conversation ID] [--platform PLATFORM] [--account ACCOUNT] [--limit N]",
          );
      }
      break;
    case "sync":
      if (subcommand === "run") {
        response = await sendDaemonRequest({
          command: "sync-run",
          source: rest[0],
        });
        break;
      }
      if (subcommand === "resume") {
        response = await sendDaemonRequest({ command: "sync-resume" });
        break;
      }
      throw new Error("Usage: cued sync run [source] | cued sync resume");
    case "contacts":
      return runContactsCommand(subcommand, rest);
    case "rebuild":
      response = await sendDaemonRequest({ command: "rebuild" });
      break;
    case "reset": {
      const sourceFlagIndex = [subcommand, ...rest].findIndex((value) => value === "--source");
      const source = sourceFlagIndex >= 0 ? [subcommand, ...rest][sourceFlagIndex + 1] : undefined;
      if (!source) {
        throw new Error("Usage: cued reset --source <source>");
      }
      response = await sendDaemonRequest({ command: "reset", source });
      break;
    }
    default:
      throw new Error(`Unknown command: ${command}`);
  }

  printDaemonResult(response);
}
