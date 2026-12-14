import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContactsSyncBundle, resolveContactsLoader } from "./sync.js";

describe("contacts worker loader resolution", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createRepoRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "cued-native-"));
    tempDirs.push(dir);
    return dir;
  }

  it("prefers file input when configured", () => {
    const repoRoot = createRepoRoot();
    expect(
      resolveContactsLoader(
        {
          CUED_CONTACTS_JSON_PATH: "/tmp/contacts.json",
          CUED_CONTACTS_NATIVE_BINARY: "/tmp/native-cued",
        },
        repoRoot,
      ),
    ).toEqual({
      kind: "file",
      path: "/tmp/contacts.json",
    });
  });

  it("finds the compiled native exporter when present", () => {
    const repoRoot = createRepoRoot();
    const releaseCandidate = join(
      repoRoot,
      "native",
      "macos",
      "CuedNative",
      ".build",
      "release",
      "CuedNative",
    );
    mkdirSync(join(repoRoot, "native", "macos", "CuedNative", ".build", "release"), {
      recursive: true,
    });
    writeFileSync(releaseCandidate, "#!/bin/sh\nexit 0\n");
    chmodSync(releaseCandidate, 0o755);

    expect(resolveContactsLoader({}, repoRoot)).toEqual({
      kind: "native",
      path: releaseCandidate,
    });
  });

  it("falls back to JXA when no file input or native binary exists", () => {
    const repoRoot = createRepoRoot();
    expect(resolveContactsLoader({}, repoRoot)).toEqual({ kind: "jxa" });
  });

  it("skips the dump only for a matching authorized Contacts history token", () => {
    const helper = join(createRepoRoot(), "contacts");
    writeFileSync(
      helper,
      `#!/bin/sh
case "$2" in
  status) test "$3" = "--history-token" && cat "$0.status" ;;
  dump) cat "$0.dump" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    vi.stubEnv("CUED_CONTACTS_JSON_PATH", undefined);
    vi.stubEnv("CUED_CONTACTS_NATIVE_BINARY", helper);
    const status = (historyToken?: string) =>
      writeFileSync(helper + ".status", JSON.stringify({ status: "authorized", historyToken }));
    const dump = (company: string) =>
      writeFileSync(
        helper + ".dump",
        JSON.stringify([{ sourceId: "1", displayName: "Ava", company }]),
      );

    status("first");
    dump("Original");
    const initial = buildContactsSyncBundle({ snapshotAt: 42 });
    rmSync(helper + ".dump");
    expect(buildContactsSyncBundle(initial.sourceCursor)).toMatchObject({
      syncMode: "incremental",
      rawEvents: [],
      sourceCursor: initial.sourceCursor,
    });
    status("second");
    dump("Updated");
    const changed = buildContactsSyncBundle(initial.sourceCursor);
    expect(changed.rawEvents[0]?.payload).toMatchObject({ fields: { company: "Updated" } });
    expect(buildContactsSyncBundle(changed.sourceCursor).rawEvents).toEqual([]);

    status();
    expect(buildContactsSyncBundle(changed.sourceCursor).rawEvents).toHaveLength(1);
    writeFileSync(helper + ".status", '{"status":"denied","historyToken":"second"}');
    expect(() => buildContactsSyncBundle(changed.sourceCursor)).toThrow("permission is denied");
  });

  it("accepts the cached contacts wrapper shape", () => {
    const repoRoot = createRepoRoot();
    const fixturePath = join(repoRoot, "contacts-cache.json");
    writeFileSync(
      fixturePath,
      JSON.stringify({
        contacts: [
          {
            displayName: "Ava Chen",
            company: "Cued",
            phoneNumbers: ["+1 (415) 555-0101"],
            emails: ["ava@cued.com"],
          },
        ],
      }),
    );

    const originalPath = process.env.CUED_CONTACTS_JSON_PATH;
    try {
      process.env.CUED_CONTACTS_JSON_PATH = fixturePath;
      const bundle = buildContactsSyncBundle();
      expect(bundle.rawEvents).toHaveLength(1);
      expect(bundle.rawEvents[0]?.payload).toEqual(
        expect.objectContaining({
          fields: expect.objectContaining({
            display_name: "Ava Chen",
            company: "Cued",
          }),
        }),
      );
    } finally {
      if (originalPath === undefined) {
        delete process.env.CUED_CONTACTS_JSON_PATH;
      } else {
        process.env.CUED_CONTACTS_JSON_PATH = originalPath;
      }
    }
  });
});
