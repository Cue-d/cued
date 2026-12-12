import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIST_ROOT = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DIST_ROOT, "..");

export function resolveBundledScriptPath(scriptName: string): string | null {
  const candidates = [
    process.env.CUED_BUNDLED_SCRIPT_ROOT
      ? join(process.env.CUED_BUNDLED_SCRIPT_ROOT, scriptName)
      : null,
    join(DIST_ROOT, "../scripts", scriptName),
  ].filter((value): value is string => Boolean(value));

  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function resolvePermissionsScriptPath(): string {
  return (
    resolveBundledScriptPath("request-macos-access.sh") ??
    join(REPO_ROOT, "scripts", "request-macos-access.sh")
  );
}

export function normalizeInvocationPath(path: string): string {
  try {
    return existsSync(path) ? realpathSync(path) : resolve(path);
  } catch {
    return resolve(path);
  }
}

export function isDirectInvocation(
  moduleUrl: string,
  argvPath: string | undefined = process.argv[1],
): boolean {
  if (argvPath === undefined) {
    return false;
  }

  return normalizeInvocationPath(fileURLToPath(moduleUrl)) === normalizeInvocationPath(argvPath);
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function isUnsupportedDaemonCommand(response: { ok: boolean; error?: string }): boolean {
  return !response.ok && response.error === "Unsupported command";
}

export function parseFlagValue(args: string[], flag: string): string | undefined {
  const index = args.findIndex((value) => value === flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export function printDaemonResult(response: {
  ok: boolean;
  error?: string;
  result?: unknown;
}): void {
  if (!response.ok) throw new Error(response.error ?? "Daemon request failed");
  printJson(response.result ?? null);
}
