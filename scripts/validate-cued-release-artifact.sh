#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_BUNDLE="${1:-$ROOT_DIR/native/macos/dist/Cued.app}"
if [[ ! -d "$APP_BUNDLE" ]]; then
  echo "Cued.app not found at $APP_BUNDLE" >&2
  exit 1
fi

APP_BUNDLE="$(cd "$APP_BUNDLE" && pwd)"
CLI_PATH="$APP_BUNDLE/Contents/Resources/cued-cli"
INFO_PLIST="$APP_BUNDLE/Contents/Info.plist"
RUNTIME_PATH="$APP_BUNDLE/Contents/Resources/cued-runtime"
RESOURCES_PATH="$APP_BUNDLE/Contents/Resources"
SKILL_PATH="$APP_BUNDLE/Contents/Resources/skills/cued/SKILL.md"
EXPECTED_VERSION="${CUED_RELEASE_VERSION:-$(node -p "require(process.argv[1]).version" "$ROOT_DIR/package.json")}"
EXPECTED_TAG="${CUED_RELEASE_TAG:-v$EXPECTED_VERSION}"

if [[ ! -f "$CLI_PATH" ]]; then
  echo "Bundled cued-cli not found at $CLI_PATH" >&2
  exit 1
fi

if [[ ! -f "$SKILL_PATH" ]]; then
  echo "Bundled Cued skill missing at $SKILL_PATH" >&2
  exit 1
fi

if [[ ! -d "$RUNTIME_PATH/dist" || ! -d "$RUNTIME_PATH/node_modules" ]]; then
  echo "Bundled runtime is missing compiled JS or production dependencies at $RUNTIME_PATH" >&2
  exit 1
fi

for executable_path in \
  "$RESOURCES_PATH/scripts/request-macos-access.sh" \
  "$RESOURCES_PATH/helpers/cued-native-helper" \
  "$RESOURCES_PATH/helpers/cued-slack-helper" \
  "$RESOURCES_PATH/helpers/cued-whatsapp-helper"; do
  if [[ ! -x "$executable_path" ]]; then
    echo "Bundled executable missing or not executable: $executable_path" >&2
    exit 1
  fi
done

# Signal is downloaded on demand; its installer and pinned manifest must ship.
if [[ ! -f "$RESOURCES_PATH/scripts/fetch-signal-cli-macos.sh" ]]; then
  echo "Bundled Signal runtime installer is missing" >&2
  exit 1
fi

if ! cmp -s "$ROOT_DIR/scripts/packaging/signal-runtime.json" \
  "$RESOURCES_PATH/scripts/packaging/signal-runtime.json"; then
  echo "Bundled Signal runtime manifest is missing or differs from release pins" >&2
  exit 1
fi

# Builds may still opt into a bundled Signal runtime.
if [[ -d "$RESOURCES_PATH/helpers/signal-cli" && \
  ! -x "$RESOURCES_PATH/helpers/signal-cli/cued-signal-cli" ]]; then
  echo "Bundled Signal runtime is missing its executable launcher" >&2
  exit 1
fi

# Sign-in windows use an installed browser, or a Chromium downloaded on demand from this pin.
if ! cmp -s "$ROOT_DIR/scripts/packaging/chromium-runtime.json" \
  "$RESOURCES_PATH/scripts/packaging/chromium-runtime.json"; then
  echo "Bundled Chromium download manifest is missing or differs from release pins" >&2
  exit 1
fi

if [[ -e "$RESOURCES_PATH/runtime/chromium" ]]; then
  echo "Chromium must not be bundled: found $RESOURCES_PATH/runtime/chromium" >&2
  exit 1
fi

bundled_browser="$(find "$APP_BUNDLE/Contents" \( -name 'Google Chrome for Testing*.app' \
  -o -name 'Chromium*.app' -o -name 'chrome-mac*' -o -name 'ms-playwright' \) -print -quit)"
if [[ -n "$bundled_browser" ]]; then
  echo "Chromium must not be bundled: found $bundled_browser" >&2
  exit 1
fi

for forbidden_path in \
  "$RUNTIME_PATH/scripts" \
  "$RUNTIME_PATH/src" \
  "$RUNTIME_PATH/native" \
  "$RUNTIME_PATH/skills" \
  "$RUNTIME_PATH/docs" \
  "$RUNTIME_PATH/bin" \
  "$RUNTIME_PATH/google-oauth-assets" \
  "$RUNTIME_PATH/packaging" \
  "$RUNTIME_PATH/.github" \
  "$RUNTIME_PATH/.husky" \
  "$RUNTIME_PATH/.turbo" \
  "$RUNTIME_PATH/AGENTS.md" \
  "$RUNTIME_PATH/CLAUDE.md" \
  "$RUNTIME_PATH/CONTRIBUTING.md" \
  "$RUNTIME_PATH/CODE_OF_CONDUCT.md" \
  "$RUNTIME_PATH/PRIVACY.md" \
  "$RUNTIME_PATH/ROADMAP.md" \
  "$RUNTIME_PATH/SECURITY.md" \
  "$RUNTIME_PATH/biome.json" \
  "$RUNTIME_PATH/pnpm-workspace.yaml" \
  "$RUNTIME_PATH/tsconfig.json" \
  "$RUNTIME_PATH/tsconfig.base.json" \
  "$RUNTIME_PATH/tsconfig.build.json" \
  "$RUNTIME_PATH/vitest.config.ts" \
  "$RUNTIME_PATH/.env.example" \
  "$RUNTIME_PATH/.nvmrc"; do
  if [[ -e "$forbidden_path" ]]; then
    echo "Development-only file shipped in bundled runtime: $forbidden_path" >&2
    exit 1
  fi
done

if find "$RUNTIME_PATH/dist" -type f \( -name '*.test.js' -o -name '*.js.map' \) | grep -q .; then
  echo "Bundled runtime contains test files or source maps under $RUNTIME_PATH/dist" >&2
  exit 1
fi

# The runtime is bundled (scripts/bundle-cued-runtime.mjs): every process or thread entry
# point must exist at the path code starts it from, and node_modules holds only the packages
# that cannot be bundled.
entry_points="$(CUED_RUNTIME_BUNDLER="$ROOT_DIR/scripts/bundle-cued-runtime.mjs" node --input-type=module -e '
  // A file URL, so a checkout path containing "#" or "?" is not read as a fragment or query.
  import { pathToFileURL } from "node:url";
  const { RUNTIME_ENTRY_POINTS } = await import(pathToFileURL(process.env.CUED_RUNTIME_BUNDLER).href);
  for (const entry of RUNTIME_ENTRY_POINTS) console.log(entry.replace(/\.ts$/, ".js"));
')"
if [[ -z "$entry_points" ]]; then
  echo "Could not read the runtime entry points from scripts/bundle-cued-runtime.mjs" >&2
  exit 1
fi
while IFS= read -r entry_point; do
  if [[ ! -f "$RUNTIME_PATH/dist/$entry_point" ]]; then
    echo "Bundled runtime is missing entry point dist/$entry_point" >&2
    exit 1
  fi
done <<< "$entry_points"

shipped_packages="$(cd "$RUNTIME_PATH/node_modules" && find . -mindepth 1 -maxdepth 1 | sed 's|^\./||' | sort | tr '\n' ' ')"
if [[ "$shipped_packages" != "better-sqlite3-multiple-ciphers bindings file-uri-to-path playwright-core " ]]; then
  echo "Unexpected packages in bundled node_modules: $shipped_packages" >&2
  exit 1
fi

if [[ ! -f "$RUNTIME_PATH/node_modules/better-sqlite3-multiple-ciphers/build/Release/better_sqlite3.node" ]]; then
  echo "Bundled runtime is missing the better-sqlite3 native addon" >&2
  exit 1
fi

BUNDLED_NODE="$RESOURCES_PATH/runtime/node/bin/node"
if [[ "$("$BUNDLED_NODE" -p 'process.versions.node')" != "$(<"$ROOT_DIR/.nvmrc")" ]]; then
  echo "Bundled Node version differs from .nvmrc" >&2
  exit 1
fi

# Load the shipped native addon with the shipped Node ABI.
(cd "$RUNTIME_PATH" && "$BUNDLED_NODE" -e '
  const Database = require("better-sqlite3-multiple-ciphers");
  const db = new Database(":memory:");
  db.prepare("SELECT 1").get();
  db.close();
')

if find "$RUNTIME_PATH" \( -type l -o -name '*.d.ts' -o -name '*.map' -o -name '*.ts' \) | grep -q .; then
  echo "Bundled runtime contains symlinks, TypeScript sources, declarations or source maps" >&2
  exit 1
fi

BUNDLE_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$INFO_PLIST")"
if [[ "$BUNDLE_VERSION" != "$EXPECTED_VERSION" ]]; then
  echo "Bundle version mismatch: expected $EXPECTED_VERSION, found $BUNDLE_VERSION" >&2
  exit 1
fi

HELP_OUTPUT="$("$CLI_PATH" help)"
if [[ "$HELP_OUTPUT" != *"cued skill install-global|status"* ]]; then
  echo "Bundled cued-cli help is missing the skill command" >&2
  exit 1
fi

SKILL_STATUS_OUTPUT="$("$CLI_PATH" skill status)"
if [[ "$SKILL_STATUS_OUTPUT" != *'"status"'* ]]; then
  echo "Bundled cued-cli skill status returned unexpected output" >&2
  exit 1
fi

echo "Validated $APP_BUNDLE for tag $EXPECTED_TAG and version $EXPECTED_VERSION"
