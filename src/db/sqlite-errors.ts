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
