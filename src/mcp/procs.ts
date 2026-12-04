// The stdio servers a daemon started, so that none outlives it. A server is
// told to go by its input closing; one that ignores that is ended by signal:
// when the daemon exits, after a short grace, and, when the daemon was killed
// before it could, by the next daemon of the same state folder, which finds
// it by the pid and start time written down here.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { darwinProcess } from "../tools/darwin-jobs.ts";

type Child = { pid: number; kill(signal?: number | NodeJS.Signals): void; exited: Promise<unknown> };
type Rec = { born: string; name: string };

// Darwin reports the start in seconds and microseconds, Linux in ticks since boot.
// A gone, zombie or unreadable process has no usable identity.
export function born(pid: number): string | null {
  try {
    if (process.platform === "darwin") {
      const p = darwinProcess(pid);
      return p && !p.ended ? p.start : null;
    }
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return after[0] === "Z" || after[0] === "X" ? null : after[19] ?? null;
  } catch {
    return null;
  }
}

const file = (stateDir: string) => join(stateDir, "mcp-procs.json");
const read = (stateDir: string): Record<string, Rec> => {
  try { return JSON.parse(readFileSync(file(stateDir), "utf8")); } catch { return {}; }
};
const write = (stateDir: string, recs: Record<string, Rec>) => {
  try {
    if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
    const path = file(stateDir);
    writeFileSync(path + ".tmp", JSON.stringify(recs), { mode: 0o600 });
    renameSync(path + ".tmp", path);
  } catch {} // the record is a safety net: a start goes on without it
};
const forget = (stateDir: string, pid: number, mark: string) => {
  const recs = read(stateDir);
  if (recs[pid]?.born !== mark) return;
  delete recs[pid];
  write(stateDir, recs);
};

type Owner = { session: string; lsp: string };
const live = new Map<Child, (Owner & { pid: number; born: string }) | undefined>();
export const serverOwners = () => [...live.values()].filter(o => o !== undefined);
let hooked = false;
// How long a server told to stop is given before it is killed, when the daemon exits.
export const EXIT_GRACE_MS = 300;

// The daemon exits: every server it still has is told to stop, given a
// moment, and killed. Nothing else runs after this, so the wait is a plain one.
function endAll() {
  const left = [...live.keys()];
  if (!left.length) return;
  for (const p of left) try { p.kill("SIGTERM"); } catch {}
  const until = Date.now() + EXIT_GRACE_MS;
  const canReadState = process.platform === "darwin" || existsSync("/proc/self");
  const gone = (p: Child) => { try { process.kill(p.pid, 0); } catch { return true; } return canReadState && born(p.pid) === null; };
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < until && !left.every(gone)) Atomics.wait(pause, 0, 0, 20);
  for (const p of left) if (!gone(p)) try { p.kill("SIGKILL"); } catch {}
}

// A server this daemon started. `stateDir`: where it is written down for the next daemon.
export function track(stateDir: string | undefined, proc: Child, name: string, owner?: Owner) {
  const mark = stateDir || owner ? born(proc.pid) : null;
  live.set(proc, owner && mark ? { ...owner, pid: proc.pid, born: mark } : undefined);
  if (!hooked) {
    hooked = true;
    process.on("exit", endAll);
  }
  if (stateDir && mark) write(stateDir, { ...read(stateDir), [proc.pid]: { born: mark, name } });
  void proc.exited.then(() => {
    live.delete(proc);
    if (stateDir && mark) forget(stateDir, proc.pid, mark);
  });
}

// At a start: the servers the daemon before left running (it was killed, or
// they ignored its end) are ended. Each is the process written down, by pid
// and start time; one of this process's own is left alone. Returns their names.
export function reapLeft(stateDir: string, graceMs = 2000): string[] {
  const recs = read(stateDir);
  const mine = new Set([...live.keys()].map((p) => String(p.pid)));
  const ended: string[] = [];
  const keep: Record<string, Rec> = {};
  for (const [pid, r] of Object.entries(recs)) {
    if (mine.has(pid)) { keep[pid] = r; continue; }
    const target = Number(pid);
    if (!Number.isSafeInteger(target) || target <= 1 || target === process.pid || !r?.born || born(target) !== r.born) continue;
    // Keep the identity until the grace period ends, even if this daemon exits first.
    keep[pid] = r;
    ended.push(r.name);
    try { process.kill(target, "SIGTERM"); } catch {}
    setTimeout(() => {
      if (born(target) === r.born) try { process.kill(target, "SIGKILL"); } catch { return; }
      forget(stateDir, target, r.born);
    }, graceMs).unref?.();
  }
  if (Object.keys(recs).length !== Object.keys(keep).length) write(stateDir, keep);
  return ended;
}
