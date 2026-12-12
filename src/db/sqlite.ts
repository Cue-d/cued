import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import Database from "better-sqlite3-multiple-ciphers";
import { ensureCuedDirs } from "../core/config.js";
import { CUED_DB_KEYCHAIN_SERVICE, CUED_LEGACY_DB_KEYCHAIN_SERVICES } from "../core/identity.js";

const DB_KEYCHAIN_ACCOUNT = "local-db-key";

type SQLiteOpenOptions = {
  readonly?: boolean;
};

function quotePragmaValue(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function applyKey(sqlite: Database.Database, key: string): void {
  sqlite.pragma(`key=${quotePragmaValue(key)}`);
}

function verifyReadable(sqlite: Database.Database): void {
  sqlite.prepare("SELECT count(*) AS count FROM sqlite_master").get();
}

function tryVerifyReadable(sqlite: Database.Database): boolean {
  try {
    verifyReadable(sqlite);
    return true;
  } catch {
    return false;
  }
}

function hardenDbPaths(dbPath: string): void {
  const candidatePaths = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  for (const path of candidatePaths) {
    if (!existsSync(path)) {
      continue;
    }
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best effort only.
    }
  }
}

function loadOrCreateDatabaseKey(): string {
  const existingKey = loadExistingDatabaseKey();
  if (existingKey) {
    if (shouldUseKeychainBackedDatabaseKey()) {
      migrateDatabaseKeyToCurrentService();
    }
    return existingKey;
  }

  return createAndStoreDatabaseKey();
}

function loadExistingDatabaseKey(): string | null {
  return loadExistingDatabaseKeyCandidates()[0] ?? null;
}

function loadExistingDatabaseKeyCandidates(): string[] {
  const configuredKey = process.env.CUED_DB_KEY?.trim();
  if (configuredKey) {
    return [configuredKey];
  }
  const vitestWorkerKey = process.env.VITEST_WORKER_ID?.trim();
  if (vitestWorkerKey) {
    return [`vitest-worker-${vitestWorkerKey}`];
  }

  const keys: string[] = [];
  const services = [CUED_DB_KEYCHAIN_SERVICE, ...CUED_LEGACY_DB_KEYCHAIN_SERVICES];
  for (const service of services) {
    try {
      const key = execFileSync(
        "security",
        ["find-generic-password", "-s", service, "-a", DB_KEYCHAIN_ACCOUNT, "-w"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ).trim();
      if (key.length > 0) {
        keys.push(key);
      }
    } catch {
      // Try the next known service name.
    }
  }
  return keys;
}

function shouldUseKeychainBackedDatabaseKey(): boolean {
  return !process.env.CUED_DB_KEY?.trim() && !process.env.VITEST_WORKER_ID?.trim();
}

function loadDatabaseKeyFromService(service: string): string | null {
  try {
    const key = execFileSync(
      "security",
      ["find-generic-password", "-s", service, "-a", DB_KEYCHAIN_ACCOUNT, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    return key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

function storeDatabaseKey(key: string): void {
  const addArgs = [
    "add-generic-password",
    "-s",
    CUED_DB_KEYCHAIN_SERVICE,
    "-a",
    DB_KEYCHAIN_ACCOUNT,
    "-w",
    key,
  ];

  try {
    execFileSync("security", ["add-generic-password", "-U", ...addArgs.slice(1)], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    return;
  } catch (error) {
    if (loadDatabaseKeyFromService(CUED_DB_KEYCHAIN_SERVICE) === key) {
      return;
    }

    try {
      execFileSync(
        "security",
        ["delete-generic-password", "-s", CUED_DB_KEYCHAIN_SERVICE, "-a", DB_KEYCHAIN_ACCOUNT],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
    } catch {
      // Missing or concurrently deleted; the add below will decide whether this is recoverable.
    }

    try {
      execFileSync("security", addArgs, { stdio: ["ignore", "ignore", "pipe"] });
      return;
    } catch {
      if (loadDatabaseKeyFromService(CUED_DB_KEYCHAIN_SERVICE) === key) {
        return;
      }
      throw error;
    }
  }
}

function createAndStoreDatabaseKey(): string {
  const key = randomBytes(32).toString("hex");
  try {
    storeDatabaseKey(key);
  } catch {
    const existingKey = loadExistingDatabaseKey();
    if (existingKey && existingKey.length > 0) {
      return existingKey;
    }
    throw new Error("Failed to create or load the Cued database encryption key");
  }
  return key;
}

function migrateDatabaseKeyToCurrentService(): boolean {
  const key = loadExistingDatabaseKey();
  if (!key) {
    return false;
  }
  try {
    const key = execFileSync(
      "security",
      ["find-generic-password", "-s", CUED_DB_KEYCHAIN_SERVICE, "-a", DB_KEYCHAIN_ACCOUNT, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    if (key.length > 0) {
      return false;
    }
  } catch {
    storeDatabaseKey(key);
    return true;
  }
  return false;
}

/** A storage outage affects the database, even if only one statement failed. */
export function isSqliteStorageError(error: unknown): boolean {
  // Drizzle may wrap a driver error as the query error's cause.
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (
      "code" in error &&
      typeof error.code === "string" &&
      /^SQLITE_(FULL|CANTOPEN|IOERR)(?:_|$)/.test(error.code)
    ) {
      return true;
    }
    seen.add(error);
    error = error.cause;
  }
  return false;
}

/** Whether a statement failed because another connection holds the lock it needs. */
export function isSqliteBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /sqlite_(busy|locked)|database is locked|database is busy/i.test(message);
}

export function openSqliteDatabase(
  dbPath: string,
  options: SQLiteOpenOptions = {},
): Database.Database {
  ensureCuedDirs();
  const openOptions = options.readonly ? { readonly: true, fileMustExist: true } : undefined;

  if (!existsSync(dbPath)) {
    const key = loadOrCreateDatabaseKey();
    const sqlite = new Database(dbPath, openOptions);
    if (!options.readonly) {
      applyKey(sqlite, key);
      hardenDbPaths(dbPath);
    }
    return sqlite;
  }

  let sqlite = new Database(dbPath, openOptions);
  if (tryVerifyReadable(sqlite)) {
    if (options.readonly) {
      hardenDbPaths(dbPath);
      return sqlite;
    }

    const key = loadOrCreateDatabaseKey();
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    sqlite.pragma("journal_mode=DELETE");
    sqlite.pragma(`rekey=${quotePragmaValue(key)}`);
    sqlite.close();

    sqlite = new Database(dbPath, openOptions);
    applyKey(sqlite, key);
    verifyReadable(sqlite);
    hardenDbPaths(dbPath);
    return sqlite;
  }

  sqlite.close();
  const keys = loadExistingDatabaseKeyCandidates();
  if (keys.length === 0) {
    throw new Error("Failed to load the Cued database encryption key for an existing encrypted DB");
  }

  for (const key of keys) {
    sqlite = new Database(dbPath, openOptions);
    try {
      applyKey(sqlite, key);
      verifyReadable(sqlite);
      if (!options.readonly && shouldUseKeychainBackedDatabaseKey()) {
        try {
          storeDatabaseKey(key);
        } catch {
          // The database is already readable with this key. Current-service Keychain migration is best effort.
        }
      }
      hardenDbPaths(dbPath);
      return sqlite;
    } catch (error) {
      sqlite.close();
      if (key === keys[keys.length - 1]) {
        throw error;
      }
    }
  }

  throw new Error("Failed to load the Cued database encryption key for an existing encrypted DB");
}
