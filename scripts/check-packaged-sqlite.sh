#!/usr/bin/env bash
set -euo pipefail

# The build host and the app can use different Node ABIs. Opening a database
# exercises the native addon, which is loaded lazily after require().
resources="${1:?Pass the path to Cued.app}/Contents/Resources"
"$resources/runtime/node/bin/node" -e '
  const Database = require(require("node:path").resolve(process.argv[1]));
  const db = new Database(":memory:");
  db.prepare("SELECT 1").get();
  db.close();
' "$resources/cued-runtime/node_modules/better-sqlite3-multiple-ciphers" || {
  echo "Packaged SQLite failed. Use the Node version in .nvmrc, rebuild native dependencies, and rebuild the app." >&2
  exit 1
}
