// The owner's hook commands at fixed points of a session, in the shape Claude
// Code and Codex share: { "hooks": { "<Event>": [{ "matcher": "<regex>",
// "hooks": [{ "type": "command", "command", "timeout"?, "onFailure"? }] }] } }.
// The owner's file (~/.config/keel-bun/hooks.json) always runs; a
// repository's .keel/hooks.json runs only once the owner pinned exactly that
// content and the content of every file under .keel/ its commands run (a
// changed file or script runs nothing until pinned again). A pin belongs to
// the repository (its git common dir), so its worktrees keep it.
//
// What a hook can do: block a call or a prompt, send a call to the owner, add
// context for the model (with the call's result; after the prompt), keep a turn
// going (Stop), answer a permission request, change a call's input before it
// is judged, and allow a call:
// that answers the call's low-risk ask in the owner's place and nothing more
// (src/safety/gate.ts: no high-risk card, no never-allowed command, nothing in
// Read only or Plan). A command hook marked `async` or `asyncRewake` runs in
// the background: its words wait for the session's next turn, and an
// asyncRewake one that exits with code 2 wakes the session.
import { mcpFields } from "../core/mcp-call.ts";
import { configRefused, sessionFoldersOf } from "../core/named-config.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { contains, realOf, homeDir } from "../core/paths.ts";
import { locate } from "../core/git.ts";
import type { Store } from "../core/store.ts";
import type { Session } from "../core/types.ts";
import { tacitToolCall } from "./tacit.ts";
import { configDir } from "../providers/config.ts";
import { chunks, outputOf } from "../core/proc.ts";
import { hookSaid } from "../engine/hooks.ts";
import { cutTitle } from "../engine/title.ts";
import { homeOf } from "../safety/credentials.ts";
import { shellText } from "../safety/policy.ts";
import { globMatch, splitCommand } from "../safety/shell.ts";
import { spell, spellPattern } from "../safety/spellings.ts";
import { timed } from "../admin/stall.ts";
import { headHold } from "../safety/head-trust.ts";
import { enabledUnits, type Unit } from "../plugins/registry.ts";
import { substitute } from "../plugins/options.ts";
import { hookOptions, waiting } from "../plugins/settings.ts";
import { scrubbedEnv } from "../safety/env-secret.ts";
import { isOutside } from "../core/outside.ts";

// The events Keel fires, the ones existing hook files use most first. What
// each carries and what its hooks can answer: README, Hooks.
export const EVENTS = [
  "SessionStart", "Stop", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "UserPromptExpansion", "PreToolUse", "StopFailure",
  "SubagentStop", "SessionEnd", "PermissionRequest", "PreCompact", "SubagentStart", "PostCompact", "Notification", "PermissionDenied",
  "PostToolBatch", "Interrupt", "PreModelRequest", "PostModelRequest", "Elicitation", "ElicitationResult",
] as const;
export type HookEvent = (typeof EVENTS)[number];

// Events Claude Code documents that Keel has no moment for. A file that names
// one loads; its hooks never run, and the file's list says why.
export const NOT_FIRED: Record<string, string> = {
  Setup: "Keel has no init or maintenance run",
  InstructionsLoaded: "instruction files are part of the system prompt Keel keeps with the session, and no hook point reads them yet",
  MessageDisplay: "the page renders the reply as it streams, with no step a hook could take part in",
  TaskCreated: "the task list is written whole by one tool: a PreToolUse hook on that tool sees it",
  TaskCompleted: "the task list is written whole by one tool: a PostToolUse hook on that tool sees it",
  TeammateIdle: "Keel has no agent teams",
  ConfigChange: "Keel reads its config files when it uses them and watches none for a session",
  CwdChanged: "a session's folder does not change while it runs: every command starts in it",
  DirectoryAdded: "no hook point where a folder is added to a session yet",
  FileChanged: "Keel watches no files for a session",
  WorktreeCreate: "Keel makes its agents' worktrees itself, and a hook does not replace that",
  WorktreeRemove: "Keel removes the worktrees it made itself",
  PreModelSwitch: "no hook point on a model switch yet",
  PostModelSwitch: "no hook point on a model switch yet",
};

// What an event's hooks can answer. `context`: text for the model; `text`: plain
// stdout is such text; `block`: exit code 2, decision "block" or continue false
// refuses the thing; `goOn`: they send the session back to work instead.
type Can = { context?: true; text?: true; block?: true; goOn?: true };
const CAN: Record<HookEvent, Can> = {
  SessionStart: { context: true, text: true },
  SubagentStart: { context: true, text: true },
  UserPromptSubmit: { context: true, text: true, block: true },
  UserPromptExpansion: { context: true, text: true, block: true },
  PreToolUse: { context: true, text: true, block: true },
  PostToolUse: { context: true, text: true, block: true },
  PostToolUseFailure: { context: true, text: true, block: true },
  PostToolBatch: { context: true, text: true, block: true },
  PermissionRequest: { block: true },
  Stop: { goOn: true },
  // Block: decline the request, or the answer. Their own answer is `hookSpecificOutput.action` and `content`.
  Elicitation: { block: true }, ElicitationResult: { block: true },
  // Told only: nothing they answer changes what Keel does.
  SubagentStop: {}, StopFailure: {}, SessionEnd: {}, PermissionDenied: {}, PreCompact: {}, PostCompact: {}, Notification: {}, Interrupt: {}, PreModelRequest: {}, PostModelRequest: {},
};
// Events whose hooks get `if` (a tool and a pattern); on the others a hook with `if` never runs.
const TOOL_EVENTS = new Set<string>(["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied"]);
// Seconds a hook gets when it names none: [default, most it may ask for].
const TIMEOUTS: Partial<Record<HookEvent, [number, number]>> = { UserPromptSubmit: [30, 600], UserPromptExpansion: [30, 600], SessionEnd: [1.5, 60], Interrupt: [1, 3] };
// What runs for an event: a shell command (or, with `args`, a program run
// without a shell), a POST of the event to a URL, or a tool of a connected
// MCP server. A `prompt` or `agent` handler is read and not run: see parseHooks.
type Common = { timeout?: number; onFailure?: "block" | "continue"; if?: string };
// `async`: the command runs in the background (see background below);
// `asyncRewake`: the same, with its time limit, and exit code 2 wakes the session.
type Handler =
  | (Common & { type: "command"; command: string; args?: string[]; async?: boolean; asyncRewake?: boolean; allowedEnvVars?: string[] })
  | (Common & { type: "http"; url: string; headers?: Record<string, string>; allowedEnvVars?: string[] })
  | (Common & { type: "mcp_tool"; server: string; tool: string; input?: Record<string, unknown> });
// Why a handler cannot run, or nothing.
function handlerProblem(h: any): string | null {
  const text = (v: unknown) => typeof v === "string" && !!v.trim();
  switch (h?.type) {
    case "command":
      if (!text(h.command)) return "a command hook needs a command";
      for (const k of ["async", "asyncRewake"]) if (h[k] !== undefined && typeof h[k] !== "boolean") return `a command hook's ${k} must be true or false`;
      if (h.allowedEnvVars !== undefined && !(Array.isArray(h.allowedEnvVars) && h.allowedEnvVars.every((a: unknown) => typeof a === "string"))) return "a command hook's allowedEnvVars must be a list of names";
      return h.args === undefined || (Array.isArray(h.args) && h.args.every((a: unknown) => typeof a === "string")) ? null : "a command hook's args must be a list of strings";
    case "http":
      if (!text(h.url) || !/^https?:\/\//.test(h.url)) return "an http hook needs an http or https url";
      if (h.headers !== undefined && (!h.headers || typeof h.headers !== "object" || Object.values(h.headers).some((v) => typeof v !== "string"))) return "an http hook's headers must be strings";
      return h.allowedEnvVars === undefined || (Array.isArray(h.allowedEnvVars) && h.allowedEnvVars.every((a: unknown) => typeof a === "string")) ? null : "an http hook's allowedEnvVars must be a list of names";
    case "mcp_tool":
      if (!text(h.server) || !text(h.tool)) return "an mcp_tool hook needs a server and a tool";
      return h.input === undefined || (h.input && typeof h.input === "object" && !Array.isArray(h.input)) ? null : "an mcp_tool hook's input must be an object";
    case "prompt":
    case "agent":
      // A model asked on every event: Keel's own model checks are the judge and the reviewer, on the model the owner chose for them.
      return `${h.type} hooks are read and not run: they ask a model on every event`;
    default:
      return `no handler of type ${h?.type ?? "(none)"}`;
  }
}

// Set by the MCP module: calls a tool of a connected server for an mcp_tool
// hook. The hook file's owner chose the tool: no approval is asked and no
// other hook runs for the call.
export const hookMcp: { call?: (server: string, tool: string, input: unknown, ms: number) => Promise<{ text: string; error?: boolean }> } = {};
type Group = { matcher?: string; hooks: Handler[] };

// `covers`: the files under .keel/ the pin covers besides hooks.json (what its commands run).
// `plugin`: the installed plugin a source is (scope "plugin"): its hooks as the owner agreed to them at install.
// `skill`: the hooks of a skill's frontmatter a session invoked (Skills below): its own session's only.
export type Source = { path: string; scope: "owner" | "project" | "plugin" | "skill"; plugin?: string; skill?: string; root: string; text: string; sha256: string; active: boolean; events: Record<string, number>; problems: string[]; covers: string[]; groups: Partial<Record<HookEvent, Group[]>> };

// A skill's frontmatter hooks (Claude Code: code.claude.com/docs/en/hooks, "Hooks in skills and
// agents"): registered when the session invokes the skill, kept for the rest of the session, and
// removed by a clear. They run through the same path as every other hook file here: the same
// events, matchers, `if`, time limits, failures in Errors, background runs, and the gate that asks
// before a session changes a script they run. Whose they are decides whether they run, as with
// hook files: the owner's own skills and his plugins' run; a repository's skill runs its hooks only
// while the owner trusts that skill himself, as it is now, which is checked again at every event
// (`trusted`, set by the daemon from the trust pins). A repository skill's hooks are kept with the
// skill's digest when they were read, and run only while that is the digest the owner trusts now;
// when it is not, they are read again from the skill's file. `once`: removed after its first run
// that ends well (exit 0), as documented; a failed, blocking or timed-out run leaves it in place.
export type SkillHookScope = "personal" | "project" | "plugin";
// (A command file's trust is its file; its folder is where it lives.)
const skillFolder = (dir: string) => (dir.endsWith(".md") ? dirname(dir) : dir);
export const skillHookTrust: {
  // The skill's digest as it is on disk now (src/safety/trust.ts), null when it has none.
  digest?: (dir: string) => string | null;
  // The digest the owner trusted a repository skill at himself, while it is still that on disk; else null.
  trusted?: (dir: string) => string | null;
  // The frontmatter hooks the skill's file holds now (src/tools/skills.ts, hooksOf).
  read?: (file: string) => { hooks?: unknown; problem?: string };
} = {};
const SKILL_ENV = new WeakMap<object, Record<string, string>>();
const SKILL_ONCE = new WeakMap<object, { session: string; skill: string }>();

const HEAD_HELD = "it is in the head of a pull request from a fork, which nobody the repository trusts wrote: it does not run until the owner trusts the head on the session's chip";

export const ownerHooksPath = () => process.env.KEEL_HOOKS ?? join(configDir(), "hooks.json");

// (Bytes are hashed as they are: two files whose bytes differ never share a digest, valid text or not.)
const sha = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

// The repository root of a folder (where .keel/ lives), else the folder. The walk stops at the home
// folder: it holds the owner's own dot folders, so it is never a project's root (a `.keel/hooks.json` there
// would be read as a project file for every session under the home), and a folder above it is not walked.
export function projectRoot(cwd: string): string {
  const home = homeOf();
  for (let d = cwd; ; d = dirname(d)) {
    if (d === home) return cwd;
    if (existsSync(join(d, ".git")) || existsSync(join(d, ".keel"))) return d;
    if (dirname(d) === d) return cwd;
  }
}

// A shell command with its quotes and backslashes taken out, as its words then read; a space or an operator that
// was quoted stands as \u0001, so a path that goes on past it is told from one that ends there.
const unquoted = (command: string) => command
  .replace(/\\\n/g, "")
  .replace(/\\([\s\S])|"([^"\\]*(?:\\[\s\S][^"\\]*)*)"|'([^']*)'/g, (_, c, d, q) => (c ?? d?.replace(/\\([\s\S])/g, "$1") ?? q).replace(/["'\\]/g, "").replace(/[\s;|&<>()]/g, "\u0001"));

// The files under <root>/.keel/ that hook commands name (a script, or a folder
// of them): each named file, the rest of the folder it sits in when that is a
// folder of .keel/ (what it sources), and every file under a named folder. A
// command that names .keel/ itself (in a pattern too), or a path not read to its
// end, covers the folder it was read to.
// A walk enters a folder once, by its device and inode, so links to a folder above them end; a link to one
// it was in already is covered as itself (where it points). Names are taken in order, so every checkout of
// the same tree lists the same files. `over`: there is more than a pin covers, so nothing the commands name runs.
const COVER_MAX = 500;
export const COVER_OVER = `the folders its commands run from hold more than ${COVER_MAX} files or folders: the pin cannot hold them all`;
export function coveredFiles(root: string, groups: Partial<Record<HookEvent, Group[]>>): { files: string[]; over: boolean } {
  const keel = join(root, ".keel");
  const out = new Set<string>();
  const roots = new Set<string>();
  let dirs = 0;
  const walk = (top: string) => {
    if (roots.has(top)) return;
    roots.add(top);
    const been = new Set<string>();
    const visit = (d: string) => {
      let names: string[] = [];
      try {
        const st = statSync(d, { bigint: true });
        const id = `${st.dev}:${st.ino}`;
        if (been.has(id)) { if (lstatSync(d).isSymbolicLink()) out.add(d); return; }
        been.add(id);
        if (++dirs > COVER_MAX) return;
        names = readdirSync(d).sort();
      } catch { return; }
      for (const n of names) {
        if (out.size > COVER_MAX || dirs > COVER_MAX) return;
        const p = join(d, n);
        try { if (statSync(p).isDirectory()) visit(p); else out.add(p); } catch {}
      }
    };
    visit(top);
  };
  // Scripts a hook runs from .keel/ or, for hooks brought from Claude Code, from .claude/.
  // (A program run without a shell names its script in its arguments.)
  for (const list of Object.values(groups)) for (const g of list ?? []) for (const h of g.hooks) if (h.type === "command") {
    const text = h.args ? [h.command, ...h.args].map((a) => a.replace(/[\s;|&<>()]/g, "\u0001")).join(" ") : unquoted(h.command);
    // The folder's own name written as a pattern (.k*, .ke{el,}). One of no letter (.*) is far more often a regex, and is not read.
    for (const w of text.split(/[\s;|&<>()`\/=\u0001]+/)) if (/^[.{].*[*?[{]/.test(w) && /[a-z]/i.test(w)) {
      const name = new Bun.Glob(w);
      for (const d of [".keel", ".claude"]) if (name.match(d)) walk(join(root, d));
    }
    const up = [...text.matchAll(/(?<![\w.@+-])\.\.(?![\w.@+-])/g)].at(-1)?.index ?? -1; // the last way up (..)
    for (const m of text.matchAll(/(~\/|\$\{?HOME\}?\/)?(\.keel|\.claude)(?:\/+([\w./@+-]*))?(?![\w.@+-])/g)) {
      const base = join(root, m[2]!), named = m[3] ?? "", next = text[m.index + m[0].length] ?? " ";
      const p = resolve(base, named.replace(/\/+$/, ""));
      // The owner's own folder of that name is not this repository's.
      const home = !!m[1];
      // The folder by itself (a cd into it), or a way back up after it: what runs is anywhere in the folder.
      if (!home && (p === base || up > m.index)) walk(base);
      if (!contains(base, p) || p === base) continue;
      // The path goes on in characters not read here (a space, a pattern, a variable): the folder it goes on in.
      if (!home && !/[\s;|&<>()`]/.test(next)) walk(named.endsWith("/") ? p : dirname(p));
      if (p === join(keel, "hooks.json")) continue;
      let st;
      try { st = statSync(p); } catch { out.add(p); continue; } // a missing script is covered as missing
      if (st.isDirectory()) walk(p);
      else {
        out.add(p);
        if (dirname(p) !== base) walk(dirname(p));
      }
    }
  }
  out.delete(join(keel, "hooks.json"));
  return { files: [...out].sort(), over: out.size > COVER_MAX || dirs > COVER_MAX };
}

// The digest a pin holds: hooks.json alone when its commands run no file of
// .keel/, else with each covered file's path and content.
// `bodies`: each covered file's bytes as last read with their hash. Every
// file is read at every call; one whose bytes are the same is not decoded and
// hashed again. What is kept is replaced by what this call read.
type Bodies = Map<string, { bytes: Buffer; sha: string }>;
const BODY_MAX = 256 * 1024;
export function pinDigest(text: string, root: string, files: string[], bodies?: Bodies): string {
  if (!files.length) { bodies?.clear(); return sha(text); }
  const h = new Bun.CryptoHasher("sha256").update(text);
  const read: Bodies = new Map();
  for (const f of files) {
    let body = "\u0000missing";
    try {
      const bytes = readFileSync(f);
      const was = bodies?.get(f);
      body = was && was.bytes.equals(bytes) ? was.sha : sha(bytes);
      if (bytes.length <= BODY_MAX) read.set(f, { bytes, sha: body });
    } catch {}
    // A link is pinned with where it points too, so retargeting it unpins.
    let link = "";
    try { if (lstatSync(f).isSymbolicLink()) link = `\u0000link\u0000${readlinkSync(f)}`; } catch {}
    h.update(`\u0000${relative(root, f)}${link}\u0000${body}`);
  }
  if (bodies) { bodies.clear(); for (const [f, v] of read) bodies.set(f, v); }
  return h.digest("hex");
}

// Covered files that are links landing outside .keel/ (or .claude/ for a file there): the pin does not hold
// what they run, so the file does not run.
export const linksOut = (root: string, files: string[]) => {
  const dirs = [".keel", ".claude"].map((d) => realOf(join(root, d)));
  return files.filter((f) => { try { return lstatSync(f).isSymbolicLink() && !dirs.some((d) => contains(d, realOf(f))); } catch { return false; } });
};

// What names a path's content on disk without reading it: its inode, kind,
// size and change times, and for a link also where it points and the same of
// what it lands on. A write, a replacement, a retargeted link or a file that
// came or went changes it; the change time cannot be set back. `newest`
// takes the latest of those times, in milliseconds. It does not see a change
// made through a shared memory mapping after the page was first written (the
// kernel stamps the file at the first write to a page, not at later ones), so
// nothing that guards what runs is decided by it: only the owner's own file
// is kept by its mark.
function diskMark(path: string, newest: { ms: number }): string {
  const of = (st: { ino: bigint; mode: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) => {
    const ms = Number((st.ctimeNs > st.mtimeNs ? st.ctimeNs : st.mtimeNs) / 1_000_000n);
    if (ms > newest.ms) newest.ms = ms;
    return `${st.ino}.${st.mode}.${st.size}.${st.mtimeNs}.${st.ctimeNs}`;
  };
  try {
    const l = lstatSync(path, { bigint: true });
    if (!l.isSymbolicLink()) return of(l);
    let to = "dangling";
    try { to = of(statSync(path, { bigint: true })); } catch {}
    return `${of(l)}>${readlinkSync(path)}>${to}`;
  } catch {
    return "missing";
  }
}

// A file changed this recently is read again at the next event whatever its
// mark says: a second write within the clock's step of the first would leave
// the same times.
const RACY_MS = 2_000;

// A repository's pins are kept for its git common dir (a worktree's are its
// main checkout's), else for the folder.
const pinKeys = new Map<string, string>();
export function pinKey(root: string): string {
  const hit = pinKeys.get(root);
  if (hit) return hit;
  // A folder that is not on this machine (a session whose folder is on another
  // one, or one removed since): the spawn itself throws there. It has no
  // repository here, so its key is the folder.
  // (Read from the files: git is not run for it, see src/core/git.ts.)
  const out = timed(() => "finding a hooks file's repository", () => locate(root)?.common ?? "");
  const key = out ? (out.endsWith("/.git") ? dirname(out) : out) : root;
  pinKeys.set(root, key);
  return key;
}

// What the file's list says of a hook that runs in the background.
const BACKGROUND = "runs in the background: the event does not wait for it and nothing it decides has effect; its additionalContext and systemMessage (or plain stdout, where the event reads it) reach the model with the session's next turn";
const ASYNC_NOTE = `${BACKGROUND}, past its timeout up to the event's longest time limit (an hour on most events), and it is stopped when its session is archived or deleted`;
const REWAKE_NOTE = `${BACKGROUND}, within its time limit, and exit code 2 wakes the session with its stderr (or stdout)`;

// The fields of a command hook Keel reads, for a hook brought from another
// harness's file: the rest (statusMessage, shell, once) changes nothing here.
export function portable(h: any): Record<string, unknown> {
  const out: Record<string, unknown> = { type: "command", command: h.command };
  for (const k of ["args", "if", "onFailure", "async", "asyncRewake"]) if (h[k] !== undefined) out[k] = h[k];
  if (typeof h.timeout === "number") out.timeout = h.timeout;
  return out;
}

// `problems`: what is wrong with the file. `notes`: what loads and never runs
// here (an event Keel has no moment for, a prompt or agent handler), and what
// runs otherwise than a hook the event waits for (a background hook): said in
// the file's list, and no fault of the file.
export function parseHooks(text: string): { groups: Partial<Record<HookEvent, Group[]>>; problems: string[]; notes: string[] } {
  const problems: string[] = [], notes: string[] = [];
  const groups: Partial<Record<HookEvent, Group[]>> = {};
  let raw: any;
  try { raw = JSON.parse(text); } catch (e) { return { groups, notes, problems: [`not JSON: ${(e as Error).message}`] }; }
  for (const [event, list] of Object.entries<any>(raw?.hooks ?? {})) {
    if (NOT_FIRED[event]) { notes.push(`${event}: never runs here (${NOT_FIRED[event]})`); continue; }
    if (!(EVENTS as readonly string[]).includes(event)) { problems.push(`${event}: not an event of Claude Code, Codex or Keel`); continue; }
    if (!Array.isArray(list)) { problems.push(`${event}: must be a list`); continue; }
    const out: Group[] = [];
    for (const g of list) {
      // ("*" matches all, as matches() reads it, and is no regular expression.)
      if (g?.matcher !== undefined && g.matcher !== "*") {
        try { new RegExp(g.matcher); } catch { problems.push(`${event}: matcher ${g.matcher} is not a regular expression`); continue; }
      }
      const hooks = (Array.isArray(g?.hooks) ? g.hooks : []).filter((h: any) => {
        const why = handlerProblem(h);
        if (why) (h?.type === "prompt" || h?.type === "agent" ? notes : problems).push(`${event}: ${why}`);
        else if (h.type !== "command" && (h.async !== undefined || h.asyncRewake !== undefined)) notes.push(`${event}: async is read on command hooks only: this ${h.type} hook runs as one the event waits for`);
        else if (h.type === "command" && (h.async || h.asyncRewake)) notes.push(`${event}: ${String(h.command).slice(0, 80)} ${h.asyncRewake ? REWAKE_NOTE : ASYNC_NOTE}`);
        return !why;
      });
      if (hooks.length) out.push({ matcher: g.matcher, hooks });
    }
    if (out.length) groups[event as HookEvent] = out;
  }
  return { groups, problems, notes };
}

// The files a hook file's commands name as what they run, as paths: a word of
// a command (or of its args) that is a path, with the project folder's
// placeholders, ~ and $HOME filled in, a relative one from the repository's
// root. A script in a folder of .keel/ or .claude/ stands for its whole folder
// (what it sources). Nothing is read: a script that is not there yet is named too.
// `skillDir`: a skill's hooks, whose ${CLAUDE_SKILL_DIR} (and $KEEL_SKILL_DIR) is that folder.
export function scriptsOf(root: string, groups: Partial<Record<HookEvent, Group[]>>, skillDir?: string): string[] {
  const out = new Set<string>();
  const home = homeDir();
  for (const list of Object.values(groups)) for (const g of list ?? []) for (const h of g.hooks) {
    if (h.type !== "command") continue;
    // Where a cd before the word left the command (`cd .keel && ./x.sh`): the word is read from there too.
    let at = root, cd = false;
    for (const raw of [h.command, ...(h.args ?? [])].join(" ").split(/[\s;|&<>()=]+/).slice(0, 200)) {
      let w = raw.replace(/["']/g, "").replace(/\$\{?(?:KEEL|CLAUDE)_PROJECT_DIR\}?/g, root).replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, home);
      if (skillDir) w = w.replace(/\$\{?(?:KEEL|CLAUDE)_SKILL_DIR\}?/g, skillDir);
      const from = [...new Set([root, at])];
      if (cd && !/[$`*?]/.test(w)) at = resolve(at, w);
      cd = w === "cd" || w === "pushd" || (cd && w.startsWith("-"));
      if (!w.includes("/") && !/\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php)$/.test(w)) continue;
      if (/[$`*?]/.test(w) || w.startsWith("/dev/") || w.startsWith("-")) continue;
      for (const p of from.map((d) => resolve(d, w))) {
        // (Not a folder the repository or the home sits in: `//` in a jq filter is no script.)
        if (contains(p, root) || contains(p, home) || !/[A-Za-z0-9]/.test(basename(p))) continue;
        const held = [".keel", ".claude"].map((d) => join(root, d)).find((d) => contains(d, p) && dirname(p) !== d);
        out.add(held ? dirname(p) : p);
      }
    }
  }
  return [...out];
}

// The most of a hooks file a Source carries. The page shows all of it, and a
// file longer than this is not pinned: the owner pins what they were shown.
export const SHOWN_MAX = 400_000;

// Where a file's hooks send what they are given, for the owner to read before
// a pin: each http hook's URL (it gets prompts, tool inputs and tool results),
// and each MCP tool a hook calls.
export function reaches(groups: Partial<Record<HookEvent, Group[]>>): { urls: string[]; tools: string[] } {
  const urls = new Set<string>(), tools = new Set<string>();
  for (const list of Object.values(groups)) for (const g of list ?? []) for (const h of g.hooks) {
    if (h.type === "http") urls.add(h.url);
    else if (h.type === "mcp_tool") tools.add(`${h.server}__${h.tool}`);
  }
  return { urls: [...urls], tools: [...tools] };
}

// A tool's own name and the names other harnesses give it, for hook matchers
// and agents' disallowed tools. `via` is the tool that dispatched it (mcp_call
// runs a catalog tool by its full name; Claude Code calls that mcp__<name>).
// A tool that runs a command (a monitor of one, a program, a command on
// another machine) also answers to Bash.
export function namesOf(tool: string, input: any, via?: string): string[] {
  const out = [tool];
  const t = tacitToolCall(tool, input);
  if (t) out.push(t.tool_name);
  if (via && via !== tool) out.push(via);
  if (mcpFields(via)) {
    out.push(via === "use_tool" ? "mcp_call" : "use_tool");
    if (!tool.startsWith("mcp__")) out.push(`mcp__${tool}`);
  }
  if (/^(run_code|keel__run_on)$/.test(tool) || (/^monitor$/i.test(tool) && input?.command)) out.push("Bash");
  if (/^(edit|replace|multi_edit|multiedit|apply_patch)$/i.test(tool)) out.push("Edit");
  if (/^(write|write_file)$/i.test(tool)) out.push("Write");
  return [...new Set(out)];
}

// `allow`: a PreToolUse hook allowed the call, with its reason (a block or an
// ask from another hook wins). `input`: the input a PreToolUse hook gave the
// call in place of the model's (the first hook's, in file order).
// `allow`: a PreToolUse hook allowed the call, with its reason (a block or an
// ask from another hook wins); on PermissionRequest, a hook allowed the request.
// `input`: the input a PreToolUse hook gave the call in place of the model's
// (the first hook's, in file order). `continueWith`: a Stop hook sends the
// session back to work with these words. `ran`: how many hooks ran.
// `failed`: each hook of the event that failed, in the words its Errors row has ("Hook timed out (PreToolUse, 5 s): hook.sh pre").
// `title`: the name a SessionStart or UserPromptSubmit hook gave the session (hookSpecificOutput.sessionTitle).
// `elicit`: what an Elicitation or ElicitationResult hook answered (hookSpecificOutput.action, with content).
export type HookResult = { elicit?: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }; title?: string; block?: string; ask?: string; allow?: string; input?: Record<string, unknown>; context: string[]; continueWith?: string; ran: number; failed?: string[] };

// A matcher against the values an event is matched on (a tool's names, a
// start's source, a compaction's trigger). As Claude Code reads it: nothing,
// "" and "*" match all; letters, digits, _ - space , | are exact alternatives;
// anything else is a regular expression, tested unanchored.
export function matches(matcher: string | undefined, values: string[] | undefined): boolean {
  if (!matcher || matcher === "*" || !values) return true;
  if (/^[\w\- ,|]*$/.test(matcher)) {
    const alts = matcher.split(/[|,]/).map((x) => x.trim());
    return values.some((v) => alts.includes(v));
  }
  let re: RegExp;
  try { re = new RegExp(matcher); } catch { return false; }
  return values.some((v) => re.test(v));
}

// A hook's `if`: one permission rule, `Tool` or `Tool(pattern)`, where * in the
// pattern stands for any text. A shell tool's pattern is tried on each command
// of the line (leading VAR=value words aside), another tool's on the file it
// names. What cannot be read runs the hook: the hook decides. The rule is a
// block or an ask (a hook that stops a call, a skill's disallowed-tools), so a
// path in it also holds for the path's other spellings (src/safety/spellings.ts):
// `~/x`, `$HOME/x`, `./x`, `a/../x`, a doubled slash, a link to the folder.
export function ifHolds(rule: string, names: string[] | undefined, input: any, cwd: string, home = homeDir()): boolean {
  const m = /^([\w.-]+)(?:\((.*)\))?$/s.exec(rule.trim());
  if (!m || !names) return true;
  if (!names.includes(m[1]!)) return false;
  if (m[2] === undefined || m[2] === "*" || m[2] === "") return true;
  // (`npm run:*`, the older way to write a prefix, is `npm run *`.)
  const rulePattern = m[2].replace(/:\*$/, " *");
  const glob = { test: (x: string) => globMatch(rulePattern, x) };
  const command = shellText(input);
  if (command !== null) {
    const parts = splitCommand(command);
    if (!parts) return true;
    if (parts.some((p) => glob.test(p.text.replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "")) || glob.test(p.words.join(" ")))) return true;
    const same = { test: (x: string) => globMatch(spellPattern(rulePattern, cwd, home), x) };
    return parts.some((p) => p.words.length > 0 && same.test(spell(p.words, cwd, home)));
  }
  const path = input?.file_path ?? input?.path ?? input?.notebook_path;
  if (typeof path !== "string") return true;
  const full = resolve(cwd, path);
  if ([path, full, relative(cwd, full), basename(full)].some((x) => glob.test(x))) return true;
  return globMatch(spellPattern(rulePattern, cwd, home), realOf(full));
}

// `limit_s`: set when the hook ran into its time limit (that many seconds).
export type HookFailure = { hook: string; event: HookEvent; session: string; why: string; limit_s?: number };
// A failed hook in one line: what it ran into, on which event, and the hook. Its Errors row, and the line under its call.
export const hookFailureText = (f: HookFailure) =>
  f.limit_s !== undefined ? `Hook timed out (${f.event}, ${f.limit_s} s): ${f.hook}` : `Hook failed on ${f.event} (${f.why}): ${f.hook}`;

// One run of a hook, as it ended: what the trace records of it (src/server/routes/hooks.ts) and Settings > Hooks adds up.
// `outcome`: ok, blocked (it exited 2: its decision, not a failure), failed, or timed out.
export type HookRun = { hook: string; event: HookEvent; session: string; file: string; start: number; end: number; outcome: "ok" | "blocked" | "failed" | "timed out" };
export const outcomeOf = (o: { code: number | null }): HookRun["outcome"] => (o.code === 0 ? "ok" : o.code === 2 ? "blocked" : o.code === null ? "timed out" : "failed");

export class Hooks {
  // `failed`: told of each hook that failed (exit 1, a command that is not there, a timeout, an http port nobody listens on).
  constructor(private store: Store, private failed?: (f: HookFailure) => void) {
    store.migrate("CREATE TABLE IF NOT EXISTS hook_pins (root TEXT NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (root));");
    // What background hooks said that the session's next turn reads: stored when the hook ends, deleted in the
    // write that stores the note carrying it. One row per hook: a later run of it replaces words not delivered yet.
    // The hooks of the skills each session invoked, as their frontmatter held them then.
    store.migrate(`CREATE TABLE IF NOT EXISTS skill_hooks (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      skill TEXT NOT NULL, scope TEXT NOT NULL, dir TEXT NOT NULL, file TEXT NOT NULL, text TEXT NOT NULL, digest TEXT, ts INTEGER NOT NULL, PRIMARY KEY (session_id, skill));`);
    if (!store.columnExists("skill_hooks", "digest")) store.migrate("ALTER TABLE skill_hooks ADD COLUMN digest TEXT");
    store.migrate(`CREATE TABLE IF NOT EXISTS hook_owed (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      event TEXT NOT NULL, hook TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hook_owed_session ON hook_owed(session_id);`);
  }

  // An asyncRewake hook exited with code 2: wake the session with these words (set by the daemon's hook routes).
  rewake?: (s: Session, text: string, event: HookEvent) => void;

  // What a background hook said, for the session's next turn.
  private owe(sessionId: string, event: HookEvent, hook: string, text: string) {
    this.store.db.transaction(() => {
      this.store.db.query("DELETE FROM hook_owed WHERE session_id = ? AND event = ? AND hook = ?").run(sessionId, event, hook);
      // (A session deleted while its hook ran owes nothing.)
      this.store.db.query("INSERT INTO hook_owed (session_id, event, hook, text, ts) SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?1)").run(sessionId, event, hook, text, Date.now());
    })();
  }

  // What the session's next turn is owed, oldest first. `settle` takes it back: call it in the write that stores it.
  owed(sessionId: string): { id: number; event: HookEvent; text: string }[] {
    return this.store.db.query<{ id: number; event: HookEvent; text: string }, [string]>("SELECT id, event, text FROM hook_owed WHERE session_id = ? ORDER BY id").all(sessionId);
  }
  settle(ids: number[]) {
    for (const id of ids) this.store.db.query("DELETE FROM hook_owed WHERE id = ?").run(id);
  }

  // What a file's hooks answered that Keel read and did not act on (a "defer"), by the file's path: its list says so.
  private answered = new Map<string, Set<string>>();
  said(path: string): string[] {
    return [...(this.answered.get(path) ?? [])];
  }
  private tell(path: string, line: string) {
    const set = this.answered.get(path) ?? this.answered.set(path, new Set()).get(path)!;
    set.add(line);
  }

  private pinned(root: string) {
    return this.store.db.query<{ sha256: string }, [string]>("SELECT sha256 FROM hook_pins WHERE root = ?").get(pinKey(root))?.sha256;
  }

  // The owner's file as last read, with the mark (diskMark) that named that
  // content on disk. Every hook event asks for the sources, and a file that
  // did not change is not read, parsed and hashed again: one stat says so.
  // The mark is taken before the read, so a write in between shows at the
  // next event. Only the owner's own file is kept this way: it always runs,
  // so no trust check rests on the read.
  private owner?: { path: string; mark: string; source: Omit<Source, "root"> };

  private ownerSource(root: string): Source | undefined {
    const path = ownerHooksPath();
    // A hooks file a variable puts inside a folder a session works in is not the owner's to Keel: a command there
    // could have written it (src/core/named-config.ts).
    if (configRefused("KEEL_HOOKS", path, sessionFoldersOf(this.store))) { this.owner = undefined; return undefined; }
    const newest = { ms: 0 };
    const t0 = Date.now();
    const mark = diskMark(path, newest);
    if (mark === "missing") {
      this.owner = undefined;
      if (!existsSync(path)) return undefined;
    } else if (this.owner?.path === path && this.owner.mark === mark) return { ...this.owner.source, root };
    this.owner = undefined;
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch (e) { return { path, scope: "owner", root, text: "", sha256: "", active: false, events: {}, problems: [(e as Error).message], covers: [], groups: {} }; }
    const { groups, problems } = parseHooks(text);
    const events = Object.fromEntries(Object.entries(groups).map(([e, g]) => [e, g!.reduce((n, x) => n + x.hooks.length, 0)]));
    const source = { path, scope: "owner" as const, text: text.slice(0, SHOWN_MAX + 1), sha256: sha(text), active: true, events, problems, covers: [], groups };
    // Kept only when its last change is old enough to tell from a later one (the time taken before the read).
    if (mark !== "missing" && t0 - newest.ms > this.racyMs) this.owner = { path, mark, source };
    return { ...source, root };
  }

  racyMs = RACY_MS;

  // A repository's file. Its pin is a trust check, so the decision is taken
  // from nothing an earlier event read: at every event the file, the list of
  // what it covers and every covered file are read, and the digest held
  // against the pin is of what is on disk then. Two things are spared, and
  // the decision rests on neither. A file with no pin runs nothing whatever
  // it holds, so an event (`run`) reads none of it; the listing and the pin
  // still read it all. And what was last read is kept to compare with: a
  // hooks.json with the same text is not parsed again, and a covered file
  // with the same bytes is not hashed again.
  private projects = new Map<string, { text: string; groups: Source["groups"]; problems: string[]; bodies: Bodies }>();

  private projectSource(root: string, run: boolean): Source | undefined {
    if (root === homeOf()) return undefined;
    const pin = this.pinned(root);
    if (run && !pin) return undefined;
    const path = join(root, ".keel", "hooks.json");
    if (!existsSync(path)) { this.projects.delete(root); return undefined; }
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch (e) { return { path, scope: "project", root, text: "", sha256: "", active: false, events: {}, problems: [(e as Error).message], covers: [], groups: {} }; }
    let kept = this.projects.get(root);
    if (kept?.text !== text) this.projects.set(root, (kept = { text, ...parseHooks(text), bodies: new Map() }));
    const { groups } = kept;
    const problems = [...kept.problems];
    // Every covered file is listed, read and hashed here at each event, in
    // one piece: named, should it hold the loop (src/admin/stall.ts).
    const bodies = kept.bodies;
    const { files, over, digest, links } = timed(() => "reading a repository's hooks file and the files it covers", () => {
      const { files, over } = coveredFiles(root, groups);
      return { files, over, digest: pinDigest(text, root, files, bodies), links: linksOut(root, files) };
    });
    let active = true;
    if (!pin) { active = false; problems.unshift("not pinned: the owner reads the file and pins it before it runs"); }
    else if (pin !== digest) { active = false; problems.unshift(`changed since it was pinned${files.length ? " (the file or a script it runs)" : ""}: pin it again to run it`); }
    // The head of a pull request nobody vouched for wrote this file: it does not run, pinned or not, until the owner trusts the head.
    if (headHold.of?.(root)) { active = false; problems.unshift(HEAD_HELD); }
    if (links.length) { active = false; problems.unshift(`${links.map((f) => relative(root, f)).join(", ")} ${links.length > 1 ? "are links" : "is a link"} out of .keel/: the pin cannot hold what ${links.length > 1 ? "they run" : "it runs"}`); }
    if (over) { active = false; problems.unshift(COVER_OVER); }
    const events = Object.fromEntries(Object.entries(groups).map(([e, g]) => [e, g!.reduce((n, x) => n + x.hooks.length, 0)]));
    return { path, scope: "project", root, text: text.slice(0, SHOWN_MAX + 1), sha256: digest, active, events, problems, covers: files.map((f) => relative(root, f)), groups };
  }

  // What the folder's hook files name, from their text alone: the owner's file
  // (kept by its mark) and a repository's file that has a pin. No covered file
  // is read and no pin is checked, so nothing that runs is decided here: it
  // answers only "does any file name this event" and "which files do the hooks
  // run", both of which the full read (`sources`) then settles.
  private named = new Map<string, { text: string; files: string[] }>();
  private texts(cwd: string): { scope: Source["scope"]; root: string; text: string; groups: Source["groups"] }[] {
    const root = projectRoot(cwd);
    const out: ReturnType<Hooks["texts"]> = [];
    const owner = this.ownerSource(root);
    if (owner) out.push({ scope: "owner", root, text: owner.sha256, groups: owner.groups });
    for (const p of this.pluginSources(root)) out.push({ scope: "plugin", root, text: p.sha256, groups: p.groups });
    if (root === homeOf() || !this.pinned(root) || headHold.of?.(root)) return out;
    let text: string;
    try { text = readFileSync(join(root, ".keel", "hooks.json"), "utf8"); } catch { return out; }
    const kept = this.projects.get(root);
    out.push({ scope: "project", root, text, groups: kept?.text === text ? kept.groups : parseHooks(text).groups });
    return out;
  }

  // Whether any hook file of the folder names one of these events (a file that names none costs no further read).
  names(cwd: string, ...events: HookEvent[]): boolean {
    return this.texts(cwd).some((t) => events.some((e) => t.groups[e]?.length));
  }

  // The files and folders the folder's hooks run things from: each script a
  // command names (scriptsOf). The pin holds those under .keel/ and .claude/;
  // one elsewhere runs as it is on disk when its hook fires, and the owner's
  // own hooks have no pin at all. The gate asks the owner before a session
  // changes any of them.
  runsFrom(cwd: string, sessionId?: string): string[] {
    const out: string[] = [];
    const root = projectRoot(cwd);
    // A skill's scripts are named from its own folder; the owner's own skill and a plugin's have no
    // pin, so their folder is the owner's to change as a whole (a repository's skill folder is
    // covered by its trust digest: a change there holds its hooks until the owner trusts it again).
    const skills = sessionId ? this.skillRowsNow(sessionId).map((r) => ({ scope: "skill" as const, root, text: r.text, groups: r.groups, name: r.skill, dir: skillFolder(r.dir), whole: r.scope !== "project" })) : [];
    for (const t of [...this.texts(cwd).map((x) => ({ ...x, name: "", dir: undefined, whole: false })), ...skills]) {
      const key = `${t.scope}\u0000${t.root}\u0000${t.name}`;
      let kept = this.named.get(key);
      if (kept?.text !== t.text) this.named.set(key, (kept = { text: t.text, files: scriptsOf(t.root, t.groups, t.dir) }));
      out.push(...kept.files);
      if (t.whole && t.dir && kept.files.length) out.push(t.dir);
    }
    if (this.named.size > 2_000) this.named.delete(this.named.keys().next().value!);
    return out;
  }

  // `run`: for an event, which needs only what can run (a file with no pin is left out unread).
  // `sessionId`: with the hooks of the skills that session invoked.
  sources(cwd: string, run = false, sessionId?: string): Source[] {
    const root = projectRoot(cwd);
    return [this.ownerSource(root), this.projectSource(root, run), ...this.pluginSources(root), ...(sessionId ? this.skillSources(sessionId, root) : [])].filter((s) => s !== undefined);
  }

  // Whether any hook file of the folder, or a skill the session invoked, names one of these events.
  namesFor(s: Session, ...events: HookEvent[]): boolean {
    return this.names(s.workspace, ...events) || this.skillRowsNow(s.id).some((r) => events.some((e) => r.groups[e]?.length));
  }

  // --- the hooks of skills a session invoked ---------------------------------
  private skills = new Map<string, { skill: string; scope: SkillHookScope; dir: string; file: string; text: string; digest: string | null; groups: Source["groups"] }[]>();
  private skillRows(sessionId: string) {
    let rows = this.skills.get(sessionId);
    if (rows) return rows;
    rows = this.store.db.query<{ skill: string; scope: SkillHookScope; dir: string; file: string; text: string; digest: string | null }, [string]>("SELECT skill, scope, dir, file, text, digest FROM skill_hooks WHERE session_id = ? ORDER BY ts").all(sessionId)
      .map((r) => ({ ...r, groups: this.skillGroups(sessionId, r) }));
    this.skills.set(sessionId, rows);
    if (this.skills.size > 2_000) this.skills.delete(this.skills.keys().next().value!);
    return rows;
  }
  private skillGroups(sessionId: string, r: { skill: string; scope: SkillHookScope; dir: string; text: string }): Source["groups"] {
    const { groups } = parseHooks(r.text);
    const dir = skillFolder(r.dir);
    const env: Record<string, string> = { CLAUDE_SKILL_DIR: dir, KEEL_SKILL_DIR: dir };
    for (const list of Object.values(groups)) for (const g of list ?? []) for (const h of g.hooks) {
      SKILL_ENV.set(h, env);
      if ((h as { once?: unknown }).once === true) SKILL_ONCE.set(h, { session: sessionId, skill: r.skill });
    }
    return groups;
  }

  // A session invoked a skill whose frontmatter has hooks: they are registered for the rest of the
  // session (a second invocation registers the skill's hooks as they are now, in place of the
  // first's). What is wrong with them, what never runs here, and why a repository's skill runs none
  // yet, are said back, for the skill's result.
  addSkill(sessionId: string, skill: { name: string; scope: SkillHookScope; dir: string; file: string }, hooks: unknown): { events: string[]; problems: string[]; notes: string[]; held?: string } {
    // A repository's skill: its hooks are read again here between two digests of the skill, so the
    // digest kept with them is the one of the content they came from (null when it changed meanwhile:
    // they are read again at the next event).
    let digest: string | null = null;
    if (skill.scope === "project") {
      const d0 = skillHookTrust.digest?.(skill.dir) ?? null;
      const again = skillHookTrust.read?.(skill.file);
      if (again?.problem) return { events: [], problems: [again.problem], notes: [] };
      if (again) hooks = again.hooks ?? {};
      digest = d0 && d0 === (skillHookTrust.digest?.(skill.dir) ?? null) ? d0 : null;
    }
    const text = JSON.stringify({ hooks });
    if (text.length > SHOWN_MAX) return { events: [], problems: [`its hooks are longer than ${SHOWN_MAX} characters`], notes: [] };
    const { groups, problems, notes } = parseHooks(text);
    const events = Object.keys(groups);
    if (!events.length) return { events, problems, notes };
    const held = skill.scope === "project" && !(digest && skillHookTrust.trusted?.(skill.dir) === digest)
      ? "it is this repository's own skill, and its hooks run only while the owner trusts it himself, as it is now (the session's Trust panel)" : undefined;
    this.store.db.query("INSERT INTO skill_hooks (session_id, skill, scope, dir, file, text, digest, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, skill) DO UPDATE SET scope = excluded.scope, dir = excluded.dir, file = excluded.file, text = excluded.text, digest = excluded.digest, ts = excluded.ts")
      .run(sessionId, skill.name, skill.scope, skill.dir, skill.file, text, digest, Date.now());
    this.skills.delete(sessionId);
    return { events, problems, notes, ...(held ? { held } : {}) };
  }

  // The session's skill rows, a repository skill's brought up to what the owner trusts now: hooks
  // kept from another content than the one he trusts are read again from the skill's file, and
  // taken only when the skill is still that content after the read. They never run otherwise.
  private skillRowsNow(sessionId: string) {
    const rows = this.skillRows(sessionId);
    for (const r of rows) {
      if (r.scope !== "project") continue;
      const t = skillHookTrust.trusted?.(r.dir) ?? null;
      if (!t || t === r.digest) continue;
      const again = skillHookTrust.read?.(r.file);
      if (!again || skillHookTrust.digest?.(r.dir) !== t) continue;
      const text = JSON.stringify({ hooks: again.problem ? {} : again.hooks ?? {} });
      if (text.length > SHOWN_MAX) continue;
      r.text = text;
      r.digest = t;
      r.groups = this.skillGroups(sessionId, r);
      this.store.db.query("UPDATE skill_hooks SET text = ?, digest = ? WHERE session_id = ? AND skill = ?").run(text, t, sessionId, r.skill);
    }
    return rows;
  }

  // A clear: the session's skill hooks are gone with what the skills said (as /clear does in Claude Code).
  dropSkills(sessionId: string) {
    this.store.db.query("DELETE FROM skill_hooks WHERE session_id = ?").run(sessionId);
    this.skills.delete(sessionId);
  }

  // The hooks of the skills the session invoked, each a source of its own. A repository's skill's
  // are active only while the owner trusts that skill as it is on disk now.
  private skillSources(sessionId: string, root: string): Source[] {
    return this.skillRowsNow(sessionId).map((r) => {
      const active = r.scope !== "project" || (!!r.digest && skillHookTrust.trusted?.(r.dir) === r.digest);
      const events = Object.fromEntries(Object.entries(r.groups).map(([e, g]) => [e, g!.reduce((n, x) => n + x.hooks.length, 0)]));
      return { path: r.file, scope: "skill" as const, skill: r.skill, root, text: r.text, sha256: sha(r.text), active, events, problems: active ? [] : ["the skill changed since the owner trusted it, or he no longer does"], covers: [], groups: r.groups };
    });
  }

  // A `once` hook of a skill ran well: it is taken out of the skill's hooks.
  private ranOnce(h: Handler) {
    const at = SKILL_ONCE.get(h);
    if (!at) return;
    SKILL_ONCE.delete(h);
    const row = this.skillRows(at.session).find((r) => r.skill === at.skill);
    if (!row) return;
    for (const [e, list] of Object.entries(row.groups)) {
      const kept = (list ?? []).map((g) => ({ ...g, hooks: g.hooks.filter((x) => x !== h) })).filter((g) => g.hooks.length);
      if (kept.length) row.groups[e as HookEvent] = kept; else delete row.groups[e as HookEvent];
    }
    const text = JSON.stringify({ hooks: Object.fromEntries(Object.entries(row.groups).map(([e, list]) => [e, (list ?? []).map((g) => ({ ...(g.matcher !== undefined ? { matcher: g.matcher } : {}), hooks: g.hooks }))])) });
    row.text = text;
    this.store.db.query("UPDATE skill_hooks SET text = ? WHERE session_id = ? AND skill = ?").run(text, at.session, at.skill);
  }

  // The hooks of each enabled plugin Keel installed: its record holds them as
  // they were when the owner agreed to what they run, with the plugin's folder
  // filled in. A record is read again only when plugins.json changed.
  private plugins = new WeakMap<Unit, Omit<Source, "root">>();
  private pluginSources(root: string): Source[] {
    const out: Source[] = [];
    for (const u of enabledUnits()) {
      if (!u.hooks || !Object.keys(u.hooks).length) continue;
      // A plugin that waits for a required setting runs none of its hooks.
      if (waiting(u)) continue;
      let src = this.plugins.get(u);
      if (!src) {
        const text = JSON.stringify({ hooks: u.hooks }, null, 2);
        const { groups, problems } = parseHooks(text);
        const env = { CLAUDE_PLUGIN_ROOT: u.dir, CLAUDE_PLUGIN_DATA: u.data, KEEL_PLUGIN_ROOT: u.dir, KEEL_PLUGIN_DATA: u.data };
        for (const g of Object.values(groups)) for (const x of g ?? []) for (const h of x.hooks) PLUGIN_ENV.set(h, { env, plugin: u.id });
        const events = Object.fromEntries(Object.entries(groups).map(([e, g]) => [e, g!.reduce((n, x) => n + x.hooks.length, 0)]));
        src = { path: u.dir, scope: "plugin", plugin: u.id, text, sha256: sha(text), active: true, events, problems, covers: [], groups };
        this.plugins.set(u, src);
      }
      out.push({ ...src, root });
    }
    return out;
  }

  pin(cwd: string, digest: string): string | null {
    const project = this.sources(cwd).find((s) => s.scope === "project");
    if (!project) return "this folder has no .keel/hooks.json";
    if (headHold.of?.(project.root)) return `${HEAD_HELD}: trust the head first`;
    if (project.sha256 !== digest) return "the file is no longer the one that was shown: read it again";
    if (project.problems.includes(COVER_OVER)) return COVER_OVER;
    if (project.text.length > SHOWN_MAX) return `the file is longer than Keel shows whole (${SHOWN_MAX} characters), so it cannot be pinned: you would pin hooks you were not shown`;
    this.store.db.query("INSERT INTO hook_pins (root, sha256, created) VALUES (?, ?, ?) ON CONFLICT(root) DO UPDATE SET sha256 = excluded.sha256, created = excluded.created").run(pinKey(projectRoot(cwd)), digest, Date.now());
    return null;
  }

  // The events a folder's active hook files have hooks for.
  events(cwd: string, srcs = this.sources(cwd, true)): Set<HookEvent> {
    const out = new Set<HookEvent>();
    for (const src of srcs) if (src.active) for (const e of Object.keys(src.groups) as HookEvent[]) out.add(e);
    return out;
  }

  // Every active handler of an event that matches, run at the same time.
  // `payload` is made only when a handler runs. `match`: the values the
  // event's matcher is tested on (none: the event takes no matcher).
  // `opts.ownerOnly`: data only the owner's own hooks file gets (what the owner typed into a server's form): a hook
  // of a repository, a plugin or a skill, an http hook there included, never sees it. `opts.signal`: ends the hooks
  // that run with the turn that asked.
  async run(event: HookEvent, s: Session, payload: Record<string, unknown> | (() => Record<string, unknown>), match?: string[], srcs?: Source[], opts?: { ownerOnly?: Record<string, unknown>; signal?: AbortSignal }): Promise<HookResult> {
    const res: HookResult = { context: [], ran: 0 };
    // A session another harness runs is only shown here: none of it goes to a hook (src/core/outside.ts).
    if (isOutside(s)) return res;
    // An event no file names reads no covered script: the events of every model request would otherwise read them all each time.
    if (!srcs && !this.namesFor(s, event)) return res;
    srcs ??= this.sources(s.workspace, true, s.id);
    // Each matching handler with the file it is in.
    const found: { h: Handler; path: string; scope: Source["scope"] }[] = [];
    for (const src of srcs) if (src.active) for (const g of src.groups[event] ?? []) if (matches(g.matcher, match)) for (const h of g.hooks) found.push({ h, path: src.path, scope: src.scope });
    if (!found.length) return res;
    const data = { session_id: s.id, transcript_path: null, cwd: s.workspace, hook_event_name: event, model: s.model, ...(typeof payload === "function" ? payload() : payload) } as Record<string, any>;
    const kept = found.filter(({ h }) => h.if === undefined || (TOOL_EVENTS.has(event) && ifHolds(h.if, match, data.tool_input, s.workspace)));
    if (!kept.length) return res;
    res.ran = kept.length;
    const can = CAN[event];
    const input = JSON.stringify(data);
    // What each handler is sent: the owner's own file also gets what is the owner's alone.
    const ownerData = opts?.ownerOnly ? { ...data, ...opts.ownerOnly } : data;
    const ownerInput = opts?.ownerOnly ? JSON.stringify(ownerData) : input;
    const scopeOf = new Map(found.map((x) => [x.h, x.scope] as const));
    const inputOf = (h: Handler) => (scopeOf.get(h) === "owner" ? ownerInput : input);
    const [normal, most] = TIMEOUTS[event] ?? [600, 3600];
    const limit = (h: Handler) => Math.min(h.timeout ?? normal, most);
    // A background hook is started and not waited for (onFailure has no effect on it, as documented).
    const bg = (h: Handler) => h.type === "command" && !!(h.async || h.asyncRewake);
    // `async` does not hold to its `timeout` (as in Claude Code), but to the event's longest limit, so one that never
    // ends is stopped; `asyncRewake` holds to its own.
    for (const { h, path } of kept) if (h.type === "command" && bg(h)) void this.background(h, event, s, inputOf(h), h.asyncRewake ? limit(h) : most, path);
    const fg = kept.filter(({ h }) => !bg(h));
    const handlers = fg.map((x) => x.h);
    const outs = await Promise.all(handlers.map(async (h, i) => {
      const ms = limit(h) * 1000;
      const start = Date.now();
      const o = await (h.type === "http" ? runHttp(h, inputOf(h), ms, opts?.signal) : h.type === "mcp_tool" ? runMcp(h, scopeOf.get(h) === "owner" ? ownerData : data, ms) : runHook(h, inputOf(h), s.workspace, ms, undefined, opts?.signal));
      // (A run the turn's end cut is no run of the hook's.)
      if (!opts?.signal?.aborted) this.span(h, event, s, fg[i]!.path, start, o);
      return o;
    }));
    // The turn that asked has ended: what its hooks answered is of no use to it, and none of it is acted on.
    if (opts?.signal?.aborted) return { context: [], ran: res.ran };
    let stop: string | undefined;
    // What each PreToolUse hook answered about the call's input and its allow, in file order.
    const said: { input?: Record<string, unknown>; allow?: string }[] = [];
    for (const [i, o] of outs.entries()) {
      const h = handlers[i]!;
      const refuse = (why: string) => { if (can.block) res.block ??= why; };
      // A hook that failed is said once in Errors, with what it is: a mistyped policy hook otherwise never runs and nobody is told.
      const fails = (why: string, limit_s?: number) => {
        const f = this.failure(h, event, s, o, why, limit_s);
        (res.failed ??= []).push(hookFailureText(f));
        if (h.onFailure === "block") refuse(`a hook failed (${why})`);
      };
      if (o.code === null) { fails("it did not finish in time", limit(h)); continue; }
      if (o.code === 2) {
        // (Not honoured on PermissionRequest, as documented: a hook denies there with its decision.)
        if (can.goOn) res.continueWith ??= hookSaid(o.stderr.trim() || "a hook asked to go on");
        else if (event !== "PermissionRequest") refuse(hookSaid(o.stderr.trim() || "a hook blocked this"));
        continue;
      }
      if (o.code !== 0) { fails(o.code === -1 ? "it could not be started" : `exit ${o.code}`); continue; }
      this.ranOnce(h);
      const text = o.stdout.trim();
      if (!text) continue;
      let j: any;
      try { j = JSON.parse(text); } catch {
        if (!text.startsWith("{")) { if (can.text) res.context.push(hookSaid(text)); }
        else if (event === "PreToolUse" || event === "UserPromptSubmit") refuse("a hook answered JSON that cannot be read");
        continue;
      }
      if (!j || typeof j !== "object") continue;
      const hso = j.hookSpecificOutput ?? {};
      // "defer" pauses a `claude -p` run at the call for the program that started it, and Claude Code honors it
      // there only; in an interactive session it ignores the hook's answer. A Keel session is always interactive:
      // it lives in the daemon, open to the page, also when `keel run -p` started it, and a turn that ended on a
      // call with no result would leave the call unanswered in the history. So the answer is ignored, whole (its
      // updatedInput and additionalContext too, as documented for "defer"), and the call goes the usual way.
      if (event === "PreToolUse" && hso.permissionDecision === "defer") {
        this.tell(fg[i]!.path, `PreToolUse: ${hookName(h).slice(0, 80)} answered permissionDecision "defer", which Keel ignores (it is for a claude -p run, and a Keel session stays open to you): the call went through the usual permission check`);
        continue;
      }
      // (`suppressOutput` is read and does nothing: the reference says it has no effect.)
      if (j.decision === "block") {
        if (can.goOn) res.continueWith ??= hookSaid(j.reason ?? "a hook asked to go on");
        else refuse(hookSaid(j.reason ?? "a hook blocked this"));
      }
      if (j.continue === false) {
        if (can.goOn) stop ??= "";
        else refuse(hookSaid(j.stopReason ?? "a hook stopped this"));
      }
      if (event === "PreToolUse") {
        // The older top-level form: "approve" is "allow" ("block" is read above).
        const decision = hso.permissionDecision ?? (j.decision === "approve" ? "allow" : undefined);
        const mine: (typeof said)[number] = {};
        if (decision === "deny") res.block ??= hookSaid(hso.permissionDecisionReason ?? "a hook denied this call");
        else if (decision === "ask") res.ask ??= hookSaid(hso.permissionDecisionReason ?? "a hook asks the owner about this call");
        else if (decision === "allow") mine.allow = hookSaid(hso.permissionDecisionReason ?? j.reason ?? "");
        // A changed input replaces the whole input. One that is not an object cannot be judged: the call does not run.
        if (hso.updatedInput !== undefined && decision !== "deny") {
          if (hso.updatedInput && typeof hso.updatedInput === "object" && !Array.isArray(hso.updatedInput)) mine.input = hso.updatedInput;
          else res.block ??= "a hook answered an input for this call that is not an object";
        }
        said.push(mine);
      }
      if (event === "PermissionRequest") {
        const d = hso.decision ?? {};
        if (d.behavior === "deny") res.block ??= hookSaid(d.message ?? "a hook denied this request");
        // An allow that also changes the input or the standing rules is not taken: the owner gets the card.
        else if (d.behavior === "allow" && d.updatedInput === undefined && d.updatedPermissions === undefined) res.allow ??= "";
      }
      if ((event === "SessionStart" || event === "UserPromptSubmit") && typeof hso.sessionTitle === "string") {
        const t = hookTitle(hso.sessionTitle);
        if (t) res.title ??= t;
      }
      if ((event === "Elicitation" || event === "ElicitationResult") && (hso.action === "accept" || hso.action === "decline" || hso.action === "cancel")) {
        // Only the owner's own file may answer for him; every other source (a repository, a plugin, a skill) may only refuse.
        if (hso.action === "accept" && scopeOf.get(h) !== "owner") this.tell(fg[i]!.path, `${event}: ${hookName(h).slice(0, 80)} answered accept, which only the hooks file you wrote yourself may do: the card opened`);
        else {
          const content = hso.content && typeof hso.content === "object" && !Array.isArray(hso.content) ? hso.content : undefined;
          const now: NonNullable<HookResult["elicit"]> = { action: hso.action, ...(hso.action === "accept" && content ? { content } : {}) };
          // Between hooks the answer that asks least of the owner wins: decline, then cancel, then accept.
          const rank = { decline: 0, cancel: 1, accept: 2 };
          if (!res.elicit || rank[now.action] < rank[res.elicit.action]) res.elicit = now;
        }
      }
      if (can.context) {
        if (typeof hso.additionalContext === "string" && hso.additionalContext.trim()) res.context.push(hookSaid(hso.additionalContext.trim()));
        if (typeof j.systemMessage === "string" && j.systemMessage.trim()) res.context.push(hookSaid(j.systemMessage.trim()));
      }
    }
    // The first hook in file order that changed the input wins. An allow is
    // for the input its hook saw or wrote: with a changed input, only the
    // allow of the hook whose input won counts; another hook's allow was for
    // the call as the model wrote it.
    const won = said.find((x) => x.input !== undefined);
    if (won) res.input = won.input;
    const allow = won ? won.allow : said.find((x) => x.allow !== undefined)?.allow;
    if (allow !== undefined) res.allow = allow;
    // Between hooks: a block beats an ask, and an ask beats an allow; a hook that ends the session's work beats one that sends it back.
    if (res.block || res.ask) delete res.allow;
    if (stop !== undefined) delete res.continueWith;
    return res;
  }

  // Told each run of a hook as it ends (a span of its session's turn, in the tracer).
  ran?: (r: HookRun) => void;
  private span(h: Handler, event: HookEvent, s: Session, file: string, start: number, o: { code: number | null }) {
    try { this.ran?.({ hook: hookName(h).slice(0, 500), event, session: s.id, file, start, end: Date.now(), outcome: outcomeOf(o) }); } catch { /* a span that could not be kept is a gap in a trace, never a failure of the hook */ }
  }

  // A failed hook, told to whoever keeps Errors.
  private failure(h: Handler, event: HookEvent, s: Session, o: Out, why: string, limit_s?: number): HookFailure {
    const f: HookFailure = { hook: hookName(h).slice(0, 500), event, session: s.id, why: `${why}${o.stderr.trim() ? `: ${o.stderr.trim().slice(0, 300)}` : ""}`, ...(limit_s !== undefined ? { limit_s } : {}) };
    this.failed?.(f);
    return f;
  }

  // A hook that runs in the background (code.claude.com/docs/en/hooks, "Run hooks in the background"): nothing
  // waits for it, `async` runs to the event's longest limit, and what it decides has no effect: the
  // action it would have controlled has gone on. It is stopped when its session is archived or deleted, and
  // when the daemon exits (stopBackground). What it says the event reads as context is owed to the session's
  // next turn, which an idle session waits for. An `asyncRewake` hook that exits with code 2 wakes the session.
  private async background(h: Extract<Handler, { type: "command" }>, event: HookEvent, s: Session, input: string, limit_s: number, file: string) {
    let pid = 0;
    try {
      const start = Date.now();
      const o = await runHook(h, input, s.workspace, limit_s * 1000, (p) => { pid = p; trackBackground(p, s.id); });
      // Stopped with its session or the daemon: nothing it said is owed, and that is no failure.
      if (pid && STOPPED.delete(pid)) return;
      this.span(h, event, s, file, start, o);
      if (o.code === null) return void this.failure(h, event, s, o, "it did not finish in time", limit_s);
      if (o.code === 2) {
        if (h.asyncRewake) this.rewake?.(s, hookSaid(o.stderr.trim() || o.stdout.trim() || "a background hook exited with code 2"), event);
        return;
      }
      if (o.code !== 0) return void this.failure(h, event, s, o, o.code === -1 ? "it could not be started" : `exit ${o.code}`);
      const lines = backgroundSaid(event, o.stdout);
      if (lines.length) this.owe(s.id, event, hookName(h), lines.join("\n\n"));
    } catch (e) {
      this.failed?.({ hook: hookName(h).slice(0, 500), event, session: s.id, why: (e as Error).message });
    } finally {
      if (pid) RUNNING.delete(pid);
    }
  }
}

// The background hooks running now: each one's process group (its leader's
// pid: a hook is started in a group of its own), by the session it runs for.
const RUNNING = new Map<number, string>();
// The groups stopBackground ended, until their hook's run returns.
const STOPPED = new Set<number>();
let reaper = false;
function trackBackground(pid: number, session: string) {
  RUNNING.set(pid, session);
  // The daemon exits: what it started in the background ends with it (its service stops the main process only).
  if (!reaper) { reaper = true; process.on("exit", () => void stopBackground()); }
}

// Ends the background hooks of a session (archived or deleted), or every one
// (the daemon exits): each process group is killed whole. The count ended.
export function stopBackground(session?: string): number {
  let n = 0;
  for (const [pid, s] of RUNNING) {
    if (session !== undefined && s !== session) continue;
    RUNNING.delete(pid);
    STOPPED.add(pid);
    try { process.kill(-pid, "SIGKILL"); n++; } catch { STOPPED.delete(pid); } // (already gone)
  }
  return n;
}

// How many background hooks run now, of a session or in all.
export const backgroundCount = (session?: string) => [...RUNNING.values()].filter((s) => session === undefined || s === session).length;

// The name a hook gives a session, as plain text: one line, no control characters, no lone surrogate, no character
// that draws nothing (the braille blank, the Hangul fillers and the like), cut as a model's title is. A name with
// nothing visible in it is no name.
const BLANK = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u2800\u3164\u115F\u1160\uFFA0\u180E\u034F\u17B4\u17B5\u2063\u2064]+/gu;
export const hookTitle = (said: string): string => {
  const t = cutTitle(said.replace(BLANK, " ").replace(/\s+/g, " ").trim());
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(t) ? t : "";
};

// What a hook runs, in one line: its command, URL or tool.
const hookName = (h: Handler) => (h.type === "http" ? h.url : h.type === "mcp_tool" ? `${h.server}__${h.tool}` : [h.command, ...(h.args ?? [])].join(" "));

// The words of a background hook the event reads: its JSON answer's
// additionalContext and systemMessage (a field of the wrong type is dropped),
// the answer being all of stdout or one line of it, with other text around it;
// with no answer, plain stdout on an event that reads it.
export function backgroundSaid(event: HookEvent, stdout: string): string[] {
  const can = CAN[event];
  const text = stdout.trim();
  if (!can.context || !text) return [];
  const parse = (t: string) => { try { return JSON.parse(t); } catch { return undefined; } };
  let j = text.startsWith("{") ? parse(text) : undefined;
  if (j === undefined) for (const line of text.split("\n").reverse()) if (line.trim().startsWith("{") && (j = parse(line.trim())) !== undefined) break;
  if (j === undefined) return can.text && !text.startsWith("{") ? [hookSaid(text)] : [];
  if (!j || typeof j !== "object" || Array.isArray(j)) return [];
  const out: string[] = [];
  const ctx = j.hookSpecificOutput?.additionalContext;
  if (typeof ctx === "string" && ctx.trim()) out.push(hookSaid(ctx.trim()));
  if (typeof j.systemMessage === "string" && j.systemMessage.trim()) out.push(hookSaid(j.systemMessage.trim()));
  return out;
}

// What is kept of a hook's stdout, of its stderr and of an http hook's answer: a hook that says more has failed or is cut there.
const OUT_MAX = 1_000_000;
// How long the output of a hook that has ended is still read while a program it left running holds it open.
const LEFT_MS = 1000;

type Out = { code: number | null; stdout: string; stderr: string };

// A plugin's hook runs with its folders in its environment (code.claude.com/docs/en/plugins-reference).
// Its settings are read when it runs (a sensitive one is in the keyring, read once): CLAUDE_PLUGIN_OPTION_<KEY>
// in its environment, and ${user_config.KEY} in its args (src/plugins/settings.ts).
const PLUGIN_ENV = new WeakMap<object, { env: Record<string, string>; plugin: string }>();

async function runHook(h: Extract<Handler, { type: "command" }>, input: string, folder: string, ms: number, started?: (pid: number) => void, signal?: AbortSignal): Promise<Out> {
  const root = projectRoot(folder);
  // A session whose folder is gone, or is on another machine, still runs its hooks (one that denies must still deny): in the home folder.
  const cwd = existsSync(folder) ? folder : homeDir();
  // With `args` the program runs as given, no shell: each argument is one word, and the project folder's placeholders are filled in.
  const own = PLUGIN_ENV.get(h);
  const opts = own ? hookOptions(own.plugin) : { text: {}, env: {} };
  const skill = SKILL_ENV.get(h);
  const place = (x: string) => x.replace(/\$\{(?:KEEL|CLAUDE)_PROJECT_DIR\}/g, root).replace(/\$\{(?:KEEL|CLAUDE)_SKILL_DIR\}/g, (m) => skill?.CLAUDE_SKILL_DIR ?? m);
  const argv = h.args ? [place(h.command), ...h.args.map((a) => (own ? substitute(place(a), opts.text) : place(a)))] : ["bash", "-c", h.command];
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(argv, { cwd, stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", detached: true, env: scrubbedEnv(process.env, h.allowedEnvVars ?? [], { ...own?.env, ...opts.env, ...skill, KEEL_PROJECT_DIR: root, CLAUDE_PROJECT_DIR: root }) });
  } catch (e) {
    return { code: -1, stdout: "", stderr: (e as Error).message };
  }
  started?.(p.pid);
  // Past its time, or when the turn that asked ended, the hook's group is stopped.
  const stop = () => { try { process.kill(-p.pid, "SIGKILL"); } catch {} };
  // Kept to a bound: a hook that prints without end fills no memory. A program it leaves running may hold its output
  // open: once a hook something waits for has ended, the output is read a moment longer and no more.
  const r = await outputOf(p, { where: "hook", timeoutMs: ms, signal, kill: stop, cap: OUT_MAX, partial: true, ...(started ? {} : { graceMs: LEFT_MS }) }).catch(() => null);
  if (!r) return { code: -1, stdout: "", stderr: "the hook's output could not be read" };
  // Out of time only when the limit ended the hook itself: one that had ended by then gave its answer.
  return { code: r.timedOut && r.signal ? null : r.code, stdout: r.out, stderr: r.err };
}

// The event as the body of a POST. A 2xx answer with no body is a hook with
// nothing to say; with a JSON object it is the hook's answer, read like a
// command's stdout. Any other answer, status or failure is a failed hook
// (text that is not JSON never reaches the model). A header takes the value
// of an environment variable only when the hook lists it in allowedEnvVars.
async function runHttp(h: Extract<Handler, { type: "http" }>, input: string, ms: number, signal?: AbortSignal): Promise<Out> {
  const allowed = new Set(h.allowedEnvVars ?? []);
  const fill = (v: string) => v.replace(/\$\{(\w+)\}|\$(\w+)/g, (_m, a, b) => (allowed.has(a ?? b) ? process.env[a ?? b] ?? "" : ""));
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [k, v] of Object.entries(h.headers ?? {})) headers[k] = fill(v);
  try {
    const r = await fetch(h.url, { method: "POST", headers, body: input, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms), redirect: "error" });
    if (!r.ok) { await r.body?.cancel().catch(() => {}); return { code: 1, stdout: "", stderr: `the hook's server answered ${r.status}` }; }
    // The answer is read to a bound and no further (leaving the loop cancels the stream).
    let size = 0;
    const parts: Uint8Array[] = [];
    if (r.body) for await (const chunk of chunks(r.body)) {
      size += chunk.byteLength;
      if (size > OUT_MAX) return { code: 1, stdout: "", stderr: `the hook's server answered more than ${OUT_MAX} bytes` };
      parts.push(chunk);
    }
    const text = Buffer.concat(parts).toString("utf8").trim();
    if (!text) return { code: 0, stdout: "", stderr: "" };
    let j: unknown;
    try { j = JSON.parse(text); } catch {}
    return j && typeof j === "object" && !Array.isArray(j) ? { code: 0, stdout: text, stderr: "" } : { code: 1, stdout: "", stderr: "the hook's server answered something that is not a JSON object" };
  } catch (e) {
    return { code: (e as Error).name === "TimeoutError" ? null : 1, stdout: "", stderr: (e as Error).message };
  }
}

// A value of the hook's `input` with ${path} filled from the event: a
// placeholder that is the whole value keeps the type it names, one inside a
// longer text is written into it.
export function fillInput(v: unknown, data: Record<string, any>): unknown {
  const at = (path: string) => path.split(".").reduce<any>((o, k) => (o && typeof o === "object" ? o[k] : undefined), data);
  if (typeof v === "string") {
    const whole = /^\$\{([\w.]+)\}$/.exec(v);
    if (whole) return at(whole[1]!) ?? null;
    return v.replace(/\$\{([\w.]+)\}/g, (_m, p) => { const x = at(p); return x === undefined || x === null ? "" : typeof x === "string" ? x : JSON.stringify(x); });
  }
  if (Array.isArray(v)) return v.map((x) => fillInput(x, data));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillInput(x, data)]));
  return v;
}

// A tool of a connected MCP server: its text is read like a command's stdout,
// and an error answer, a missing server or a missing tool is a failed hook.
async function runMcp(h: Extract<Handler, { type: "mcp_tool" }>, data: Record<string, any>, ms: number): Promise<Out> {
  if (!hookMcp.call) return { code: 1, stdout: "", stderr: "no MCP servers here" };
  try {
    const r = await hookMcp.call(h.server, h.tool, fillInput(h.input ?? {}, data), ms);
    return r.error ? { code: 1, stdout: "", stderr: r.text.slice(0, OUT_MAX) } : { code: 0, stdout: r.text.slice(0, OUT_MAX), stderr: "" };
  } catch (e) {
    return { code: (e as Error).name === "TimeoutError" ? null : 1, stdout: "", stderr: (e as Error).message };
  }
}

// A hook's words for the model, in a frame they cannot close.
// (The joined block is filtered, not each line: two hooks' lines cannot make a tag between them.)
export const hookContext = (event: string, lines: string[]) => `<hook event="${event.replace(/[^\w, ]/g, "")}">\n${hookSaid(lines.join("\n\n"), Infinity)}\n</hook>`;
