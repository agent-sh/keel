// Instruction files below the session's folder, loaded when the work reaches
// them. The system prompt carries the CLAUDE.md and AGENTS.md files of each folder
// from the root down to the session's folder; a repository with an AGENTS.md
// in a subfolder (a package, a crate, a service) has rules there the prompt
// does not carry. When a call reads, lists, edits or runs in a folder under the
// session's folder, the instruction files between that folder and the session's
// folder that the model has not seen yet are appended to the call's result,
// nearest the session's folder first, once each: a folder's files are the
// prompt's (folderFiles), and a file that is one the prompt or this call
// already holds (a link, the same text) is left out (OnceSet). An edit outside the session's
// folder, in a repository, brings that repository's files from its root down.
//
// Claude Code, OpenCode and Gemini CLI load nested instruction files the same
// way (on a read, write or listing in that area). Once each means: while an
// earlier copy is in what the model reads. A compaction carries each loaded
// file unchanged; a rewind to before it lets the next call there load it again.
// The text goes through the same trust filter as the prompt's files.
import { heldFile } from "../core/store-files.ts";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { contains } from "../core/paths.ts";
import type { Store } from "../core/store.ts";
import type { Session, StoredEvent, ToolResultBlock } from "../core/types.ts";
import type { Tool } from "../tools/types.ts";
import { checkpointAt } from "./compact.ts";
import { cutInstructions, instructionFilter, instructionLimit, instructionPaths } from "./turn.ts";
import { rootOf } from "../safety/trust.ts";
import { codexConfig, folderFiles, nativeRoots, OnceSet } from "./native-memory.ts";
import { editedPath, noteMark, type Marks } from "./instruction-marks.ts";

const OPEN = '<nested-instructions path="';
const CLOSE = "</nested-instructions>";
const MARK = /<nested-instructions path="([^"]+)">/g;

const PATH_KEYS = ["file_path", "target_file", "absolute_path", "path", "notebook_path", "dir_path", "filePath"];
const READERS = new Set(["cat", "head", "tail", "sed", "nl", "less", "more", "bat", "wc", "awk"]);

// The paths a call names: its path fields, the files a patch touches, the
// shell's working folder, and the file of a one-file read command.
export function targetsOf(tool: Pick<Tool, "name" | "kind">, input: any, cwd: string): { paths: string[]; edit: boolean } {
  const out: string[] = [];
  const edit = tool.kind === "edit";
  if (input && typeof input === "object") {
    for (const k of PATH_KEYS) if (typeof input[k] === "string" && input[k]) out.push(input[k]);
    for (const k of ["workdir", "cwd", "directory"]) if (typeof input[k] === "string" && input[k]) out.push(input[k]);
  }
  const patch = typeof input === "string" ? input : typeof input?.input === "string" ? input.input : typeof input?.patch === "string" ? input.patch : "";
  if (edit && patch) for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) out.push((m[1] ?? m[2])!.trim());
  if (tool.kind === "shell") {
    const cmd = typeof input?.command === "string" ? input.command : typeof input?.cmd === "string" ? input.cmd : Array.isArray(input?.command) ? input.command.at(-1) : "";
    // One simple command (no pipes or chains): the reader's last word that is not a flag.
    if (typeof cmd === "string" && !/[|;&<>`$]/.test(cmd)) {
      const words = cmd.trim().split(/\s+/);
      if (READERS.has(words[0]!) && words.length > 1) {
        const last = words.at(-1)!.replace(/^['"]|['"]$/g, "");
        if (!last.startsWith("-")) out.push(last);
      }
    }
  }
  return { paths: out.map((p) => (isAbsolute(p) ? p : resolve(cwd, p.replace(/^~(?=\/)/, process.env.HOME ?? "~")))), edit };
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

// The instruction files a target brings, outermost first, leaving out those
// the system prompt already carries and the target itself (a read of the file).
// `inPrompt`: the prompt's files; `fallback`: the AGENTS.md slot's other names (Codex's config).
export function filesFor(target: string, cwd: string, edit: boolean, inPrompt: Iterable<string>, fallback: readonly string[] = []): string[] {
  const start = isDir(target) ? target : dirname(target);
  let stop: string | null = null;
  if (contains(cwd, start)) stop = cwd;
  else if (edit) {
    const root = rootOf(start);
    if (root) stop = dirname(root); // the repository's root folder counts
  }
  if (!stop) return [];
  const dirs: string[] = [];
  for (let d = start; d !== stop && contains(stop, d) && d !== dirname(d); d = dirname(d)) dirs.unshift(d);
  const once = new OnceSet();
  for (const p of inPrompt) once.add(p, null);
  const found: string[] = [];
  for (const d of dirs) {
    const files = folderFiles(d, fallback);
    for (const f of files) if (once.take(f.path, f.text, files.map((x) => x.path)) && f.path !== target) found.push(f.path);
  }
  return found;
}

// Which nested files the model reads now, by the harness's own records (a
// result's `shown.nestedInstructions`, a block a checkpoint carries), never by
// what a tool's output says of itself: a page or a file that holds the tag
// must not keep the real file out. Kept per session and read on from where it
// stopped while the branch only grows; anything else reads it again.
type Seen = { cp: string; upto: number; lastId: string | null; paths: Set<string>; loaded: Map<string, number> };
const seen = new Map<string, Seen>();
// A call a program made has no result of its own in the history: its file is
// read by the model only where the program printed the block. So a block in a
// result's text counts for a file given in this process before that result:
// here the last event each file was given after.
const given = new Map<string, Map<string, number>>();
// Loaded in the step running now, before its results are stored.
const pending = new Map<string, Set<string>>();

const textsOf = (r: ToolResultBlock): string[] => (typeof r.content === "string" ? [r.content] : r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])));

export function loadedPaths(store: Store, sessionId: string, loadedBefore?: number): Set<string> {
  const events = store.lineage(sessionId);
  const cp = checkpointAt(events);
  const cpId = cp.at >= 0 ? events[cp.at]!.id : "";
  let st = seen.get(sessionId);
  const grows = st && st.cp === cpId && st.upto <= events.length && (st.upto === 0 ? true : events[st.upto - 1]!.id === st.lastId);
  if (!st || !grows) {
    st = { cp: cpId, upto: Math.max(0, cp.at >= 0 ? cp.keepFrom : 0), lastId: null, paths: new Set(), loaded: new Map() };
    // The files the checkpoint carries unchanged (src/engine/compact.ts fixedContext).
    for (const f of cp.at >= 0 ? (events[cp.at]!.data.fixed ?? []) : []) if (f.loaded && String(f.key).startsWith("nested:")) st.loaded.set(f.key.slice("nested:".length), events[cp.at]!.seq);
  }
  for (let i = st.upto; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind === "tool_result") for (const r of e.data.results ?? []) {
      for (const p of e.data.shown?.[r.tool_use_id]?.nestedInstructions ?? []) if (!st.loaded.has(p)) st.loaded.set(p, e.seq);
      const gave = given.get(sessionId);
      if (gave) for (const t of textsOf(r)) if (t.includes(OPEN)) for (const m of t.matchAll(MARK)) if ((gave.get(m[1]!) ?? Infinity) < e.seq && t.includes(CLOSE, m.index)) st.paths.add(m[1]!);
    }
  }
  st.upto = events.length;
  st.lastId = events.at(-1)?.id ?? null;
  seen.set(sessionId, st);
  return loadedBefore === undefined ? new Set([...st.loaded.keys(), ...st.paths, ...(pending.get(sessionId) ?? [])])
    : new Set([...st.loaded].filter(([, seq]) => seq < loadedBefore).map(([p]) => p));
}

// The prompt's chain of a folder and Codex's fallback names, kept while no file they were read from
// changed (its size, change time and inode: instruction-marks.ts), so a call costs a stat a path
// instead of reading the chain and the config again. The folders of the sessions that work now.
const CHAINS = 64;
type Chain = { paths: string[]; fallback: string[]; marks: Marks };
const chains = new Map<string, Chain>();
export function chainOf(cwd: string): Chain {
  const roots = nativeRoots();
  const key = `${roots.codex}\0${cwd}`;
  const was = chains.get(key);
  if (was && !editedPath(was.marks)) { chains.delete(key); chains.set(key, was); return was; }
  const marks: Marks = new Map();
  noteMark(marks, join(roots.codex, "config.toml"));
  const fallback = codexConfig(roots).fallback;
  // (The files one with another are in the prompt too, named by their line.)
  const paths = instructionPaths(cwd, marks, { covered: true }).map((f) => f.path);
  const c = { paths, fallback, marks };
  chains.delete(key);
  chains.set(key, c);
  while (chains.size > CHAINS) chains.delete(chains.keys().next().value!);
  return c;
}

// `window`: the context window of the session's model, in tokens (how much of a long file comes: instructionLimit).
export function block(path: string, window?: number): string | null {
  let raw: string;
  try {
    if (heldFile(path)) return null;
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const text = instructionFilter.file ? instructionFilter.file(path, raw) : raw;
  if (text === null || !text.trim()) return null;
  const cut = cutInstructions(path, text, instructionLimit(window), text !== raw ? null : undefined);
  return `${OPEN}${path}">\nInstructions for the files under ${dirname(path)}, from its ${path.slice(dirname(path).length + 1)}. They add to the project's other instruction files.\n\n${cut.trimEnd()}\n${CLOSE}`;
}

// The blocks to append to one call's result; marks them loaded for this step.
// `window`: the context window of the session's model, in tokens.
export function nestedFor(store: Store, s: Session, tool: Tool, input: any, toolCwd?: string, window?: number): { path: string; text: string }[] {
  if (s.machine) return []; // the files are on the session's machine
  const cwd = s.workspace;
  const { paths, edit } = targetsOf(tool, input, toolCwd ?? cwd);
  if (!paths.length) return [];
  const { paths: inPrompt, fallback } = chainOf(cwd);
  let loaded: Set<string> | null = null;
  const out: { path: string; text: string }[] = [];
  for (const p of paths) {
    for (const f of filesFor(p, cwd, edit, inPrompt, fallback)) {
      loaded ??= loadedPaths(store, s.id);
      if (loaded.has(f)) continue;
      const b = block(f, window);
      loaded.add(f);
      if (!b) continue;
      out.push({ path: f, text: b });
      (pending.get(s.id) ?? pending.set(s.id, new Set()).get(s.id)!).add(f);
      (given.get(s.id) ?? given.set(s.id, new Map()).get(s.id)!).set(f, store.lineage(s.id).at(-1)?.seq ?? 0);
    }
  }
  return out;
}

export const stepStored = (sessionId: string) => void pending.delete(sessionId);
export const forget = (sessionId: string) => { pending.delete(sessionId); seen.delete(sessionId); given.delete(sessionId); };
