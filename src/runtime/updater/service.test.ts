import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CuedDatabase } from "../../db/database.js";
import {
  checkForUpdates,
  clearUpdateHelperPendingState,
  compareVersions,
  installAvailableUpdate,
  isUpdateCheckDue,
  pickReleaseForChannel,
  renderUpdateHelperScript,
  runUpdateHelperHealthCheck,
  setUpdateHelperLastError,
} from "./service.js";

describe("updater service", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createDb(): CuedDatabase {
    const dir = mkdtempSync(join(tmpdir(), "cued-updater-"));
    tempDirs.push(dir);
    const db = new CuedDatabase(join(dir, "local.db"));
    db.migrate();
    return db;
  }

  it.each([
    ["superseded", "0.3.0", /no longer current/],
    ["withdrawn", null, /no longer current/],
    ["offline with cached offer", "offline", /Could not verify/],
  ] as const)("rejects a %s notification before downloading or stopping the daemon", async (_, version, error) => {
    const db = createDb();
    const app = join(dirname(db.dbPath), "Cued.app");
    mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(app, "Contents/MacOS/CuedDaemon"), "");
    writeFileSync(
      join(app, "Contents/Info.plist"),
      `<key>CFBundleIdentifier</key><string>so.cued.desktop</string>
       <key>CFBundleExecutable</key><string>CuedDaemon</string>
       <key>CFBundleName</key><string>Cued</string>`,
    );
    vi.stubEnv("CUED_APP_PATH", app);
    vi.stubEnv("CUED_APP_VERSION", "0.1.0");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "stable");
    const url = "https://example.com/release.tgz";
    db.setUpdateReleaseState({
      checkedAt: Date.now(),
      channel: "stable",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      availableVersion: "0.2.0",
      releaseUrl: "https://example.com/release",
      tarballUrl: url,
      etag: null,
    });
    const releases = version
      ? [
          {
            tag_name: `v${version}`,
            prerelease: false,
            html_url: "https://example.com/release",
            assets: [{ name: "cued-macos-arm64.tar.gz", browser_download_url: url }],
          },
        ]
      : [];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(releases, { status: version === "offline" ? 503 : 200 }),
      );
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(installAvailableUpdate(db, "0.2.0")).rejects.toThrow(error);
      expect(fetch).toHaveBeenCalledOnce();
      expect(db.getPendingRollbackState()).toBeNull();
    } finally {
      db.close();
    }
  });

  it("compares semver releases including prereleases", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0", "0.2.0")).toBe(0);
    expect(compareVersions("0.2.0", "0.2.0-internal.1")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0-internal.2", "0.2.0-internal.1")).toBeGreaterThan(0);
  });

  it("picks the correct release for each channel", () => {
    const releases = [
      {
        tag_name: "v0.2.0-internal.1",
        prerelease: true,
        html_url: "https://example.com/internal",
        assets: [
          {
            name: "cued-macos-arm64.tar.gz",
            browser_download_url: "https://example.com/internal.tgz",
          },
        ],
      },
      {
        tag_name: "v0.1.9",
        prerelease: false,
        html_url: "https://example.com/stable",
        assets: [
          {
            name: "cued-macos-arm64.tar.gz",
            browser_download_url: "https://example.com/stable.tgz",
          },
        ],
      },
    ];

    expect(pickReleaseForChannel(releases, "stable")?.version).toBe("0.1.9");
    expect(pickReleaseForChannel(releases, "internal")?.version).toBe("0.2.0-internal.1");
    expect(pickReleaseForChannel(releases, "dev")).toBeNull();
  });

  it.each([
    ["internal", ["0.1.43", "0.1.42"], "0.1.43"],
    ["internal", ["0.2.0-internal.1", "0.2.0"], "0.2.0"],
    ["internal", ["0.1.43", "0.2.0-internal.1"], "0.2.0-internal.1"],
    ["stable", ["0.1.42", "0.2.0-internal.1", "0.1.43"], "0.1.43"],
  ])("selects the newest eligible version on %s from %j", (channel, versions, expected) => {
    const releases = versions.map((version) => ({
      tag_name: `v${version}`,
      prerelease: version.includes("-"),
      assets: [
        { name: "cued-macos-arm64.tar.gz", browser_download_url: "https://example.com/app.tgz" },
      ],
    }));
    expect(pickReleaseForChannel(releases, channel)?.version).toBe(expected);
  });

  it("skips invalid versions and releases without an installable asset", () => {
    const assets = [
      { name: "cued-macos-arm64.tar.gz", browser_download_url: "https://example.com/app.tgz" },
    ];
    expect(
      pickReleaseForChannel(
        [
          { tag_name: "not-semver", assets },
          { tag_name: "v9.0.0", assets: [] },
          { tag_name: "v0.1.43", assets },
        ],
        "internal",
      )?.version,
    ).toBe("0.1.43");
  });

  it("offers a stable release to an installed internal build", async () => {
    vi.stubEnv("CUED_APP_VERSION", "0.1.41");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "internal");
    const db = createDb();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v0.1.43",
            prerelease: false,
            html_url: "https://example.com/release",
            assets: [
              {
                name: "cued-macos-arm64.tar.gz",
                browser_download_url: "https://example.com/app.tgz",
              },
            ],
          },
        ]),
      ),
    );
    try {
      const status = await checkForUpdates(db, { force: true, fetchImpl });
      expect(status.available).toBe(true);
      expect(status.availableVersion).toBe("0.1.43");
      expect(db.getUpdateReleaseState()?.tarballUrl).toBe("https://example.com/app.tgz");
    } finally {
      db.close();
    }
  });

  it("reuses cached update metadata on scheduled 304 responses", async () => {
    vi.stubEnv("CUED_APP_VERSION", "0.1.0");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "stable");
    const db = createDb();
    db.setUpdateReleaseState({
      checkedAt: 1,
      channel: "stable",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      availableVersion: "0.2.0",
      releaseUrl: "https://example.com/release",
      tarballUrl: "https://example.com/release.tgz",
      etag: "etag-1",
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 304,
        headers: { etag: "etag-1" },
      }),
    );
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const status = await checkForUpdates(db, { fetchImpl });
    const headers = (fetchMock.mock.calls[0]?.[1] as { headers?: Headers } | undefined)?.headers;

    expect(status.available).toBe(true);
    expect(status.availableVersion).toBe("0.2.0");
    expect(headers?.get("If-None-Match")).toBe("etag-1");

    db.close();
  });

  it("does not send stale etags on forced update checks", async () => {
    vi.stubEnv("CUED_APP_VERSION", "0.1.0");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "stable");
    const db = createDb();
    db.setUpdateReleaseState({
      checkedAt: 1,
      channel: "stable",
      currentVersion: "0.1.0",
      latestVersion: "0.1.0",
      availableVersion: null,
      releaseUrl: null,
      tarballUrl: null,
      etag: "stale-etag",
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v0.2.0",
            prerelease: false,
            html_url: "https://example.com/release",
            assets: [
              {
                name: "cued-macos-arm64.tar.gz",
                browser_download_url: "https://example.com/release.tgz",
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: { etag: "fresh-etag" },
        },
      ),
    );
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const status = await checkForUpdates(db, { force: true, fetchImpl });
    const headers = (fetchMock.mock.calls[0]?.[1] as { headers?: Headers } | undefined)?.headers;

    expect(headers?.get("If-None-Match")).toBeNull();
    expect(status.available).toBe(true);
    expect(status.availableVersion).toBe("0.2.0");
    expect(db.getUpdateReleaseState()?.etag).toBe("fresh-etag");

    db.close();
  });

  it("does not reuse fresh cache when the release channel changes", async () => {
    vi.stubEnv("CUED_APP_VERSION", "0.1.0");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "internal");
    const db = createDb();
    db.setUpdateReleaseState({
      checkedAt: Date.now(),
      channel: "stable",
      currentVersion: "0.1.0",
      latestVersion: "0.1.0",
      availableVersion: null,
      releaseUrl: null,
      tarballUrl: null,
      etag: "stable-etag",
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            tag_name: "v0.2.0-internal.1",
            prerelease: true,
            html_url: "https://example.com/internal",
            assets: [
              {
                name: "cued-macos-arm64.tar.gz",
                browser_download_url: "https://example.com/internal.tgz",
              },
            ],
          },
        ]),
        {
          status: 200,
          headers: { etag: "internal-etag" },
        },
      ),
    );
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const status = await checkForUpdates(db, { fetchImpl });
    const headers = (fetchMock.mock.calls[0]?.[1] as { headers?: Headers } | undefined)?.headers;

    expect(headers?.get("If-None-Match")).toBeNull();
    expect(status.releaseChannel).toBe("internal");
    expect(status.availableVersion).toBe("0.2.0-internal.1");
    expect(db.getUpdateReleaseState()?.etag).toBe("internal-etag");

    db.close();
  });

  it("does not reuse fresh cache when the current app version changes", async () => {
    vi.stubEnv("CUED_APP_VERSION", "0.2.0");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "stable");
    const db = createDb();
    db.setUpdateReleaseState({
      checkedAt: Date.now(),
      channel: "stable",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      availableVersion: "0.2.0",
      releaseUrl: "https://example.com/release",
      tarballUrl: "https://example.com/release.tgz",
      etag: "etag-1",
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 304,
        headers: { etag: "etag-1" },
      }),
    );
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const status = await checkForUpdates(db, { fetchImpl });
    const headers = (fetchMock.mock.calls[0]?.[1] as { headers?: Headers } | undefined)?.headers;

    expect(headers?.get("If-None-Match")).toBe("etag-1");
    expect(status.currentVersion).toBe("0.2.0");
    expect(status.available).toBe(false);
    expect(status.availableVersion).toBeNull();
    expect(db.getUpdateReleaseState()?.currentVersion).toBe("0.2.0");

    db.close();
  });

  it("skips remote checks on dev channel", async () => {
    vi.stubEnv("CUED_APP_VERSION", "0.1.3");
    vi.stubEnv("CUED_RELEASE_CHANNEL", "dev");
    const db = createDb();
    const fetchMock = vi.fn();
    const fetchImpl = fetchMock as unknown as typeof fetch;

    const status = await checkForUpdates(db, { force: true, fetchImpl });

    expect(status.available).toBe(false);
    expect(status.latestVersion).toBe("0.1.3");
    expect(fetchMock.mock.calls).toHaveLength(0);
    expect(isUpdateCheckDue(status.lastCheckedAt, (status.lastCheckedAt ?? 0) + 1_000)).toBe(false);

    db.close();
  });

  it("renders helper scripts that route DB access through cued-cli", () => {
    const script = renderUpdateHelperScript({
      startedAt: 1,
      previousVersion: "0.1.0",
      installedAppPath: "/Applications/Cued.app",
      stagedAppPath: "/tmp/Cued.app",
      appBackupPath: "/tmp/backup/Cued.app",
      dbPath: "/tmp/local.db",
      dbBackupPath: "/tmp/backup/local.db",
      targetVersion: "0.2.0",
      releaseUrl: null,
      migrateLegacyLaunchAgent: false,
      stagingRoot: "/tmp/staging",
    });

    expect(script).toContain("HELPER_CLI_PATH=");
    expect(script).toContain(
      'update helper-health --db-path "$DB_PATH" --expected-version "$TARGET_VERSION"',
    );
    expect(script).toContain(
      'update helper-clear-pending --db-path "$DB_PATH" >/dev/null 2>&1 || true',
    );
    expect(script).toContain(
      'update helper-set-last-error --db-path "$DB_PATH" --message "$1" >/dev/null 2>&1 || true',
    );
    expect(script).toContain(
      "INSTALLED_CLI_PATH='/Applications/Cued.app/Contents/Resources/cued-cli'",
    );
    expect(script).toContain(
      "INSTALLED_DAEMON_CLI='/Applications/Cued.app/Contents/Resources/cued-runtime/dist/cli.js'",
    );
    expect(script).toContain("while installed_processes_running; do");
    expect(script).toContain('/usr/bin/pgrep -f "$INSTALLED_DAEMON_CLI daemon"');
    expect(script).toContain('/usr/bin/pgrep -f "$INSTALLED_NATIVE_HELPER_DIR/"');
    expect(script).toContain('/usr/bin/pkill "-$signal" -f "$INSTALLED_DAEMON_CLI daemon"');
    expect(script).toContain('/usr/bin/pkill "-$signal" -f "$INSTALLED_NATIVE_HELPER_DIR/"');
    expect(script).toContain(
      'set_last_error "Update failed because the previous Cued app did not exit."',
    );
    expect(script).toContain('"$INSTALLED_CLI_PATH" skill install-global >/dev/null 2>&1 || true');
    expect(script).not.toContain("/usr/bin/sqlite3");
  });

  it("uses helper DB commands against encrypted databases", () => {
    const db = createDb();
    const dbPath = db.dbPath;
    db.upsertDaemonState({
      pid: 123,
      startedAt: 1,
      updatedAt: 2,
      status: "running",
      version: "0.2.0",
      details: null,
    });
    db.setUpdatePendingRollback({
      startedAt: 1,
      previousVersion: "0.1.0",
      targetVersion: "0.2.0",
      installedAppPath: "/Applications/Cued.app",
      appBackupPath: "/tmp/Cued.app",
      dbBackupPath: "/tmp/local.db",
      releaseUrl: null,
    });
    db.recordAppMetadata({
      version: "0.1.0",
      releaseChannel: "stable",
    });
    db.close();

    expect(runUpdateHelperHealthCheck(dbPath, "0.2.0")).toBe(true);
    clearUpdateHelperPendingState(dbPath);
    setUpdateHelperLastError(dbPath, "restored");

    const reopened = new CuedDatabase(dbPath);
    expect(reopened.getPendingRollbackState()).toBeNull();
    expect(reopened.getUpdateLastError()?.message).toBe("restored");
    expect(reopened.getAppMetadata().installedAppVersion).toBe("0.1.0");
    expect(reopened.getAppMetadata().releaseChannel).toBe("stable");
    reopened.close();
  });
});
