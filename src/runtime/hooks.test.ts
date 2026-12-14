import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("hooks service", () => {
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

  function setTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "cued-hooks-"));
    tempDirs.push(dir);
    vi.stubEnv("CUED_HOME", join(dir, ".cued"));
    return dir;
  }

  async function loadHooksService() {
    vi.resetModules();
    return import("./hooks.js");
  }

  it("writes a sample hooks config and validates it", async () => {
    const home = setTempHome();
    const { initHooksConfig, doctorHooksConfig } = await loadHooksService();
    const initialized = initHooksConfig();
    expect(initialized.created).toBe(true);

    const path = join(home, ".cued", "hooks.toml");
    const contents = readFileSync(path, "utf8");
    expect(contents).toContain("[[hooks]]");

    const doctor = doctorHooksConfig();
    expect(doctor.exists).toBe(true);
    expect(doctor.valid).toBe(true);
    expect(doctor.hooks.length).toBeGreaterThan(0);
    expect(contents).toContain("sync.completed");
    expect(contents).toContain("sync.failed");
    expect(contents).not.toContain("message.sent");
  });

  it("reads hook edits on each message and only serializes for an enabled listener", async () => {
    const dir = join(setTempHome(), ".cued");
    const path = join(dir, "hooks.toml");
    const { emitHookEvent } = await loadHooksService();
    const event = "message.received";
    const payload = { toJSON: vi.fn(() => ({ id: "123" })) };
    const emit = () => emitHookEvent(event, payload);

    expect(await emit()).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    mkdirSync(dir);
    const active = `[[hooks]]
event = "message.received"
enabled = true
command = "/bin/cat"
`;
    chmodSync(dir, 0o755);
    writeFileSync(path, "[[hooks]]");
    await expect(emit()).rejects.toThrow("Unsupported hook event");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    writeFileSync(path, active.replace("true", "false"));
    expect(await emit()).toEqual([]);
    writeFileSync(path, active.replace(event, "sync.completed"));
    expect(await emit()).toEqual([]);
    expect(payload.toJSON).not.toHaveBeenCalled();

    writeFileSync(path, active);
    chmodSync(dir, 0o755);
    expect(await emit()).toMatchObject([
      { ok: true, stdout: JSON.stringify({ event, payload: { id: "123" } }, null, 2) },
    ]);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    writeFileSync(path, active.replace("true", "false"));
    expect(await emit()).toEqual([]);
    expect(payload.toJSON).toHaveBeenCalledTimes(1);
  });

  it("runs active hooks from legacy configs without invoking retired send hooks", async () => {
    const home = setTempHome();
    const { emitHookEvent } = await loadHooksService();
    const hooksDir = join(home, ".cued");
    mkdirSync(hooksDir, { recursive: true });

    writeFileSync(
      join(hooksDir, "hooks.toml"),
      `version = 1

[[hooks]]
event = "message.sent"
enabled = true
command = "/retired-send-hook-must-not-run"

[[hooks]]
event = "sync.completed"
enabled = true
command = "/bin/sh"
args = ["-lc", "cat > ${join(home, "hook-payload.json")}"]
`,
      "utf8",
    );

    const results = await emitHookEvent("sync.completed", { ok: true, runId: "123" });
    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(true);
    const payload = readFileSync(join(home, "hook-payload.json"), "utf8");
    expect(payload).toContain('"event": "sync.completed"');
    expect(payload).toContain('"runId": "123"');
  });
});
