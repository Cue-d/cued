<p align="center">
  <img src="native/macos/CuedNative/Resources/cued-mark.png" alt="Cued logo" width="120" />
</p>

# Cued

Local-only message and contact sync for agents.

[Releases](https://github.com/Cue-d/cued/releases) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Privacy](PRIVACY.md)

## Project Status

Cued is open source under the [Apache-2.0 license](LICENSE).

The supported install path today is GitHub Releases.

Most integrations in the matrix below are ready for normal use. Gmail is available in shipped builds; Google may show an unverified-app warning while Cued's OAuth review is pending, but you can continue through the advanced option if you trust the local app.

## Install

For most people, install Cued from [GitHub Releases](https://github.com/Cue-d/cued/releases).

Recommended setup: install `Cued.dmg`, open the app, finish setup, then configure permissions and integrations in the app UI or from the CLI if you prefer.

### Recommended: download the app

1. Open [GitHub Releases](https://github.com/Cue-d/cued/releases).
2. Download the latest `Cued.dmg`.
3. Drag `Cued.app` into `/Applications`.
4. Open `Cued.app`.
5. Complete setup and grant the requested macOS permissions.

What this does:

- installs the signed app bundle at a stable path macOS permissions can track
- opens the setup flow, which can configure the CLI symlink and login item for you
- keeps all runtime state local under `~/.cued/`

### Optional: terminal install from the latest release

```bash
curl -fsSL https://raw.githubusercontent.com/Cue-d/cued/main/scripts/install-cued-release.sh | bash
```

That installer downloads the latest release tarball from GitHub Releases, installs `Cued.app` into `/Applications` when writable or `~/Applications` otherwise, creates `~/.local/bin/cued`, and opens the app.

If `~/.local/bin` is not already on your `PATH`, add it before relying on the `cued` command.

### Update channels

Stable builds receive stable releases. Internal builds can receive stable releases and prereleases; the updater selects the highest available version with an installable macOS archive. Development builds do not check for updates.

The daemon checks GitHub Releases at startup and every six hours, reusing recent checks. The first time Cued finds an update, macOS may ask to allow notifications. Choose **Install and Restart** on the notification to install that version, or click the notification to review it first. Dismissing it leaves the update in the menu. Cued waits for your approval before restarting.

You can always click the Cued icon in the macOS menu bar and choose **Update Available** or **Check for Updates**, then **Install and Restart**. An available update is the first action in the menu, even if notifications are off. In v0.1.51 the update command is under **Debug**.

Run `cued update check --force` to refresh release information, then `cued update install` to install an available update. Older internal builds that cannot discover stable releases can be upgraded using the latest GitHub release above.

## Quick Start

After the app is installed:

- use the setup flow in `Cued.app` to grant access and finish setup
- or use the CLI once setup has created the symlink in `~/.local/bin/cued`

CLI path:

```bash
cued doctor
cued integrations status
cued sync run imessage
cued sync run contacts
```

Use `cued setup` any time you want to revisit install state, permissions, and next actions from one screen.

### Check coverage before a query

Run `cued health` for compact JSON from the running daemon. It reports pending or failed
projection and search work, account authentication, running or queued syncs, and the last finished sync
or resume attempt (Unix milliseconds). Disabled accounts with retained messages are
included as historical sources. `omittedAccounts` flags removed or malformed account
records without listing their identifiers. A completed attempt does not guarantee full history.
Each account’s `lastProjectionFailureAt` is the most recent recorded processing failure
in Unix milliseconds, or null. The failure time can differ from the original message date.
A later successful sync does not establish whether an earlier gap was repaired.
Use `cued doctor` for permission and helper checks.

The daemon runs up to two concurrent agent SQL queries in separate
read-only processes. A third concurrent read receives a busy error. Readers close
after 15 seconds idle. Each query stops on client disconnect or after 30 seconds,
whichever comes first. The CLI timeout defaults to 10 seconds. A timeout no longer
replays the query locally. SQL results above 4 MiB of compact UTF-8 JSON fail explicitly.
Select fewer columns or paginate using a stable sort key.

### Search PDFs on macOS

Run `cued attachments fetch <attachment-id>` to cache and index an individual document,
then `cued attachments search <words>`. The bundled app uses PDFKit for embedded text.
Scanned images require OCR, which Cued does not perform. Use `--no-extract` to defer
indexing until another fetch. An explicit fetch can recheck a cached Spotlight miss
without downloading the document again.

### Verify the install

After setup has finished and the CLI symlink exists:

```bash
cued status
cued doctor
cued permissions doctor
cued integrations status
```

Expected local state after a successful install:

- `Cued.app` exists at `/Applications/Cued.app` or `~/Applications/Cued.app`
- `cued` points to the bundled CLI in `~/.local/bin/cued`
- `~/.cued/` exists for runtime state, logs, browser sessions, attachments, and hooks
- `~/.cued/local.db` is the canonical local SQLite database

For source builds and contributor commands, see the development section below.

## Runtime

Cued runs entirely on your Mac. The repo root app is the daemon and CLI, `native/macos/CuedNative` is the menu bar host and permission identity, and the canonical datastore lives in `~/.cued/local.db`.

```text
native/macos/CuedNative (menu bar host, permissions, native windows)
        |
        v
repo root app (daemon, CLI, sync orchestration, projection)
        |
        v
~/.cued/local.db (raw events + projected canonical state)
```

The old cloud web/mobile product is gone. Do not add new code against legacy `@cued/*` packages.

## Normalization

Adapters are platform-specific. The projector is not.

Cued normalizes platform data into one shared cross-platform event model so projection, replay, and rebuild do not branch on provider-specific schema names. Provider-specific detail stays in payload metadata or provenance.

## Platform Capability Matrix

This matrix documents current shipped behavior, not roadmap promises.

| Platform | Send | Receive | Realtime ingest | Full history sync | Message edits | Deletes | Reactions | Threads / replies | Read receipts | Attachments | Contact sync |
| -------- | ---- | ------- | --------------- | ----------------- | ------------- | ------- | --------- | ----------------- | ------------- | ----------- | ------------ |
| Contacts | ❌ | ❌ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ |
| Discord | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ◐ | ❌ | ✅ | ◐ |
| Gmail | ❌ | ✅ | ❌ | ✅ | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | ✅ |
| iMessage | ❌ | ✅ | ✅ | ✅ | ❌ | ❌ | ✅ | ❌ | ◐ | ✅ | ◐ |
| LinkedIn | ❌ | ✅ | ✅ | ◐ | ✅ | ✅ | ✅ | ✅ | ◐ | ✅ | ✅ |
| Signal | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ✅ | ◐ |
| Slack | ❌ | ✅ | ✅ | ✅ | ◐ | ❌ | ◐ | ✅ | ❌ | ✅ | ✅ |
| WhatsApp | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ | ◐ | ✅ | ◐ |

Legend: `✅` supported, `◐` partial, `❌` unsupported.

The source of truth lives in `src/platforms/core/types.ts`. To inspect the current shipped matrix from the runtime, run:

```bash
cued integrations capabilities
```

LinkedIn history is currently partial: Cued imports inbox-visible threads and bounded per-conversation backfill, but not every archived or non-inbox thread.

Discord currently runs in DM-only mode: it discovers direct messages, hydrates up to 50 recent messages in the 5 most recent unproven DMs during sync, uses per-DM message cursors plus snowflake-based pagination to fetch newer messages on later syncs, and continues incomplete historical `messages` proofs with bounded `before` pagination. It stores the captured Discord account token locally in the Keychain. On Discord auth invalidation such as `401` responses or forced password resets, Cued blocks the integration and stops reconnect attempts until you reconnect manually.

Gmail sync is available in official builds. While Google OAuth review is pending, Google may show an unverified-app warning during sign-in; choose the advanced option to continue if you trust the local Cued app. Gmail is read-only and stores account tokens in Keychain.

## Install From Source

### Prerequisites

| Requirement | Version                      | Check             |
| ----------- | ---------------------------- | ----------------- |
| Node.js     | 24 (see `.nvmrc`)            | `node --version`  |
| pnpm        | 10+                          | `pnpm --version`  |
| macOS       | 13+ on Apple Silicon         | `sw_vers`         |
| Swift       | 6+                           | `swift --version` |
| Go          | 1.26.12+ for both helpers    | `go version`      |

### First install

```bash
pnpm install
pnpm build
swift build --package-path native/macos/CuedNative -c release
GOWORK=off go build -C native/helpers/whatsapp-go -o .build/cued-whatsapp-helper

pnpm dev -- install
pnpm dev -- permissions request --all
pnpm dev -- setup
```

What each step does:

| Command | What it does |
| ------- | ------------ |
| `pnpm install` | Installs workspace dependencies and native Node modules such as `better-sqlite3`. |
| `pnpm build` | Compiles the root CLI and daemon into `dist/`. |
| `swift build --package-path native/macos/CuedNative -c release` | Builds the native macOS host/helper used for permissions, menu bar control, and native windows. |
| `GOWORK=off go build -C native/helpers/whatsapp-go -o .build/cued-whatsapp-helper` | Builds the local WhatsApp helper in a path Cued can actually discover during development. |
| `pnpm dev -- install` | Uses the source CLI to build or refresh `Cued.app`, copy it into `/Applications/Cued.app`, and write the `~/.local/bin/cued` symlink for future invocations. |
| `pnpm dev -- permissions request --all` | Triggers the Contacts prompt and opens Full Disk Access settings for the manual step macOS requires. |
| `pnpm dev -- setup` | Opens the interactive setup flow so you can verify permissions, install state, and next actions from one place. |

Once `pnpm dev -- install` has completed, you can switch to the installed `cued` command. If `~/.local/bin` is not already on your `PATH`, add it before relying on that symlink.

## Development

### Day-to-day commands

| Command | Description |
| ------- | ----------- |
| `pnpm dev -- help` | Run the CLI directly from source through `tsx`. |
| `pnpm build` | Rebuild the TypeScript CLI and daemon. |
| `pnpm typecheck` | Type check the root app. |
| `pnpm test` | Run the root app test suite. |
| `pnpm check:biome` | Run formatting, lint, and import checks. |
| `pnpm build:app:macos` | Rebuild the local `Cued.app` development bundle. |
| `swift build --package-path native/macos/CuedNative -c release` | Rebuild the native macOS host after Swift changes. |
| `pnpm permissions:macos -- --all` | Exercise the macOS permission helper without going through the CLI. |

Useful integration commands during development:

```bash
cued integrations connect discord default
cued integrations status
cued sync run discord
```

### Gmail OAuth credentials

Official Cued builds include the Gmail OAuth client. While Google OAuth review is pending, Google may show an unverified-app warning during sign-in; choose the advanced option to continue if you trust the local Cued app. Source builds can override the bundled client by putting a Google OAuth desktop client JSON at `~/.cued/google-oauth-client.json`, or by setting `CUED_GOOGLE_OAUTH_CLIENT_FILE` / `GOOGLE_OAUTH_CLIENT_FILE` before running the Gmail connect flow. Explicit env vars override any bundled client for local development.

Cued requests only `https://www.googleapis.com/auth/gmail.readonly`. It stores per-account access and refresh tokens in Keychain and stores synced Gmail message content locally in `~/.cued/local.db`.

Release packaging can inject the official client without committing it:

```bash
CUED_BUNDLED_GOOGLE_OAUTH_CLIENT_FILE=/private/path/google-oauth-client.json pnpm build:app:macos
```

### Idle performance controls

The daemon defaults to a low-idle scheduler tick and platform-specific sync intervals. Tune these only when debugging or benchmarking:

```bash
CUED_AUTOSYNC_SCHEDULER_TICK_MS=15000
CUED_AUTOSYNC_INTERVAL_MS=60000
CUED_AUTOSYNC_INTERVAL_SIGNAL_MS=300000
CUED_AUTOSYNC_INTERVAL_WHATSAPP_MS=300000
```

### Contributor workflow

1. Run `pnpm install`.
2. Use `pnpm dev -- ...` for CLI-only iteration.
3. Rebuild with `pnpm build` before running the packaged CLI or app bundle.
4. Rebuild the native host with `swift build --package-path native/macos/CuedNative -c release` when touching `native/macos/CuedNative`.
5. Rebuild the WhatsApp helper with `GOWORK=off go build -C native/helpers/whatsapp-go -o .build/cued-whatsapp-helper` when touching `native/helpers/whatsapp-go`.
6. Rebuild the packaged app with `pnpm build:app:macos` when changing packaging, permissions, or bundled runtime behavior.
7. Run `pnpm test` for root runtime changes, and also run the Swift build check when native code changed.

For script-level packaging details, see [scripts/README.md](scripts/README.md).

## Project Structure

```text
src/                Local daemon and CLI source
native/
  macos/
    CuedNative/     macOS host app
  helpers/
    slack-go/       Native Slack helper
    whatsapp-go/    Native WhatsApp helper
scripts/            Packaging, runtime fetch, signing, and permission helpers
```

Signal downloads its pinned, SHA-256-verified `signal-cli` and Java runtime when first connected, storing them under `~/.cued/helpers/signal-cli`. Existing linked accounts install the helper in the background after upgrading from a bundled distribution; their account data remains in place. First-time setup requires internet access. For an offline-ready app build, set `CUED_BUNDLE_SIGNAL=1` when running `pnpm build:app:macos`. The Node runtime includes its executable and license, excluding npm/Corepack.

## Packaging And Release Scripts

| Script                     | Description                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm build`               | Build the root app                                                                 |
| `pnpm dev`                 | Run the local CLI in dev mode                                                      |
| `pnpm check:biome`         | Run formatting, lint, and import checks                                            |
| `pnpm typecheck`           | Type check the root app                                                            |
| `pnpm test`                | Run the root app tests                                                             |
| `pnpm test:perf:responsiveness` | Responsiveness gate: event-loop stalls and UI latency on an isolated daemon   |
| `pnpm test:perf`           | Synthetic sync/projection throughput benchmarks                                    |
| `pnpm test:perf:daemon-memory` | macOS daemon memory, startup and idle CPU benchmark                            |
| `pnpm build:app:macos`     | Build the local `Cued.app` dev bundle                                              |
| `pnpm build:tarball:macos` | Build signed/notarized release artifacts and output the Apple Silicon tarball path |
| `pnpm release:macos`       | Check, build, sign, notarize and (with `--publish`) publish a release              |
| `pnpm permissions:macos`   | Open/request macOS permissions                                                     |

More detail: [scripts/README.md](scripts/README.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, architecture rules, integration policy, and PR expectations.

Security reports should go to `theo@cued.so`; see [SECURITY.md](SECURITY.md). Do not open public issues with real local databases, message exports, browser profiles, tokens, cookies, OAuth secrets, or private logs.

## Daemon Benchmarking

`pnpm test:perf:responsiveness` gates responsiveness (see `AGENTS.md`). For memory and idle
cost, use the macOS daemon benchmark before and after each residency or scheduler change:

```bash
pnpm build
pnpm test:perf:daemon-memory -- --scenario=clean --baseline=src/runtime/perf/daemon-memory-baseline.json
pnpm test:perf
```

Recommended workflow:

1. Benchmark `main` or the parent commit.
2. Implement one memory change only.
3. Rebuild with `pnpm build`.
4. Rerun `pnpm test:perf:daemon-memory`.
5. Run `pnpm test:perf`.
6. Attach a before/after delta table to the PR or commit notes.

Benchmark scenarios:

- `clean_idle` is the required scenario for every memory change.
- `idle_cpu_power` runs a 10-minute post-ready idle sample and captures CPU, process churn, and a best-effort power proxy.
- `active_sync_projection` runs a contacts sync and a rebuild and captures active CPU and memory behavior.
- `--baseline=...` enables regression checks for startup latency, main RSS, tree RSS, physical footprint, tree RSS spikes, and idle CPU.
- `--write-baseline=...` updates the checked-in baseline after a merged improvement, not during experiments.

Every run uses a temporary data directory and a throwaway database key; it never reads `~/.cued`.

Summary metrics emitted per scenario:

- `startupReadyMs`
- `mainRssMedianMb`
- `treeRssMedianMb`
- `physicalFootprintMb`
- `cpuMedianPct`
- `cpuP95Pct`
- `treeRssMaxMb`
- `processCount`
- `processChurnCount`
- `powerProxy` when available

## Notes

- The root app is the only supported runtime moving forward.
- Data stays local in `~/.cued`.
- Optional hooks live in `~/.cued/hooks.toml`.
- Internal release artifacts currently target Apple Silicon Macs only.
- Native macOS tests: `swift test --package-path native/macos/CuedNative`.
