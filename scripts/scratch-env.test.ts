import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a scratch daemon has a keyring service of its own, or the one the caller names", () => {
  const dir = mkdtempSync(join(tmpdir(), "scratch-env-"));
  const service = (more: Record<string, string>) => {
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "scratch-env.ts"), dir], { env: { PATH: process.env.PATH ?? "", HOME: dir, ...more }, stdout: "pipe", stderr: "pipe" });
    return /^export KEEL_KEYRING_SERVICE='(.*)'$/m.exec(p.stdout.toString())?.[1];
  };
  try {
    expect(service({})).toBe("keel-scratch");
    expect(service({ KEEL_KEYRING_SERVICE: "named" })).toBe("named");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
