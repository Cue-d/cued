import { existsSync } from "node:fs";
import {
  isUnsupportedDaemonCommand,
  parseFlagValue,
  printDaemonResult,
  printJson,
} from "./cli-common.js";
import { sendDaemonRequest } from "./client.js";
import { CUED_SOCKET_PATH } from "./core/config.js";
import { openCuedDatabase } from "./db/database.js";
import { IntegrationAuthService } from "./platforms/core/auth/service.js";
import {
  getPlatformFeatureMatrixRow,
  getPlatformFutureFeatureNotes,
  getPlatformHelperRequirements,
  getPlatformPermissionRequirements,
  getSupportedHostOsForPlatform,
  isOnboardingVisiblePlatform,
  PLATFORM_VALUES,
  platformSupportsMultipleAccounts,
} from "./platforms/core/types.js";
import { emitAuthenticatedHook } from "./runtime/daemon/hook-events.js";

async function handleLocalIntegrationCommand(
  subcommand: string | undefined,
  rest: string[],
): Promise<unknown> {
  if (subcommand === "capabilities") {
    return PLATFORM_VALUES.map((platform) => ({
      platform,
      supportedHostOs: getSupportedHostOsForPlatform(platform),
      onboardingVisible: isOnboardingVisiblePlatform(platform),
      supportsMultipleAccounts: platformSupportsMultipleAccounts(platform),
      permissionRequirements: getPlatformPermissionRequirements(platform),
      helperRequirements: getPlatformHelperRequirements(platform),
      features: getPlatformFeatureMatrixRow(platform),
      futureFeatures: getPlatformFutureFeatureNotes(platform),
    }));
  }

  const db = openCuedDatabase();
  const service = new IntegrationAuthService(db);
  try {
    switch (subcommand) {
      case "list":
      case "status":
        return service.listStatus();
      case "refresh":
        return await service.refresh();
      case "connect": {
        if (!rest[0]) {
          throw new Error("Usage: cued integrations connect <platform> [account]");
        }
        return await service.connectLocally(rest[0], rest[1], {
          emitAuthenticatedHook: (platform, accountKey) =>
            emitAuthenticatedHook(db, platform, accountKey),
        });
      }
      case "disconnect":
      case "remove":
      case "enable":
      case "disable":
        if (!rest[0])
          throw new Error(`Usage: cued integrations ${subcommand} <platform> [account]`);
        return service[subcommand](rest[0], rest[1]);
      default:
        throw new Error(service.usage());
    }
  } finally {
    db.close();
  }
}

export async function runIntegrationCommand(
  subcommand: string | undefined,
  rest: string[],
): Promise<void> {
  if (subcommand === "capabilities" || !existsSync(CUED_SOCKET_PATH)) {
    printJson(await handleLocalIntegrationCommand(subcommand, rest));
    return;
  }
  let response: Awaited<ReturnType<typeof sendDaemonRequest>>;
  switch (subcommand) {
    case "list":
    case "status":
      response = await sendDaemonRequest({ command: "integrations-list" });
      break;
    case "refresh":
      response = await sendDaemonRequest({ command: "integrations-refresh" });
      break;
    case "interaction":
      if (rest[0] === "start") {
        response = await sendDaemonRequest({
          command: "integrations-interaction-start",
          sessionId: parseFlagValue(rest, "--session-id"),
          ttlMs: Number.parseInt(parseFlagValue(rest, "--ttl-ms") ?? "", 10) || undefined,
        });
        break;
      }
      if (rest[0] === "end") {
        response = await sendDaemonRequest({
          command: "integrations-interaction-end",
          sessionId: parseFlagValue(rest, "--session-id"),
        });
        break;
      }
      throw new Error(
        "Usage: cued integrations interaction start [--session-id <id>] [--ttl-ms <ms>] | end [--session-id <id>]",
      );

    case "connect":
    case "disconnect":
    case "remove":
    case "enable":
    case "disable":
      if (!rest[0]) throw new Error(`Usage: cued integrations ${subcommand} <platform> [account]`);
      response = await sendDaemonRequest({
        command: `integrations-${subcommand}`,
        platform: rest[0],
        accountKey: rest[1],
      });
      break;
    default:
      throw new Error(IntegrationAuthService.usageText());
  }
  if (subcommand !== "interaction" && isUnsupportedDaemonCommand(response)) {
    printJson(await handleLocalIntegrationCommand(subcommand, rest));
    return;
  }
  printDaemonResult(response);
}
