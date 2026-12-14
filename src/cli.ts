#!/usr/bin/env node

import { isDirectInvocation, isUnsupportedDaemonCommand, printJson } from "./cli-common.js";
import { isDaemonConnectionUnavailable, sendDaemonRequest } from "./client.js";
import { ensureCuedDirs } from "./core/config.js";
import { decodeHealth, HEALTH_QUERY } from "./runtime/health.js";

// Keep the two routine agent reads independent of the ORM, provider adapters and native helpers.
async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "health") {
    if (args.length) throw new Error("Usage: cued health");
    const live = await sendDaemonRequest({ command: "health" });
    // Older daemons can answer the same read through their SQL endpoint.
    const fallback = isUnsupportedDaemonCommand(live);
    const response = fallback
      ? await sendDaemonRequest({ command: "sql", query: HEALTH_QUERY })
      : live;
    if (!response.ok) throw new Error(response.error ?? "Daemon health check failed");
    console.log(JSON.stringify(fallback ? decodeHealth(response.result) : response.result));
    return;
  }
  if (command === "sql") {
    const query = args.join(" ").trim();
    if (!query) {
      throw new Error("Usage: cued sql <query>");
    }
    let daemonResponse: Awaited<ReturnType<typeof sendDaemonRequest>> | null = null;
    try {
      daemonResponse = await sendDaemonRequest({ command: "sql", query });
    } catch (error) {
      // A timed-out query may still be running on the worker. Never run it twice.
      if (!isDaemonConnectionUnavailable(error)) throw error;
    }
    if (daemonResponse && !isUnsupportedDaemonCommand(daemonResponse)) {
      if (!daemonResponse.ok) {
        throw new Error(daemonResponse.error ?? "Daemon SQL query failed");
      }
      printJson(daemonResponse.result ?? null);
      return;
    }
    const { openExistingCuedDatabase } = await import("./db/database.js");
    const db = openExistingCuedDatabase(undefined, { readonly: true });
    try {
      printJson(db.executeReadOnlySql(query));
    } finally {
      db.close();
    }
    return;
  }
  // Projection starts a fresh process for each batch. Skip the daemon and provider imports.
  if (command === "__projection-worker") {
    const { runProjectionWorkerFromEnv } = await import("./runtime/projection/worker.js");
    ensureCuedDirs();
    await runProjectionWorkerFromEnv();
    return;
  }
  const { runCommand } = await import("./cli-commands.js");
  await runCommand();
}

if (isDirectInvocation(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
