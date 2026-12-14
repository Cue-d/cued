import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.each(["arm64", "x64"])("rejects corrupt cached and downloaded Node archives for %s", (arch) => {
  const root = mkdtempSync(join(tmpdir(), "cued-node-"));
  try {
    const version = readFileSync(".nvmrc", "utf8").trim();
    const archive = join(root, `node-v${version}-darwin-${arch}.tar.gz`);
    writeFileSync(archive, "bad cache");
    // Return an invalid download without contacting the network.
    writeFileSync(
      join(root, "curl"),
      '#!/bin/sh\nset -eu\nwhile [ "$1" != "-o" ]; do shift; done\nprintf invalid > "$2"\n',
      { mode: 0o755 },
    );
    const dest = join(root, "runtime");
    const result = spawnSync("bash", ["scripts/fetch-node-runtime-macos.sh", arch, dest], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        CUED_NODE_RUNTIME_CACHE_DIR: root,
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Checksum mismatch");
    expect(existsSync(dest)).toBe(false);
    expect(readFileSync(archive, "utf8")).toBe("bad cache");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
