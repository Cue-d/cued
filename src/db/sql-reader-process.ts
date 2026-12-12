// This process holds only a read connection. The daemon can stop it even when SQLite
// is inside a synchronous native call and cannot service JS cancellation callbacks.
import { executeReadOnlySql } from "./raw-queries.js";
import { openSqliteDatabase } from "./sqlite.js";

const db = openSqliteDatabase(process.argv[2]!, { readonly: true });
db.pragma("cache_size = -4000");
process.on("message", (query: string) => {
  try {
    process.send?.({ ok: true, result: executeReadOnlySql(db, query) });
  } catch (error) {
    process.send?.({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
process.once("disconnect", () => process.exit(0));
