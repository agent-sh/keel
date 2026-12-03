import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LOG_READ, logPath, readJobLog } from "./terminal.ts";

test("a backwards log page joins its neighbours at a UTF-8 boundary", () => {
  const root = mkdtempSync(join(tmpdir(), "keel-log-pages-"));
  try {
    const path = logPath(root, "session", "job");
    mkdirSync(dirname(path), { recursive: true });
    const text = "start 🌳" + "z".repeat(LOG_READ - 6) + "🌸";
    writeFileSync(path, text);
    const last = readJobLog(root, "session", "job", 0, Number.MAX_SAFE_INTEGER)!;
    const first = readJobLog(root, "session", "job", 0, last.from)!;
    expect(first.to).toBe(last.from);
    expect(first.text + last.text).toBe(text);
    expect(readJobLog(root, "session", "job", last.from)?.text).toBe(last.text);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
