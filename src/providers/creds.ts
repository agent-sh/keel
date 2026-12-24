// Provider keys. An environment variable wins; else the named keyring entry,
// read through `cred-get` (Secret Service, then systemd-creds). A key is held in
// memory for a few minutes only, so a keyring is not asked once per request (a
// keyring read costs the keyring daemon CPU) and a rotated key is picked up soon.
// A key is never logged, never written, never put in an error.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { outputOf } from "../core/proc.ts";
import { homeDir } from "../core/paths";

const TTL = 5 * 60_000;
const cache = new Map<string, { value: string; at: number; source: "keyring" | "credential helper" }>();
const missing = new Map<string, number>();

export type KeySource = { env?: string; cred?: string };

// KEEL_CRED_GET names the helper to run instead (a test or a scratch daemon
// points it at a program that prints nothing, so the owner's own credential
// helper is never run for it).
function credGet(): string {
  if (process.env.KEEL_CRED_GET) return process.env.KEEL_CRED_GET;
  const local = join(homeDir(), ".local/bin/cred-get");
  return existsSync(local) ? local : "cred-get";
}

// Keys the owner saved through Keel live in the system keyring (Secret
// Service, macOS Keychain, Windows Credential Manager) under this service.
export const keyringService = () => process.env.KEEL_KEYRING_SERVICE || "keel-bun";
// A separate HOME or service name still reaches the user's macOS Keychain.
export const systemKeyringOff = () => process.env.KEEL_SYSTEM_KEYRING === "off";

// A headless Linux box (no display) has no one to answer a keyring's unlock
// prompt: Bun.secrets.get on a locked collection then waits on that prompt and
// never answers. Verified against a scratch Secret Service with a locked
// collection and no display: the read did not return in 8 s, unlocked it returned
// in milliseconds.
export const headless = (): boolean =>
  process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

export const KEYRING_WAIT_MS = 1500;

// The keyring read, replaceable by a test.
export const keyringRead = {
  async get(service: string, name: string): Promise<string | null> {
    if (systemKeyringOff()) throw new Error("System keyring access is disabled.");
    return Bun.secrets.get({ service, name });
  },
};
// The keyring's changes, replaceable the same way.
export const keyringWrite = {
  set: (service: string, name: string, value: string): Promise<void> => Bun.secrets.set({ service, name, value }),
  delete: (service: string, name: string): Promise<boolean> => Bun.secrets.delete({ service, name }),
};

// Entries whose last read did not answer in time: the keyring is locked.
const locked = new Set<string>();
const reading = new Map<string, Promise<string | null>>();

function readOnce(name: string): Promise<string | null> {
  let p = reading.get(name);
  if (!p) {
    p = Promise.resolve()
      .then(() => keyringRead.get(keyringService(), name))
      .then((v) => v || null, () => null) // no keyring on this machine: the next source answers
      .finally(() => reading.delete(name));
    reading.set(name, p);
  }
  return p;
}

// What a keyring call answers, or LATE when nobody is there to unlock it and it has not answered in time.
const LATE = Symbol("late");
async function inTime<T>(call: Promise<T>): Promise<T | typeof LATE> {
  if (!headless()) return call;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((r) => { timer = setTimeout(() => r(LATE), KEYRING_WAIT_MS); });
  try { return await Promise.race([call, late]); } finally { clearTimeout(timer); }
}

// An entry of Keel's own service, as it was saved. Null: there is none, or the
// keyring is locked. The unlock may come later: `later` is then given the value.
export async function readEntry(name: string, later: (value: string) => void): Promise<string | null> {
  const read = readOnce(name);
  const got = await inTime(read);
  if (got !== LATE) { locked.delete(name); return got; }
  locked.add(name);
  void read.then((v) => { if (v && locked.delete(name)) later(v); });
  return null;
}

async function ownKeyring(name: string): Promise<string | null> {
  const got = await readEntry(name, (v) => {
    if (!v.trim()) return;
    cache.set(name, { value: v.trim(), at: Date.now(), source: "keyring" });
    missing.delete(name);
  });
  return got?.trim() || null;
}

// Saves a key to the system keyring; the value is never written anywhere else.
export async function saveKey(name: string, value: string) {
  if (systemKeyringOff()) throw new Error("System keyring access is disabled.");
  if (await inTime(keyringWrite.set(keyringService(), name, value)) === LATE) throw new Error("the keyring is locked");
  cache.delete(name);
  missing.delete(name);
}

export async function deleteKey(name: string): Promise<boolean> {
  cache.delete(name);
  if (systemKeyringOff()) return false;
  try { return await inTime(keyringWrite.delete(keyringService(), name)) === true; } catch { return false; }
}

// The cred-get helper, when this machine has one (another store behind one command).
async function helper(name: string): Promise<string> {
  const bin = credGet();
  if (bin === "cred-get" && !Bun.which("cred-get")) return "";
  const p = Bun.spawn([bin, name], { stdin: "ignore", stdout: "pipe", stderr: "ignore", cwd: homeDir() });
  const timer = setTimeout(() => p.kill(), locked.has(name) ? KEYRING_WAIT_MS : 20_000);
  const { out } = await outputOf(p);
  clearTimeout(timer);
  return out.split("\n")[0]!.trim();
}

// The key, or null when no source holds one: the variable, else the keyring
// entry (Keel's own keyring service, then the cred-get helper).
export async function key(src: KeySource): Promise<string | null> {
  if (src.env && process.env[src.env]) return process.env[src.env]!.trim();
  if (!src.cred) return null;
  const hit = cache.get(src.cred);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const stored = await ownKeyring(src.cred);
  const out = stored ?? await helper(src.cred);
  if (!out) {
    missing.set(src.cred, Date.now());
    return null;
  }
  missing.delete(src.cred);
  cache.set(src.cred, { value: out, at: Date.now(), source: stored ? "keyring" : "credential helper" });
  return out;
}

// Whether a source can be expected to answer, without reading the value: an
// environment variable, or a keyring entry whose last read did not come back
// empty (one never read counts: its first read decides).
export function configured(src: KeySource): boolean {
  if (src.env && process.env[src.env]) return true;
  if (!src.cred) return false;
  return !missing.has(src.cred);
}

// Reads again a keyring entry last found empty, when that was at least
// `olderThanMs` ago: a key saved outside Keel since, or a keyring that was
// locked then, makes the source configured again.
export async function recheck(src: KeySource, olderThanMs = 0): Promise<void> {
  if (!src.cred || (src.env && process.env[src.env])) return;
  const m = missing.get(src.cred);
  if (m !== undefined && Date.now() - m >= olderThanMs) await key(src);
}

// The first look for a key nobody has read yet (configured() counts it as
// there until then): after it, whether the source holds a key is known. One
// look at a time for an entry, however many ask.
const looking = new Map<string, Promise<void>>();
export function look(src: KeySource): Promise<void> {
  if (!src.cred || (src.env && process.env[src.env]) || cache.has(src.cred) || missing.has(src.cred)) return Promise.resolve();
  const cred = src.cred;
  let p = looking.get(cred);
  if (!p) {
    p = key(src).then(() => {}, () => {}).finally(() => looking.delete(cred));
    looking.set(cred, p);
  }
  return p;
}

// Nobody has read this source's keyring entry yet: no look has ended.
export const unread = (src: KeySource): boolean => !!src.cred && !(src.env && process.env[src.env]) && !cache.has(src.cred) && !missing.has(src.cred);

// How long a source found empty is left alone before a request for its provider reads it again.
export const MISSING_RECHECK_MS = TTL;

export function forget(src: KeySource) {
  if (src.cred) cache.delete(src.cred);
}

// Which store supplied the last successful read. This never opens the keyring.
export function lastKeyStore(name: string) {
  return missing.has(name) ? undefined : cache.get(name)?.source;
}

export function shown(src: KeySource): string {
  if (src.env && process.env[src.env]) return `$${src.env}`;
  if (!src.cred) return "no key";
  const store = lastKeyStore(src.cred);
  if (store) return `${store} ${src.cred}`;
  return locked.has(src.cred) ? `keyring ${src.cred} is locked` : `keyring ${src.cred}`;
}

// A one-way fingerprint of what identifies an account and endpoint: the
// endpoint, the key source, and an environment key's value (a keyring entry is
// named, not read, so this never costs a keyring read).
export function fingerprint(...parts: (string | undefined)[]): string {
  return new Bun.CryptoHasher("sha256").update(parts.map((p) => p ?? "").join("\0")).digest("hex").slice(0, 16);
}

export const sourceIdentity = (src: KeySource) =>
  src.env && process.env[src.env] ? `env:${src.env}:${process.env[src.env]!.trim()}` : src.cred ? `cred:${src.cred}` : "";
