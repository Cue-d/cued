#!/usr/bin/env bash

set -euo pipefail
shopt -s nullglob

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DISPLAY_NAME="Cued"
APP_BUNDLE_NAME="${APP_DISPLAY_NAME}.app"
APP_EXECUTABLE_NAME="CuedDaemon"
SWIFT_PACKAGE_DIR="$ROOT_DIR/native/macos/CuedNative"
SWIFT_BINARY="$SWIFT_PACKAGE_DIR/.build/release/CuedNative"
APP_DIST_DIR="${CUED_APP_DIST_DIR:-$ROOT_DIR/native/macos/dist}"
APP_BUNDLE="$APP_DIST_DIR/${APP_BUNDLE_NAME}"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
RUNTIME_DIR="$RESOURCES_DIR/cued-runtime"
RUNTIME_NODE_ROOT="$RESOURCES_DIR/runtime/node"
RUNTIME_NODE_BIN_DIR="$RUNTIME_NODE_ROOT/bin"
HELPERS_DIR="$RESOURCES_DIR/helpers"
HELPER_NAME="cued-native-helper"
SIGNAL_FETCH_SCRIPT="$ROOT_DIR/scripts/fetch-signal-cli-macos.sh"
NODE_RUNTIME_FETCH_SCRIPT="$ROOT_DIR/scripts/fetch-node-runtime-macos.sh"
JIT_RUNTIME_ENTITLEMENTS="$ROOT_DIR/scripts/packaging/jit-runtime.entitlements.plist"
APP_PERMISSIONS_ENTITLEMENTS="$ROOT_DIR/scripts/packaging/app-permissions.entitlements.plist"
SIGNAL_HELPER_SOURCE_DIR="$ROOT_DIR/native/helpers/signal-cli/.build/cued-signal-cli"
SLACK_HELPER_SOURCE="$ROOT_DIR/native/helpers/slack-go/.build/cued-slack-helper"
WHATSAPP_HELPER_SOURCE="$ROOT_DIR/native/helpers/whatsapp-go/.build/cued-whatsapp-helper"
PERMISSIONS_SCRIPT_SOURCE="$ROOT_DIR/scripts/request-macos-access.sh"
APP_ICON_SOURCE="$ROOT_DIR/native/macos/CuedNative/Resources/AppIcon.icns"
TRAY_ICON_SOURCE="$ROOT_DIR/native/macos/CuedNative/Resources/trayIconTemplate.png"
CUED_MARK_SOURCE="$ROOT_DIR/native/macos/CuedNative/Resources/cued-mark.png"
NODE_PATH="${CUED_NODE_PATH:-$(command -v node)}"
RUNTIME_BUNDLER="$ROOT_DIR/scripts/bundle-cued-runtime.mjs"
GOOGLE_OAUTH_CLIENT_SOURCE="${CUED_BUNDLED_GOOGLE_OAUTH_CLIENT_FILE:-}"
APP_VERSION="$("$NODE_PATH" -p "require(process.argv[1]).version" "$ROOT_DIR/package.json")"
NODE_VERSION="$("$NODE_PATH" -p 'process.versions.node')"
NODE_ARCH="$("$NODE_PATH" -p 'process.arch === "arm64" ? "arm64" : "x64"')"
RELEASE_CHANNEL="${CUED_RELEASE_CHANNEL:-internal}"
DAEMON_COMMAND="${CUED_DAEMON_COMMAND:-\"\$CUED_APP_PATH/Contents/Resources/cued-cli\" daemon}"
DEPLOY_STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cued-runtime.XXXXXX")"

cleanup() {
  rm -rf "$DEPLOY_STAGING_DIR"
}

trap cleanup EXIT

xml_escape() {
  printf '%s' "$1" \
    | sed -e 's/&/\&amp;/g' \
          -e 's/</\&lt;/g' \
          -e 's/>/\&gt;/g'
}

sign_app_bundle() {
  strip_extended_attributes "$APP_BUNDLE"
  sign_nested_binaries
  sign_embedded_archives
  sign_nested_code_containers
  sign_macos_binary "$APP_BUNDLE" "$APP_PERMISSIONS_ENTITLEMENTS"
}

strip_extended_attributes() {
  local target="$1"

  if command -v xattr >/dev/null 2>&1; then
    xattr -cr "$target" 2>/dev/null || true
  fi
}

sign_macos_binary() {
  local target="$1"
  local entitlements="${2:-}"

  if [[ -n "${CUED_CODESIGN_IDENTITY:-}" ]]; then
    if [[ -n "$entitlements" ]]; then
      codesign \
        --force \
        --strip-disallowed-xattrs \
        --timestamp \
        --options runtime \
        --entitlements "$entitlements" \
        --sign "$CUED_CODESIGN_IDENTITY" \
        "$target" >/dev/null
      return
    fi

    codesign \
      --force \
      --strip-disallowed-xattrs \
      --timestamp \
      --options runtime \
      --sign "$CUED_CODESIGN_IDENTITY" \
      "$target" >/dev/null
    return
  fi

  if [[ -n "$entitlements" ]]; then
    codesign \
      --force \
      --strip-disallowed-xattrs \
      --entitlements "$entitlements" \
      --sign - \
      "$target" >/dev/null
    return
  fi

  codesign \
    --force \
    --strip-disallowed-xattrs \
    --sign - \
    "$target" >/dev/null
}

runtime_entitlements_for_binary() {
  local target="$1"

  case "$target" in
    "$MACOS_DIR/$APP_EXECUTABLE_NAME")
      printf '%s\n' "$APP_PERMISSIONS_ENTITLEMENTS"
      ;;
    "$HELPERS_DIR/$HELPER_NAME")
      printf '%s\n' "$APP_PERMISSIONS_ENTITLEMENTS"
      ;;
    "$RUNTIME_NODE_BIN_DIR/node"|"$HELPERS_DIR"/signal-cli/jre/Contents/Home/bin/java)
      printf '%s\n' "$JIT_RUNTIME_ENTITLEMENTS"
      ;;
  esac
}

sign_nested_binaries() {
  local path
  local entitlements

  while IFS= read -r -d '' path; do
    if ! file -b "$path" | grep -q "Mach-O"; then
      continue
    fi

    entitlements="$(runtime_entitlements_for_binary "$path")"
    sign_macos_binary "$path" "$entitlements"
  done < <(find "$APP_BUNDLE/Contents" -type f -print0 | sort -rz)
}

sign_archive_macos_binaries() {
  local archive="$1"
  local archive_abs
  local temp_dir
  local updated=0
  local -a entries=()

  archive_abs="$(cd "$(dirname "$archive")" && pwd)/$(basename "$archive")"
  while IFS= read -r entry; do
    entries+=("$entry")
  done < <(zipinfo -1 "$archive_abs" | grep -E '\.(dylib|jnilib|node|so)$' || true)
  if [[ "${#entries[@]}" -eq 0 ]]; then
    return
  fi

  temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/cued-archive-sign.XXXXXX")"
  for entry in "${entries[@]}"; do
    unzip -qq "$archive_abs" "$entry" -d "$temp_dir"
    if file -b "$temp_dir/$entry" | grep -q "Mach-O"; then
      sign_macos_binary "$temp_dir/$entry"
      updated=1
    fi
  done

  if [[ "$updated" -eq 1 ]]; then
    (cd "$temp_dir" && zip -q -X "$archive_abs" "${entries[@]}")
  fi

  rm -rf "$temp_dir"
}

sign_embedded_archives() {
  while IFS= read -r -d '' archive; do
    sign_archive_macos_binaries "$archive"
  done < <(find "$APP_BUNDLE/Contents" -type f \( -name '*.jar' -o -name '*.zip' \) -print0 | sort -z)
}

sign_nested_code_containers() {
  while IFS= read -r -d '' info_plist; do
    local bundle_root

    bundle_root="$(dirname "$(dirname "$info_plist")")"
    if [[ "$bundle_root" != "$APP_BUNDLE" ]]; then
      sign_macos_binary "$bundle_root"
    fi
  done < <(find "$APP_BUNDLE/Contents" -type f -path '*/Contents/Info.plist' -print0 | sort -rz)
}

mkdir -p "$APP_DIST_DIR"

# The bundler does not type-check; keep a type error from shipping.
pnpm --dir "$ROOT_DIR" typecheck >/dev/null
swift build --package-path "$SWIFT_PACKAGE_DIR" -c release >/dev/null
SWIFT_RESOURCE_BUNDLES=("$SWIFT_PACKAGE_DIR"/.build/*/release/*.bundle)
NODE_RUNTIME_SOURCE_DIR="$(bash "$NODE_RUNTIME_FETCH_SCRIPT" "$NODE_VERSION" "$NODE_ARCH")"
if [[ "${CUED_BUNDLE_SIGNAL:-0}" == "1" ]]; then
  bash "$SIGNAL_FETCH_SCRIPT" >/dev/null
fi
mkdir -p "$(dirname "$SLACK_HELPER_SOURCE")"
# -s -w drops the symbol table and DWARF; panics still name functions and lines.
GO_RELEASE_FLAGS=(-trimpath -ldflags="-s -w")
(cd "$ROOT_DIR/native/helpers/slack-go" && GOWORK=off go build "${GO_RELEASE_FLAGS[@]}" -o "$SLACK_HELPER_SOURCE" .) >/dev/null
mkdir -p "$(dirname "$WHATSAPP_HELPER_SOURCE")"
(cd "$ROOT_DIR/native/helpers/whatsapp-go" && GOWORK=off go build "${GO_RELEASE_FLAGS[@]}" -o "$WHATSAPP_HELPER_SOURCE" .) >/dev/null
# Bundled JS entry points plus the few packages that cannot be bundled (see the script).
"$NODE_PATH" "$RUNTIME_BUNDLER" "$DEPLOY_STAGING_DIR" >/dev/null

rm -rf "$APP_BUNDLE"
mkdir -p \
  "$MACOS_DIR" \
  "$RESOURCES_DIR" \
  "$RUNTIME_DIR" \
  "$RUNTIME_NODE_BIN_DIR" \
  "$HELPERS_DIR"

ditto --noextattr --norsrc "$SWIFT_BINARY" "$MACOS_DIR/$APP_EXECUTABLE_NAME"
# Keep the full Swift build for symbolication. Strip only the staged copy before
# signing it under both executable names with their respective entitlements.
strip -x "$MACOS_DIR/$APP_EXECUTABLE_NAME"
chmod +x "$MACOS_DIR/$APP_EXECUTABLE_NAME"
cp "$MACOS_DIR/$APP_EXECUTABLE_NAME" "$HELPERS_DIR/$HELPER_NAME"
chmod +x "$HELPERS_DIR/$HELPER_NAME"
for resource_bundle in "${SWIFT_RESOURCE_BUNDLES[@]}"; do
  bundle_name="$(basename "$resource_bundle")"
  cp -R "$resource_bundle" "$RESOURCES_DIR/$bundle_name"
done
cp "$NODE_RUNTIME_SOURCE_DIR/bin/node" "$RUNTIME_NODE_BIN_DIR/node"
# Local symbols only serve native debuggers; exported ones, which addons link against, stay.
strip -x "$RUNTIME_NODE_BIN_DIR/node" 2>/dev/null
cp "$NODE_RUNTIME_SOURCE_DIR/LICENSE" "$RUNTIME_NODE_ROOT/LICENSE"
# Node embeds its standard library; npm/Corepack are build tools, not runtime dependencies.
chmod +x "$RUNTIME_NODE_BIN_DIR/node"
cp -R "$DEPLOY_STAGING_DIR/." "$RUNTIME_DIR/"
if [[ "${CUED_BUNDLE_SIGNAL:-0}" == "1" ]]; then
  cp -R "$SIGNAL_HELPER_SOURCE_DIR" "$HELPERS_DIR/signal-cli"
fi
cp "$SLACK_HELPER_SOURCE" "$HELPERS_DIR/cued-slack-helper"
chmod +x "$HELPERS_DIR/cued-slack-helper"
cp "$WHATSAPP_HELPER_SOURCE" "$HELPERS_DIR/cued-whatsapp-helper"
chmod +x "$HELPERS_DIR/cued-whatsapp-helper"

mkdir -p "$RESOURCES_DIR/scripts"
cp "$SIGNAL_FETCH_SCRIPT" "$RESOURCES_DIR/scripts/fetch-signal-cli-macos.sh"
mkdir -p "$RESOURCES_DIR/scripts/packaging"
cp "$ROOT_DIR/scripts/packaging/signal-runtime.json" "$RESOURCES_DIR/scripts/packaging/signal-runtime.json"
# Sign-in windows use an installed browser; this pins the Chromium downloaded when none works.
cp "$ROOT_DIR/scripts/packaging/chromium-runtime.json" "$RESOURCES_DIR/scripts/packaging/chromium-runtime.json"
cp "$PERMISSIONS_SCRIPT_SOURCE" "$RESOURCES_DIR/scripts/request-macos-access.sh"
chmod +x "$RESOURCES_DIR/scripts/request-macos-access.sh"
if [[ -n "$GOOGLE_OAUTH_CLIENT_SOURCE" ]]; then
  if [[ ! -f "$GOOGLE_OAUTH_CLIENT_SOURCE" ]]; then
    echo "CUED_BUNDLED_GOOGLE_OAUTH_CLIENT_FILE does not exist: $GOOGLE_OAUTH_CLIENT_SOURCE" >&2
    exit 1
  fi
  mkdir -p "$RESOURCES_DIR/oauth"
  cp "$GOOGLE_OAUTH_CLIENT_SOURCE" "$RESOURCES_DIR/oauth/google-oauth-client.json"
  chmod 644 "$RESOURCES_DIR/oauth/google-oauth-client.json"
fi
mkdir -p "$RESOURCES_DIR/skills"
cp -R "$ROOT_DIR/skills/cued" "$RESOURCES_DIR/skills/cued"
rm -rf "$RESOURCES_DIR/skills/cued/cued-workspace" "$RESOURCES_DIR/skills/cued/evals/runs"

INFO_PLIST_DB_PATH_BLOCK=""
if [[ -n "${CUED_DB_PATH_OVERRIDE:-}" ]]; then
  INFO_PLIST_DB_PATH_BLOCK=$(cat <<EOF
  <key>CuedDBPath</key>
  <string>$(xml_escape "$CUED_DB_PATH_OVERRIDE")</string>
EOF
)
fi

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>$APP_DISPLAY_NAME</string>
  <key>CFBundleExecutable</key>
  <string>$APP_EXECUTABLE_NAME</string>
  <key>CFBundleIdentifier</key>
  <string>so.cued.desktop</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$APP_DISPLAY_NAME</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$APP_VERSION</string>
  <key>CFBundleVersion</key>
  <string>$APP_VERSION</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSContactsUsageDescription</key>
  <string>Cued reads local contacts so your local message database can resolve people consistently across platforms.</string>
  <key>CuedDaemonCommand</key>
  <string>$(xml_escape "$DAEMON_COMMAND")</string>
$INFO_PLIST_DB_PATH_BLOCK
</dict>
</plist>
EOF

cat > "$RESOURCES_DIR/cued-cli" <<EOF
#!/usr/bin/env bash
set -euo pipefail
SCRIPT_SOURCE="\${BASH_SOURCE[0]}"
while [[ -L "\$SCRIPT_SOURCE" ]]; do
  SCRIPT_DIR="\$(cd "\$(dirname "\$SCRIPT_SOURCE")" && pwd)"
  SCRIPT_SOURCE="\$(readlink "\$SCRIPT_SOURCE")"
  [[ "\$SCRIPT_SOURCE" != /* ]] && SCRIPT_SOURCE="\$SCRIPT_DIR/\$SCRIPT_SOURCE"
done
SCRIPT_DIR="\$(cd "\$(dirname "\$SCRIPT_SOURCE")" && pwd)"
APP_EXEC="\$SCRIPT_DIR/../MacOS/$APP_EXECUTABLE_NAME"
APP_BUNDLE_PATH="\$(cd "\$SCRIPT_DIR/../.." && pwd)"
RUNTIME_ROOT="\$SCRIPT_DIR/cued-runtime"
SCRIPT_ROOT="\$SCRIPT_DIR/scripts"
NODE_BIN="\$SCRIPT_DIR/runtime/node/bin/node"
HELPER_BINARY="\$SCRIPT_DIR/helpers/$HELPER_NAME"
export PATH="\$(dirname "\$NODE_BIN"):\$PATH"
export CUED_APP_PATH="\${CUED_APP_PATH:-\$APP_BUNDLE_PATH}"
export CUED_BUNDLED_RUNTIME_ROOT="\${CUED_BUNDLED_RUNTIME_ROOT:-\$RUNTIME_ROOT}"
export CUED_BUNDLED_SCRIPT_ROOT="\${CUED_BUNDLED_SCRIPT_ROOT:-\$SCRIPT_ROOT}"
export CUED_NATIVE_BINARY="\${CUED_NATIVE_BINARY:-\$HELPER_BINARY}"
export CUED_IMESSAGE_NATIVE_BINARY="\${CUED_IMESSAGE_NATIVE_BINARY:-\$HELPER_BINARY}"
export CUED_CONTACTS_NATIVE_BINARY="\${CUED_CONTACTS_NATIVE_BINARY:-\$HELPER_BINARY}"
export CUED_AUTH_NATIVE_BINARY="\${CUED_AUTH_NATIVE_BINARY:-\$APP_EXEC}"
if [[ -f "\$SCRIPT_DIR/oauth/google-oauth-client.json" ]]; then
  export CUED_BUNDLED_GOOGLE_OAUTH_CLIENT_FILE="\${CUED_BUNDLED_GOOGLE_OAUTH_CLIENT_FILE:-\$SCRIPT_DIR/oauth/google-oauth-client.json}"
fi
export CUED_SLACK_HELPER_BINARY="\${CUED_SLACK_HELPER_BINARY:-\$SCRIPT_DIR/helpers/cued-slack-helper}"
export CUED_WHATSAPP_HELPER_BINARY="\${CUED_WHATSAPP_HELPER_BINARY:-\$SCRIPT_DIR/helpers/cued-whatsapp-helper}"
export CUED_APP_VERSION="$APP_VERSION"
export CUED_RELEASE_CHANNEL="$RELEASE_CHANNEL"
# Favor a smaller heap only for the long-lived daemon. Keep one-shot commands
# and child processes on Node's normal throughput settings.
if [[ "\${1:-}" == daemon ]]; then
  exec "\$NODE_BIN" --optimize-for-size "\$RUNTIME_ROOT/dist/cli.js" "\$@"
fi
exec "\$NODE_BIN" "\$RUNTIME_ROOT/dist/cli.js" "\$@"
EOF
chmod +x "$RESOURCES_DIR/cued-cli"

cp "$APP_ICON_SOURCE" "$RESOURCES_DIR/AppIcon.icns"
cp "$TRAY_ICON_SOURCE" "$RESOURCES_DIR/trayIconTemplate.png"
cp "$CUED_MARK_SOURCE" "$RESOURCES_DIR/cued-mark.png"

# Sign the assembled app bundle so LaunchServices accepts it as an app.
sign_app_bundle
bash "$ROOT_DIR/scripts/check-packaged-sqlite.sh" "$APP_BUNDLE"

echo "$APP_BUNDLE"
