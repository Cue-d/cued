import { isUnsupportedDaemonCommand, parseFlagValue, printJson } from "./cli-common.js";
import { isDaemonConnectionUnavailable, sendDaemonRequest } from "./client.js";
import { getCurrentAppVersion } from "./core/app-metadata.js";
import { openCuedDatabase } from "./db/database.js";
import { getTelemetryStatus, sendTelemetryEvent, setTelemetryEnabled } from "./telemetry/client.js";
import { sendTelemetryEventSafe } from "./telemetry/context.js";

export async function runTelemetryCommand(
  subcommand: string | undefined,
  rest: string[],
): Promise<void> {
  if (subcommand === "app-launched") {
    const response = await sendDaemonRequest({
      command: "telemetry-app-launched",
      appVersion: getCurrentAppVersion(),
    }).catch((error) => {
      // A timed-out daemon may already have recorded the event.
      if (!isDaemonConnectionUnavailable(error)) {
        throw error;
      }
      return null;
    });
    if (response && !isUnsupportedDaemonCommand(response)) {
      if (!response.ok) {
        throw new Error(response.error ?? "Daemon launch telemetry request failed");
      }
      printJson(response.result);
      return;
    }
  }
  const db = openCuedDatabase();
  try {
    switch (subcommand) {
      case "status":
        printJson(getTelemetryStatus(db));
        return;
      case "enable":
        setTelemetryEnabled(db, true);
        await sendTelemetryEventSafe(db, "diagnostics_opt_in_changed", {
          component: "telemetry",
          operation: "set_enabled",
          enabled: true,
        });
        printJson(getTelemetryStatus(db));
        return;
      case "disable":
        setTelemetryEnabled(db, false);
        printJson(getTelemetryStatus(db));
        return;
      case "app-launched":
        await sendTelemetryEventSafe(db, "app_launched", {
          component: "native_app",
          operation: "launch",
        });
        printJson({ ok: true });
        return;
      case "permission-requested": {
        const permissionKind = parseFlagValue(rest, "--kind") ?? "unknown";
        await sendTelemetryEventSafe(db, "permission_requested", {
          component: "permissions",
          operation: "request",
          permission_kind: permissionKind,
        });
        printJson({ ok: true });
        return;
      }
      case "rollback-started":
      case "rollback-completed":
      case "rollback-failed": {
        const eventName =
          subcommand === "rollback-started"
            ? "rollback_started"
            : subcommand === "rollback-completed"
              ? "rollback_completed"
              : "rollback_failed";
        await sendTelemetryEventSafe(db, eventName, {
          component: "updater",
          operation: "rollback",
          update_stage: subcommand.replace("rollback-", ""),
          target_version: parseFlagValue(rest, "--target-version") ?? getCurrentAppVersion(),
        });
        printJson({ ok: true });
        return;
      }
      case "smoke":
        printJson(
          await sendTelemetryEvent(db, "sync_failed", {
            platform: "imessage",
            subsystem: "sync",
            error_code: "cli_smoke",
            fingerprint: "0123456789abcdef0123456789abcdef",
            test_event: true,
          }),
        );
        return;
      default:
        throw new Error(
          "Usage: cued telemetry status | enable | disable | app-launched | permission-requested --kind KIND | rollback-started|rollback-completed|rollback-failed [--target-version VERSION] | smoke",
        );
    }
  } finally {
    db.close();
  }
}
