import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("does not duplicate slow daemon SQL by falling back to the local database", async () => {
  const home = mkdtempSync(join(tmpdir(), "cued-read-"));
  const server = createServer((socket) => socket.resume());
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(join(home, "cued.sock"), resolve),
    );
    await expect(
      promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", "sql", "SELECT 1"], {
        env: {
          ...process.env,
          CUED_HOME: home,
          CUED_DB_PATH: join(home, "local.db"),
          CUED_DAEMON_REQUEST_TIMEOUT_MS: "80",
        },
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("did not respond to 'sql'") });
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("leaves an uninitialized home untouched when the daemon is offline", async () => {
  const home = mkdtempSync(join(tmpdir(), "cued-offline-"));
  try {
    await expect(
      promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", "sql", "SELECT 1"], {
        env: { ...process.env, CUED_HOME: home, CUED_DB_PATH: join(home, "local.db") },
      }),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("database does not exist") });
    expect(readdirSync(home)).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
