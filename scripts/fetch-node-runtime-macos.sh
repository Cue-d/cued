#!/usr/bin/env bash

set -euo pipefail

if [[ $# -ne 2 || ! "$1" =~ ^(arm64|x64)$ ]]; then
  echo "Usage: bash scripts/fetch-node-runtime-macos.sh <arm64|x64> <destination>" >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_VERSION="$(<"$ROOT_DIR/.nvmrc")"
DIST_NAME="node-v${NODE_VERSION}-darwin-$1"
ARCHIVE="$DIST_NAME.tar.gz"
EXPECTED="$(awk -v file="$ARCHIVE" '$2 == file { print $1 }' "$ROOT_DIR/scripts/packaging/node-runtime.sha256")"
if [[ ! "$EXPECTED" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Missing or invalid checksum for $ARCHIVE" >&2
  exit 1
fi

# Cache only the archive. Verify it on every build before extracting into the app.
CACHE_DIR="${CUED_NODE_RUNTIME_CACHE_DIR:-${TMPDIR:-/tmp}/cued-node-runtime}"
mkdir -p "$CACHE_DIR"
ARCHIVE_PATH="$CACHE_DIR/$ARCHIVE"
verified() {
  [[ -f "$1" && "$(shasum -a 256 < "$1" | awk '{print $1}')" == "$EXPECTED" ]]
}

if ! verified "$ARCHIVE_PATH"; then
  download="$(mktemp "$CACHE_DIR/.download.XXXXXX")"
  trap 'rm -f "$download"' EXIT
  curl --proto '=https' --proto-redir '=https' -fsSL \
    "https://nodejs.org/dist/v${NODE_VERSION}/$ARCHIVE" -o "$download"
  if ! verified "$download"; then
    echo "Checksum mismatch for $ARCHIVE" >&2
    exit 1
  fi
  mv "$download" "$ARCHIVE_PATH"
fi

# npm and Corepack are build tools. Only Node and its license ship.
mkdir -p "$2"
tar -xzf "$ARCHIVE_PATH" -C "$2" --strip-components 1 "$DIST_NAME/bin/node" "$DIST_NAME/LICENSE"
