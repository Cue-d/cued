import { readFileSync } from "node:fs";
import { parseFlagValue, printDaemonResult, printJson } from "./cli-common.js";
import { sendDaemonRequest } from "./client.js";
import { openCuedDatabase, openCuedDatabaseReadOnly } from "./db/database.js";

function parseIntegerFlag(args: string[], flag: string): number | undefined {
  const raw = parseFlagValue(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${flag} must be an integer.`);
  }
  return Number(raw);
}

function parseJsonFlag(args: string[], flag: string): unknown {
  const raw = parseFlagValue(args, flag);
  if (raw === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(
      `${flag} must be valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseFreeTextArgument(args: string[], startIndex: number): string | undefined {
  const bodyTokens = args.slice(startIndex).filter((value, index, values) => {
    if (value.startsWith("--")) {
      return false;
    }
    const previous = index > 0 ? values[index - 1] : undefined;
    return previous === undefined || !previous.startsWith("--");
  });
  return bodyTokens.length > 0 ? bodyTokens.join(" ") : undefined;
}

function parseContactMergeBatchFile(path: string): Array<{
  primaryContactId: string;
  secondaryContactId: string;
  reason?: string | null;
}> {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("Merge batch file must contain a JSON array.");
  }
  return parsed.map((value, index) => {
    if (!value || typeof value !== "object") {
      throw new Error(`Merge batch item ${index} must be an object.`);
    }
    const item = value as Record<string, unknown>;
    if (typeof item.primaryContactId !== "string" || typeof item.secondaryContactId !== "string") {
      throw new Error(
        `Merge batch item ${index} must include primaryContactId and secondaryContactId strings.`,
      );
    }
    if (item.reason !== undefined && item.reason !== null && typeof item.reason !== "string") {
      throw new Error(`Merge batch item ${index} reason must be a string when provided.`);
    }
    return {
      primaryContactId: item.primaryContactId,
      secondaryContactId: item.secondaryContactId,
      reason: item.reason ?? null,
    };
  });
}

export async function runContactsCommand(
  subcommand: string | undefined,
  rest: string[],
): Promise<void> {
  if (subcommand === "memory" || subcommand === "memories") {
    const memoryCommand = rest[0];
    const args = rest.slice(1);
    const db = openCuedDatabase();
    try {
      switch (memoryCommand) {
        case "add": {
          const contactId = args[0];
          const body = parseFlagValue(args, "--body") ?? parseFreeTextArgument(args, 1);
          if (!contactId || !body) {
            throw new Error(
              "Usage: cued contacts memory add <contact-id> <memory> [--source SOURCE] [--confidence 0-100] [--evidence JSON] [--supersedes MEMORY_ID]",
            );
          }
          printJson(
            db.addContactMemory({
              contactId,
              body,
              sourceKind: parseFlagValue(args, "--source") ?? "agent",
              evidence: parseJsonFlag(args, "--evidence"),
              confidence: parseIntegerFlag(args, "--confidence") ?? null,
              supersedesMemoryId: parseFlagValue(args, "--supersedes") ?? null,
              createdBy: parseFlagValue(args, "--created-by") ?? "cued-cli",
            }),
          );
          return;
        }
        case "list": {
          const contactId = args[0];
          if (!contactId) {
            throw new Error("Usage: cued contacts memory list <contact-id> [--all] [--limit N]");
          }
          const includeAll = args.includes("--all") || args.includes("--include-stale");
          const explicitLimit = parseIntegerFlag(args, "--limit");
          printJson(
            db.listContactMemories({
              contactId,
              limit: explicitLimit,
              all: explicitLimit === undefined,
              includeStale: includeAll,
            }),
          );
          return;
        }
        case "invalidate":
        case "stale": {
          const memoryId = args[0];
          if (!memoryId) {
            throw new Error("Usage: cued contacts memory invalidate <memory-id>");
          }
          printJson(db.markContactMemoryStale(memoryId));
          return;
        }
        default:
          throw new Error(
            "Usage: cued contacts memory add <contact-id> <memory> [--source SOURCE] [--confidence 0-100] [--evidence JSON] [--supersedes MEMORY_ID] | cued contacts memory list <contact-id> [--all] [--limit N] | cued contacts memory invalidate <memory-id>",
          );
      }
    } finally {
      db.close();
    }
  }
  if (subcommand === "merge-batch") {
    const batchPath = rest[0];
    if (!batchPath) {
      throw new Error("Usage: cued contacts merge-batch <merges.json> [--apply]");
    }
    const merges = parseContactMergeBatchFile(batchPath);
    const apply = rest.includes("--apply");
    if (!apply) {
      const db = openCuedDatabaseReadOnly();
      try {
        const decisions = db.planContactMergeDecisions(merges);
        printJson({
          applied: false,
          mergeCount: decisions.length,
          decisions,
        });
      } finally {
        db.close();
      }
      return;
    }
    return printDaemonResult(
      await sendDaemonRequest({
        command: "contacts-merge-batch",
        merges,
        apply: true,
      }),
    );
  }
  if (subcommand !== "merge" || !rest[0] || !rest[1]) {
    throw new Error(
      "Usage: cued contacts merge <primary-contact-id> <secondary-contact-id> [--reason TEXT] | cued contacts merge-batch <merges.json> [--apply] | cued contacts memory add|list|invalidate ...",
    );
  }
  return printDaemonResult(
    await sendDaemonRequest({
      command: "contacts-merge",
      primaryContactId: rest[0],
      secondaryContactId: rest[1],
      reason: parseFlagValue(rest.slice(2), "--reason"),
    }),
  );
}
