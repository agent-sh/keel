// The claim on a state folder: an exclusive lock on an empty SQLite file of
// its own (never keel.db), held by the kernel for the process. Two starts at
// once cannot both get it, and it ends with the process however it dies, so
// there is no stale claim to take over. Kept per process: a hot reload has it.
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const CLAIM = "daemon.claim";
const claims: Map<string, Database> = ((globalThis as any).__keelClaims ??= new Map());

// The state folder, made for its owner alone, and one that was open to others closed to them: it holds every
// conversation, and SQLite makes the store's files readable to whoever can enter it. Done on the folder, so no
// file of the store is touched. (A folder shared by design, as /tmp, and one of another account are left as they are.)
export function ownStateDir(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    const st = statSync(stateDir);
    if (st.uid === process.getuid?.() && st.mode & 0o077 && !(st.mode & 0o1000)) chmodSync(stateDir, st.mode & 0o700);
  } catch {} // a file system with no modes
}

export const hasClaim = (stateDir: string) => claims.has(stateDir);

export function claimState(stateDir: string): { release: () => void } | null {
  if (claims.has(stateDir)) return { release: () => {} };
  ownStateDir(stateDir);
  const db = new Database(join(stateDir, CLAIM), { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if (/^SQLITE_(BUSY|LOCKED)/.test((e as { code?: string }).code ?? "")) return null;
    throw e;
  }
  claims.set(stateDir, db);
  return { release: () => { claims.delete(stateDir); db.close(); } };
}

// The lock is a POSIX record lock: it goes when this process closes any
// handle of the file, so a read of the claim file from inside the daemon
// would drop the claim without a word. The daemon's own file tools ask here
// first and leave the file alone. (Another process, a shell command included,
// can read it freely.)
export function isClaimFile(path: string): boolean {
  if (!claims.size) return false;
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  const p = real(path);
  // By its name in a claimed folder, or as the same file under another name (a hard link): closing a descriptor of
  // either drops the lock.
  let st: { ino: number; dev: number } | undefined;
  try { st = statSync(p); } catch {} // not there: only its name can say
  for (const dir of claims.keys()) {
    if (basename(p) === CLAIM && real(dir) === dirname(p)) return true;
    if (!st) continue;
    try { const own = statSync(join(dir, CLAIM)); if (own.ino === st.ino && own.dev === st.dev) return true; } catch {} // no claim file there
  }
  return false;
}
// The state folders this process holds a claim on, and the claim's name there (heldFileOf asks about them).
export const claimedDirs = (): string[] => [...claims.keys()];
export const CLAIM_FILE = CLAIM;
export const claimNote = (path: string) => `${path} is the daemon's claim on its state folder. It is empty, and it is not opened from inside the daemon.`;
