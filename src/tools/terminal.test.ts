import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listJobs, LOG_READ, logPath, ownerRun, readJobLog, stopOne, type TermJob, waitOne } from "./terminal.ts";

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

test("a command that still runs is listed however many newer ones ended, and its end is told", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-long-list-"));
  const go = join(root, "go");
  const server = ownerRun(root, "long", "sleep 60", root);
  try {
    const told: (TermJob | undefined)[] = [];
    const own = ownerRun(root, "long", `while [ ! -e ${go} ]; do sleep 0.05; done; echo over; exit 3`, root, (j) => told.push(j));
    const newer = Date.now() + 1000;
    for (let i = 0; i < 301; i++) {
      const id = `bnew${i}`;
      writeFileSync(join(root, "long", "jobs", `${id}.json`), JSON.stringify({ id, num: i + 10, sessionId: "long", command: "true", cwd: root, started: newer + i, ended: newer + i, background: false, pid: 1, reported: true, exit_code: 0, signal: null }));
    }
    const listed = listJobs(root, "long");
    expect(listed.slice(0, 2)).toMatchObject([{ id: server.id, running: true }, { id: own.id, running: true }]);
    expect(listed.slice(2).map((j) => j.id)).toEqual(Array.from({ length: 300 }, (_, i) => `bnew${i + 1}`));
    writeFileSync(go, "");
    expect(await waitOne(root, "long", own.id, 10_000)).toMatchObject({ id: own.id, running: false, exit_code: 3 });
    await own.exited;
    expect(told).toMatchObject([{ id: own.id, exit_code: 3, tail: "over\n" }]);
    // Ended, it is one of the older ones again.
    expect(listJobs(root, "long").map((j) => j.id)).not.toContain(own.id);
  } finally {
    await stopOne("long", server.id);
    rmSync(root, { recursive: true, force: true });
  }
});
