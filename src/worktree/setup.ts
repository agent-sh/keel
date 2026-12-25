// A repository's setup for the worktrees Keel makes: .keel/worktree.json
// {"setup": ["bun install", ...]} runs once in a new worktree, after git made
// it and the files .worktreeinclude names were copied in, so ten agents of one
// repository do not each spend their first steps installing.
//
// It runs commands, so it is held the way a hooks file is: it runs only while
// the owner's pin holds exactly its content and the content of every file of
// .keel/ its commands run (a new or changed file is held and says so). It runs
// as the session's own commands do: under the session's sandbox and network
// rules (src/safety/gate.ts confineFor), nothing when that sandbox is
// read-only (it could write nothing). Its output goes to a file. A line
// NAME=value written to the file $KEEL_ENV_FILE names becomes part of the
// environment of the session's later commands.
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { registerSettings, settings } from "../admin/settings.ts";
import type { Store } from "../core/store.ts";
import { COVER_OVER, coveredFiles, linksOut, pinDigest, pinKey, projectRoot } from "../integrations/hooks.ts";
import { contains, realOf } from "../core/paths.ts";
import { registerVars, sessionScope, toolEnv } from "../tools/jobs.ts";

export type SetupState = "ok" | "failed" | "held" | "running" | "skipped";
// What a setup came to, kept with the worktree: shown on its chip and on the agent's card.
// `ms`: wall time (0 when nothing ran); `note`: why it failed, was held or skipped, or what it left out;
// `log`: the file its output is in; `env`: the file the accepted variables were written to once the setup ended (read for the
// session's later commands); `pending`: not run yet (the head of a pull request waits for trust, or a move brings the work first), or running.
export type SetupOutcome = { state: SetupState; ms: number; steps: number; note?: string; log?: string; env?: string; pending?: boolean };

export const SETUP_FILE = join(".keel", "worktree.json");
// A file longer than this is not pinned: the owner pins what they were shown.
export const SETUP_SHOWN_MAX = 100_000;
// The time one setup may take whole when its file names none: a dependency install on a cold cache and a slow line.
export const SETUP_SECONDS = 900;
const STEPS_MAX = 50, STEP_CHARS = 4_000, ENV_MAX = 64 * 1024, TAIL_CHARS = 1_500;

export type SetupSpec = { commands: string[]; seconds: number; problems: string[] };

// The file's words: {"setup": ["command", ...], "timeout": seconds}. Anything else it holds is named and left alone.
export function parseSetup(text: string): SetupSpec {
  const out: SetupSpec = { commands: [], seconds: SETUP_SECONDS, problems: [] };
  let j: unknown;
  try { j = JSON.parse(text); } catch (e) { out.problems.push(`not JSON: ${(e as Error).message}`); return out; }
  if (!j || typeof j !== "object" || Array.isArray(j)) { out.problems.push("the file is one JSON object"); return out; }
  const o = j as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "setup" && k !== "timeout") out.problems.push(`"${k}" is not read`);
  if (!Array.isArray(o.setup)) out.problems.push('"setup" is a list of shell commands');
  else if (o.setup.length > STEPS_MAX) out.problems.push(`"setup" has more than ${STEPS_MAX} commands`);
  else if (!o.setup.every((c) => typeof c === "string" && c.trim() && c.length <= STEP_CHARS)) out.problems.push(`every command of "setup" is a non-empty string of at most ${STEP_CHARS} characters`);
  else out.commands = (o.setup as string[]).map((c) => c.trim());
  if (o.timeout !== undefined) {
    if (typeof o.timeout === "number" && o.timeout > 0 && Number.isFinite(o.timeout)) out.seconds = o.timeout;
    else out.problems.push('"timeout" is a number of seconds above 0');
  }
  // A file with a problem runs nothing: what it meant is not known.
  if (out.problems.some((p) => !p.endsWith("is not read"))) out.commands = [];
  return out;
}

// A repository's file as it is on disk now, with the digest a pin holds.
export type SetupFile = SetupSpec & { path: string; root: string; text: string; sha256: string; covers: string[]; links: string[]; over: boolean };
export function readSetup(cwd: string): SetupFile | null {
  const root = projectRoot(cwd);
  const path = join(root, SETUP_FILE);
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  const spec = parseSetup(text);
  // The scripts the commands run from .keel/ are part of what is pinned (as for a hook's commands).
  const groups = { setup: [{ hooks: spec.commands.map((command) => ({ type: "command" as const, command })) }] };
  const { files, over } = coveredFiles(root, groups as any);
  const covers = files.filter((f) => f !== path);
  // A .keel/ or a file that is a link out of the repository is not pinned by what the owner read: the target changes without the pin knowing.
  const outside = [join(root, ".keel"), path].filter((f) => { try { return lstatSync(f).isSymbolicLink() && !contains(realOf(root), realOf(f)); } catch { return false; } });
  return { ...spec, path, root, text, sha256: pinDigest(text, root, covers), covers: covers.map((f) => f.slice(root.length + 1)), links: [...outside, ...linksOut(root, covers)].map((f) => f.slice(root.length + 1)), over };
}

// Why a tree's files do not run: the head of a pull request from a fork that nobody the repository trusts wrote (src/safety/head-trust.ts,
// which fills this where that is built; the same hold the hooks file is under). Nothing here until it is.
export const headHeld: {
  of?: (path: string) => { why?: string } | undefined;
  // A worktree made from a held head's commits holds the same files: `from` names the held tree a new one at `commit` is
  // made from (the workspace's own, or another whose branch holds it; `apart`: the commit, when none of the
  // head's is under it), and `carry` holds the new tree as that one is.
  from?: (workspace: string, commit: string) => Promise<{ path: string; apart?: string } | undefined>;
  carry?: (from: { path: string; apart?: string }, to: { path: string; sessionId: string; commit: string }) => void;
} = {};
export const HEAD_HELD = "this folder is the head of a pull request from a fork, which nobody the repository trusts wrote: the owner trusts the head on the session's chip first";

export class SetupPins {
  constructor(private store: Store) {
    store.migrate("CREATE TABLE IF NOT EXISTS worktree_setup_pins (root TEXT PRIMARY KEY, sha256 TEXT NOT NULL, created INTEGER NOT NULL);");
  }
  pinned(root: string): string | undefined {
    return this.store.db.query<{ sha256: string }, [string]>("SELECT sha256 FROM worktree_setup_pins WHERE root = ?").get(pinKey(root))?.sha256;
  }
  // The file as the owner sees it, and whether it runs.
  show(cwd: string): { path: string; exists: boolean; state: "none" | "new" | "changed" | "pinned" | "refused"; text?: string; sha256?: string; commands?: string[]; covers?: string[]; problems: string[] } {
    const f = readSetup(cwd);
    const path = join(projectRoot(cwd), SETUP_FILE);
    if (!f) return { path, exists: false, state: "none", problems: [] };
    const pin = this.pinned(f.root);
    const problems = [...f.problems];
    if (headHeld.of?.(f.root)) problems.unshift(HEAD_HELD);
    if (f.links.length) problems.push(`${f.links.join(", ")} ${f.links.length > 1 ? "are links" : "is a link"} out of the repository or of .keel/: the pin cannot hold what ${f.links.length > 1 ? "they run" : "it runs"}`);
    if (f.over) problems.push(COVER_OVER);
    if (f.text.length > SETUP_SHOWN_MAX) problems.push(`the file is longer than Keel shows whole (${SETUP_SHOWN_MAX} characters), so it cannot be pinned`);
    const refused = problems.some((p) => !p.endsWith("is not read"));
    return { path, exists: true, state: refused ? "refused" : !pin ? "new" : pin === f.sha256 ? "pinned" : "changed", text: f.text.slice(0, SETUP_SHOWN_MAX), sha256: f.sha256, commands: f.commands, covers: f.covers, problems };
  }
  pin(cwd: string, digest: string): string | null {
    const s = this.show(cwd);
    if (!s.exists) return "this folder has no .keel/worktree.json";
    if (s.state === "refused") return s.problems.join("; ");
    if (s.sha256 !== digest) return "the file is no longer the one that was shown: read it again";
    this.store.db.query("INSERT INTO worktree_setup_pins (root, sha256, created) VALUES (?, ?, ?) ON CONFLICT(root) DO UPDATE SET sha256 = excluded.sha256, created = excluded.created").run(pinKey(projectRoot(cwd)), digest, Date.now());
    return null;
  }
}

// What the daemon gives this module (src/server/routes/worktrees.ts and permissions.ts): how the session's
// commands are confined, and how a setup that did not run well is told on its session.
export const setupHook: {
  // The session's confinement for a command that runs in `path`, `tool` being a folder it may write besides.
  // `skip`: why none may run; no wrap: the session's commands run unconfined.
  confine?: (sessionId: string, path: string, tool: string) => { wrap?: (argv: string[]) => string[]; skip?: string };
  told?: (sessionId: string, o: SetupOutcome, cause: string) => void;
  // Files .worktreeinclude names that a new worktree did not get: its checkout has something of its own there.
  notCopied?: (sessionId: string, files: string[]) => void;
  // The file of variables a session's worktree setup chose.
  envOf?: (sessionId: string) => string | undefined;
  // The head of a pull request was trusted by the owner (src/safety/head-trust.ts calls this where it records that): a setup
  // held for it runs now.
  headTrusted?: (sessionId: string) => void;
} = {};

// What a setup may set for the session's commands is what the owner names: a setup variable is taken only when its name
// matches a pattern of the setting worktree_setup.env (names, `*` for any run of characters; empty by default: nothing is
// taken). A list of names to refuse cannot be complete (LESSOPEN, RUSTC_WRAPPER, npm_config_script_shell and a hundred more
// make a program run another), so the owner names what a repository's setup may set (NODE_ENV, CI, a database URL).
const NAME_PATTERN = /^[A-Za-z_*][A-Za-z0-9_*]*$/;
registerSettings("worktree_setup", { env: [] as string[] }, (v) => {
  if (!Array.isArray(v.env) || v.env.length > 200 || !v.env.every((p: unknown) => typeof p === "string" && p.length <= 100 && NAME_PATTERN.test(p))) return "env is a list of variable names, with * for any run of characters (at most 200)";
  return undefined;
});
export const allowPatterns = (): string[] => settings().worktree_setup?.env ?? [];
const matches = (pattern: string, name: string) => pattern === name || (pattern.includes("*") && new RegExp(`^${pattern.replace(/\*/g, ".*")}$`).test(name));
export const allowedName = (n: string, patterns: string[] = allowPatterns()) => !refusedName(n) && patterns.some((p) => matches(p, n));

// The floor: names that are never taken from a setup, whatever the owner allows. They change what a program loads, runs or
// reaches, or are Keel's own. GIT_* is on it but for the few that name the author.
const GIT_OK = /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/;
const REFUSED_NAME = /^(PATH|HOME|TMPDIR|TMP|TEMP|SHELL|IFS|ENV|BASH_ENV|BASHOPTS|SHELLOPTS|PS[0-9]|PROMPT_COMMAND|CDPATH|GLOBIGNORE|LD_.*|DYLD_.*|GCONV_PATH|LOCPATH|NLSPATH|HOSTALIASES|MALLOC_.*|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|BUN_.*|PYTHON.*|PERL5.*|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|SSL_CERT_.*|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|EDITOR|VISUAL|PAGER|XDG_.*|SSH_.*|GIT_.*|.*_PROXY|.*_proxy|NO_PROXY|no_proxy)$/;
export const refusedName = (n: string) => n.startsWith("KEEL_") || (REFUSED_NAME.test(n) && !GIT_OK.test(n));

// The variables a setup wrote: NAME=value lines (a value may be quoted). `env`: taken. `left`: a line that is not one, and a
// name on the floor. `unlisted`: a name no pattern of the owner's matches. Only names are kept of a line not taken: a value
// may be a secret.
export function parseEnvFile(text: string, patterns: string[] = allowPatterns()): { env: Record<string, string>; left: string[]; unlisted: string[] } {
  const env: Record<string, string> = {}, left: string[] = [], unlisted: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) { left.push("a line that is not NAME=value"); continue; }
    if (refusedName(m[1]!) || m[2]!.includes("\0")) { left.push(m[1]!); continue; }
    if (!allowedName(m[1]!, patterns)) { unlisted.push(m[1]!); continue; }
    let v = m[2]!;
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    env[m[1]!] = v;
  }
  return { env, left, unlisted };
}

// The file is read again only when it changed (a command asks for the environment at every start).
const envCache = new Map<string, { key: string; env: Record<string, string> }>();
export function envFrom(file: string): Record<string, string> {
  let st;
  try { st = statSync(file, { bigint: true }); } catch { return {}; }
  const key = `${st.ino}:${st.size}:${st.mtimeNs}`;
  const hit = envCache.get(file);
  if (hit?.key === key) return allowedOf(hit.env);
  // The copy the setup's end wrote: a JSON object of the accepted variables.
  const env: Record<string, string> = {};
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    for (const [k, v] of Object.entries(j ?? {})) if (typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !refusedName(k) && !v.includes("\0")) env[k] = v;
  } catch { return {}; }
  if (envCache.size > 256) envCache.clear();
  envCache.set(file, { key, env });
  return allowedOf(env);
}
// What the owner allows now: a pattern taken away takes its variables from the session's next command.
const allowedOf = (env: Record<string, string>) => {
  const patterns = allowPatterns();
  return Object.fromEntries(Object.entries(env).filter(([k]) => allowedName(k, patterns)));
};
registerVars((sessionId) => { const f = setupHook.envOf?.(sessionId); return f ? envFrom(f) : {}; });

const tail = (file: string) => { try { return readFileSync(file, "utf8").trimEnd().slice(-TAIL_CHARS); } catch { return ""; } };
const words = (s: string) => s.length > 80 ? `${s.slice(0, 77)}...` : s;

// Runs the setup of the worktree at `path` (null when it names none). `dir`: a folder of the setup's own, outside
// the worktree, holding its output and its variables. `madeFor`: the session whose rules confine it.
export async function runSetup(o: { path: string; dir: string; madeFor: string; pins: SetupPins }): Promise<SetupOutcome | null> {
  const f = readSetup(o.path);
  if (!f) return null;
  const shown = o.pins.show(o.path);
  const held = (note: string): SetupOutcome => ({ state: "held", ms: 0, steps: 0, note });
  if (shown.state === "refused") return held(`.keel/worktree.json cannot run: ${shown.problems.join("; ")}`);
  if (shown.state === "new") return held("the repository's .keel/worktree.json is not pinned: you read it and pin it in the Trust panel before it runs, and a worktree made after that runs it");
  if (shown.state === "changed") return held("the repository's .keel/worktree.json changed since you pinned it (the file or a script it runs): pin it again in the Trust panel, and a worktree made after that runs it");
  if (!f.commands.length) return { state: "ok", ms: 0, steps: 0, note: "the file names no command" };
  const how = setupHook.confine?.(o.madeFor, o.path, o.dir);
  if (!how) return { state: "skipped", ms: 0, steps: 0, note: "not run: the daemon's permission rules are not loaded" };
  if (how.skip) return { state: "skipped", ms: 0, steps: 0, note: `not run: ${how.skip}` };
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  const log = join(o.dir, "output.log"), envFile = join(o.dir, "env"), final = `${o.dir}.env`;
  writeFileSync(log, ""); writeFileSync(envFile, "", { mode: 0o600 }); rmSync(final, { force: true });
  const started = Date.now(), deadline = started + f.seconds * 1000;
  const env = { ...toolEnv(o.madeFor), KEEL_ENV_FILE: envFile, KEEL_WORKTREE: o.path };
  let step = 0;
  for (const command of f.commands) {
    step++;
    appendFileSync(log, `$ ${command}\n`);
    const left = deadline - Date.now();
    let code: number | null = null, signal: string | null = null, why = "", timedOut = false;
    if (left <= 0) why = `the ${f.seconds} s the setup may take were used up before step ${step}`;
    else {
      const fd = openSync(log, "a");
      try {
        // In a scope of its own, as the session's commands run (else in a process group of its own): what the step leaves running,
        // a process that started a session of its own too, is stopped with it, at its end and at the time limit.
        const scope = sessionScope("setup", how.wrap ? how.wrap(["bash", "-c", command]) : ["bash", "-c", command], o.madeFor);
        const unit = scope.cgroup ? basename(scope.cgroup) : undefined;
        const p = Bun.spawn(scope.argv, { cwd: o.path, env: { ...env, ...scope.env }, stdin: "ignore", stdout: fd, stderr: fd, detached: !unit });
        const release = scope.hold(p.pid);
        const stop = async () => {
          if (!unit) { try { process.kill(-p.pid, "SIGKILL"); await Bun.sleep(25); } catch {} return; }
          try { await Bun.spawn(["systemctl", "--user", "kill", "--signal=SIGKILL", unit], { stdout: "ignore", stderr: "ignore" }).exited; } catch {}
        };
        const timer = setTimeout(() => { timedOut = true; void stop(); }, left);
        try { code = await p.exited; } finally { clearTimeout(timer); await stop(); release(); }
        signal = p.signalCode == null ? null : String(p.signalCode);
      } catch (e) { why = `step ${step} did not start: ${(e as Error).message}`; }
      finally { closeSync(fd); }
      if (!why && timedOut) why = `stopped at the ${f.seconds} s the setup may take, in step ${step} (${words(command)})`;
      else if (!why && signal) why = `step ${step} (${words(command)}) ended on ${signal}`;
      else if (!why && code !== 0) why = `step ${step} (${words(command)}) exited ${code}`;
    }
    if (why) {
      const out = tail(log);
      rmSync(envFile, { force: true });
      return { state: "failed", ms: Date.now() - started, steps: step - 1, note: `${why}${out ? `. Its last output:\n${out}` : ""}`, log };
    }
  }
  // Read once, after every step and what it left running was stopped; what the session's commands get is this copy, in a file
  // beside the setup's folder (a process of the setup that got away writes to the folder, never to the copy).
  const { env: vars, left, unlisted } = parseEnvFile((() => { try { return readFileSync(envFile, "utf8").slice(0, ENV_MAX); } catch { return ""; } })());
  rmSync(envFile, { force: true });
  const set = Object.keys(vars);
  if (set.length) writeFileSync(final, JSON.stringify(vars), { mode: 0o600 });
  const names = (l: string[]) => [...new Set(l)].join(", ");
  const note = [
    set.length ? `sets ${set.join(", ")} for the session's commands` : "",
    unlisted.length ? `not taken from $KEEL_ENV_FILE: ${names(unlisted)}. A setup's variables are taken only when you name them: add the name to "Variables a worktree setup may set" in Settings (worktree_setup.env)` : "",
    left.length ? `left out of $KEEL_ENV_FILE: ${names(left)} (a line that is not NAME=value, Keel's own names, and names that change what a program loads or runs are never taken)` : "",
  ].filter(Boolean).join("; ");
  return { state: "ok", ms: Date.now() - started, steps: step, log, ...(set.length ? { env: final } : {}), ...(note ? { note } : {}) };
}

// A worktree's files are gone with it.
export function dropSetup(dir: string) { rmSync(dir, { recursive: true, force: true }); rmSync(`${dir}.env`, { force: true }); }

// Where a worktree's setup keeps its files: beside the folder Keel makes worktrees in, never inside one.
export const setupDir = (worktreesRoot: string, path: string) => join(dirname(worktreesRoot), "worktree-setup", basename(path));
export const has = (path: string) => existsSync(join(path, SETUP_FILE));
