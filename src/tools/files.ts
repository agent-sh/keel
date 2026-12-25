// File operations every family's tools share: reading pages of text, images,
// PDFs and notebooks; exact-string edits with the quote and line-ending
// tolerance models need; the read-before-overwrite guard; glob and ripgrep.
import { closeSync, constants, existsSync, fstat as fstatCb, lstatSync, open as openCb, readlinkSync, statSync, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { atCwd, canonical, canonicalOf, contains, realOf } from "../core/paths.ts";
import { keptFolder } from "../core/plain-file.ts";
import { heldFile, heldFileOf, heldWrite, heldWriteOf } from "../core/store-files.ts";
import type { ImageBlock, TextBlock } from "../core/types.ts";
import { notFound } from "./missing.ts";
import { mtimes } from "./fs-bound.ts";
import type { ToolContext } from "./types.ts";
import { removedNote } from "./spill.ts";
import { chunks, outputOf } from "../core/proc.ts";
import { decodeText, textEncoding } from "../core/text.ts";
import { credentialAt, homeOf, placesOf, storesUnder } from "../safety/credentials.ts";
import { CLAUDE_RAW, edited, editGuard, knownOf, pageOf, sawText, throughReader, type RawForm } from "./reading.ts";

// The file a tool's path names, as the kernel reaches it (links followed, `..` applied where the walk stands): the
// path the gate judged (realOf), and the one every file tool opens, so the two cannot differ.
export const abs = (p: string, ctx: ToolContext) => realOf(atCwd(ctx.cwd, p));
// The file a call names, from the key its schema has. A model sometimes sends `path` (the word most tools use) in
// its place, and the gate judges both keys, so the tool takes the same ones: a call whose file the gate judged is
// the call that opens it. A call that names no file never falls to the session's folder: `abs("")` is that folder.
export function fileOf(input: Record<string, unknown> | undefined, key: string, ctx: ToolContext): { p: string } | { error: string } {
  const named = [input?.[key], input?.path].find((v): v is string => typeof v === "string" && v !== "");
  if (named === undefined) return { error: `This call needs ${key}: the path of the file. Nothing was read or written.` };
  return { p: abs(named, ctx) };
}
export const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return -1; } };
// The same, asked on the thread pool: what a write asks of a path that may be on a mount that stopped answering.
export const mtimeOf = (p: string) => stat(p).then((st) => st.mtimeMs, () => -1);

// ---- the file a tool opens is the file that was judged ----------------------

// Between the gate's look at a path and a tool's open of it, a command that
// runs beside the call can change what the name is: a file becomes a link to
// a key, a folder above it becomes a link, a named pipe takes its place. So
// after the gate's look a file tool does no I/O on a name. It holds the file:
//
// - The path must be canonical (no link, `.` or `..` in it: what realOf
//   answers for a path the kernel takes) and one the gate judged for this
//   call (`ctx.judged`: the files the call's class named, where they are,
//   each with the file it was then).
// - Its folder is opened by descriptor and what was opened is compared with
//   the path (the descriptor's own path, in /proc): a folder swapped for a
//   link is not the folder that was judged. A folder a write has to make is
//   made step by step under the deepest folder that exists, each step
//   inside a held descriptor, never by a path of names.
// - The file is opened inside that folder as a bare handle that follows no
//   link (O_PATH | O_NOFOLLOW), or created there and only there (O_EXCL).
//   What the handle is, is read from the handle: a link is refused, and so
//   is anything that is not a regular file or a folder (a named pipe, a
//   socket, a device: opening one can hang the call, or the daemon), and a
//   file that is not the one the gate saw under that name (another file's
//   hard link moved there).
// - What the tool then reads and writes is that handle's own path in /proc
//   (`io`: every read and write of this module goes through ioOf), which
//   names the file itself and looks no name up again. A file that is not
//   there ends the call with the tool's own words for that: its `io` is a
//   path that never exists.
//
// Where /proc is missing (not Linux) the path is checked to be canonical
// and judged, the name's kind is read without following a link, and it is
// then opened by its name: the gap is narrowed there, not closed.
type Judged = { path: string; id?: string | null; links?: number };
// `links`: how many names the held file has (a file made here has one): a write through it is held to that (writeHeld).
export type Held = { path: string; io: string; existed: boolean; links: number; beside(name: string): string; close(): void };
const PROC = existsSync("/proc/self/fd");
const O_PATH = 0o10000000;
// (By this process's id: a program the tool starts is given the same path.)
const fdPath = (fd: number) => `/proc/${process.pid}/fd/${fd}`;
const NOWHERE = `/proc/${process.pid}/fd/not-there`;
const held = new Map<string, string[]>();
// The path to do I/O on for a file a call holds: its handle's. A path nothing holds is itself.
export const ioOf = (p: string) => held.get(p)?.at(-1) ?? p;
// The file a name is now, as the gate records it and the hold compares it: nothing for a name that is not there.
export function fileId(p: string): string | null {
  try { const st = lstatSync(p); return `${st.dev}:${st.ino}`; } catch { return null; }
}
const moved = (p: string, how: string) => ({ refused: `${p} is not the file this call was checked for: ${how}. Nothing was read or written. If the file changed while the call ran, call again.` });
const KINDS: [(st: { isFIFO(): boolean; isSocket(): boolean; isCharacterDevice(): boolean; isBlockDevice(): boolean }) => boolean, string][] =
  [[(st) => st.isFIFO(), "a named pipe"], [(st) => st.isSocket(), "a socket"], [(st) => st.isCharacterDevice() || st.isBlockDevice(), "a device"]];

// The gate's latest look at each path, for a moment: the file it was then (device and inode; null: not there).
const looks = new Map<string, { until: number; id: string | null }>();
export function noteLook(path: string, id: string | null) {
  if (looks.size > 4096) { const now = Date.now(); for (const [k, v] of looks) if (v.until < now) looks.delete(k); if (looks.size > 4096) looks.clear(); }
  looks.set(path, { until: Date.now() + LATELY_MS, id });
}
const latestLook = (path: string): string | null | undefined => { const l = looks.get(path); return l && l.until >= Date.now() ? l.id : undefined; };

// The file a patch put in the place of another at a path (it writes a new file and gives it the name), for a moment: a
// call judged when an earlier one of these had the name finds the last of them there, which is no stranger's.
const swaps = new Map<string, { until: number; was: Set<string>; now: string }>();
export function noteSwap(path: string, was: string, now: string) {
  const at = Date.now(), had = swaps.get(path);
  if (swaps.size > 1024) for (const [k, v] of swaps) if (v.until < at) swaps.delete(k);
  swaps.set(path, { until: at + LATELY_MS, was: had && had.until >= at && had.now === was ? had.was.add(was) : new Set([was]), now });
}
const swappedIn = (path: string, judged: string, id: string) => { const s = swaps.get(path); return !!s && s.until >= Date.now() && s.now === id && s.was.has(judged); };

// The changes of a file that read it first, one after another. The calls of a reply start together, and so do those of
// two agents in one folder: each read the same text, and the last to write dropped what the others changed. `run` is
// the whole change, from the read to the write, by the files' real paths; it starts when the changes asked for before
// it on any of them have ended, and not at all when the call was stopped while it waited.
const changes = new Map<string, Promise<void>>();
export function changing<T>(paths: string[], signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  const ahead = paths.map((p) => changes.get(p)).filter((x) => !!x);
  const turn = ahead.length ? Promise.all(ahead).then(() => { signal?.throwIfAborted(); return run(); }) : run();
  const done: Promise<void> = turn.then(() => {}, () => {}).then(() => { for (const p of paths) if (changes.get(p) === done) changes.delete(p); });
  for (const p of paths) changes.set(p, done);
  return turn;
}

// What the gate judged lately for each session: the paths of the calls it let run, for a moment, by what the call
// does (read or write). A caller that runs a tool for a session without the context the gate's hook made (no
// `judged`) is held to these: a tool run for a session opens nothing its gate did not just clear for that.
const LATELY_MS = 30_000;
const lately = new Map<string, Map<string, { until: number; id?: string | null; links?: number }>>();
export function noteJudged(sessionId: string, cls: "read" | "write", judged: { path: string; id?: string | null; links?: number }[]) {
  const now = Date.now();
  let m = lately.get(sessionId);
  if (!m) { if (lately.size > 512) lately.clear(); lately.set(sessionId, (m = new Map())); }
  if (m.size > 256) for (const [k, v] of m) if (v.until < now) m.delete(k);
  for (const j of judged) m.set(`${cls}\0${j.path}`, { until: now + LATELY_MS, id: j.id, ...(j.links !== undefined ? { links: j.links } : {}) });
}
// The judged entry that clears a path: itself, or a folder that holds it. Nothing when none does.
function clearedBy(ctx: HoldContext, p: string, cls: "read" | "write"): Judged | "open" | undefined {
  const find = (list: Judged[]) => list.find((j) => j.path === p) ?? list.find((j) => contains(j.path, p));
  // (A path with no look recorded for it is held to its name alone.)
  if (ctx.judged) return find(ctx.judged.map((path) => ({ path, ...(ctx.looked && path in ctx.looked ? { id: ctx.looked[path] } : {}), ...(ctx.links && path in ctx.links ? { links: ctx.links[path] } : {}) })));
  // (No gate has judged a file for this session in this process: nothing to hold the call to.)
  const m = ctx.sessionId ? lately.get(ctx.sessionId) : undefined;
  if (!m) return "open";
  const now = Date.now(), head = `${cls}\0`;
  return find([...m].filter(([k, v]) => v.until >= now && k.startsWith(head)).map(([k, v]) => ({ path: k.slice(head.length), id: v.id, ...(v.links !== undefined ? { links: v.links } : {}) })));
}
// `links`: how many names each judged file had at the gate's look: a write is held to it (a hard link made since lands
// under a name nobody judged).
export type HoldContext = { judged?: string[]; looked?: Record<string, string | null>; links?: Record<string, number>; sessionId?: string; signal?: AbortSignal };

// The kernel's answers to a hold's opens come from the thread pool, never from the loop: a mount that stops
// answering stalls the call (which a Stop ends), not the daemon. A descriptor is a number, as the hold keeps them.
const openAt = (path: string, flags: number, mode?: number) => new Promise<number>((res, rej) => openCb(path, flags, mode ?? 0o666, (e, fd) => e ? rej(e) : res(fd)));
const fstatOf = (fd: number) => new Promise<Stats>((res, rej) => fstatCb(fd, (e, st) => e ? rej(e) : res(st)));


// A folder by its descriptor: opened without following a link at its name, and the same folder the path names
// (the descriptor's own path). `make`: its missing parts are made, each inside the descriptor of the part above.
async function openFolder(dir: string, make: boolean, stopped?: () => string | undefined): Promise<{ fd: number } | { missing: true } | { moved: string }> {
  const flags = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const open = async (path: string): Promise<number | NodeJS.ErrnoException> => { try { return await openAt(path, flags); } catch (e) { return e as NodeJS.ErrnoException; } };
  const is = (fd: number, path: string) => { try { return readlinkSync(fdPath(fd)) === path; } catch { return false; } };
  const whole = await open(dir);
  if (typeof whole === "number") {
    if (is(whole, dir)) return { fd: whole };
    closeSync(whole);
    return { moved: "its folder is somewhere else now (a link took the place of a folder)" };
  }
  if (whole.code !== "ENOENT") return { moved: whole.code === "ELOOP" || whole.code === "ENOTDIR" ? "its folder is a link or a file now" : `its folder cannot be opened (${whole.code ?? "it failed"})` };
  if (!make) return { missing: true };
  // The deepest folder that exists, held; then one part at a time under it.
  const parts: string[] = [];
  let at = dir, fd = -1;
  for (;;) {
    const up = dirname(at);
    if (up === at) return { moved: "no folder of its path can be opened" };
    parts.unshift(basename(at));
    at = up;
    const got = await open(at);
    if (typeof got === "number") {
      if (!is(got, at)) { closeSync(got); return { moved: "a folder of its path is somewhere else now" }; }
      fd = got;
      break;
    }
    if (got.code !== "ENOENT") return { moved: `a folder of its path cannot be opened (${got.code ?? "it failed"})` };
  }
  for (const part of parts) {
    // (A call that was stopped makes no more folders.)
    { const no = stopped?.(); if (no) { closeSync(fd); return { moved: no }; } }
    const child = `${fdPath(fd)}/${part}`;
    try { await mkdir(child); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") { closeSync(fd); return { moved: `a folder of its path cannot be made (${(e as NodeJS.ErrnoException).code ?? "it failed"})` }; } }
    const next = await open(child);
    closeSync(fd);
    if (typeof next !== "number") return { moved: "a folder of its path became a link or a file while it was made" };
    fd = next;
  }
  if (is(fd, dir)) return { fd };
  closeSync(fd);
  return { moved: "its folder is somewhere else now" };
}

export async function hold(given: string, ctx: HoldContext, how: "read" | "write" | "folder"): Promise<Held | { refused: string }> {
  // A file's folder is opened while the questions about its path are asked, for a hold that makes nothing: a hold is
  // as few waits for the thread pool as its steps depend on each other. It is let go when the path is refused.
  const early = { open: PROC && how === "read" ? openFolder(dirname(given), false) : undefined, taken: false };
  try { return await holdWith(given, ctx, how, early); } finally {
    if (!early.taken) early.open?.then((f) => { if ("fd" in f) try { closeSync(f.fd); } catch {} });
  }
}
async function holdWith(given: string, ctx: HoldContext, how: "read" | "write" | "folder", early: { open?: ReturnType<typeof openFolder>; taken: boolean }): Promise<Held | { refused: string }> {
  // (A caller that names the file through a link: where it is. The tools pass what realOf answered already.)
  const [was, keptAsGiven] = await Promise.all([canonicalOf(given), heldFileOf(given)]);
  const p = was ? given : realOf(given);
  // The daemon's own store and claim are never opened from inside the daemon, by any name: closing a descriptor of
  // such a file gives up the lock the daemon holds on it.
  { const kept = was ? keptAsGiven : await heldFileOf(p); if (kept) return { refused: kept }; }
  if (!was && !(await canonicalOf(p))) {
    // (A path the kernel refuses is answered by realOf as it was given: say what the kernel says of it.)
    let why = "its path holds a link or a `..`";
    try { lstatSync(p); } catch (e) { why = `the path cannot be opened (${(e as NodeJS.ErrnoException).code ?? "it failed"})`; }
    return moved(p, why);
  }
  // (A file that is not there is held as nowhere for as long as the call holds it: ioOf never falls back to its name.)
  const absent = (): Held => {
    const names = [...new Set([p, given])];
    for (const n of names) held.set(n, [...(held.get(n) ?? []), NOWHERE]);
    return { path: p, io: NOWHERE, existed: false, links: 0, beside: () => NOWHERE, close() { for (const n of names) { const l = held.get(n); if (l) { const i = l.lastIndexOf(NOWHERE); if (i >= 0) l.splice(i, 1); if (!l.length) held.delete(n); } } } };
  };
  const entry = clearedBy(ctx, p, how === "read" ? "read" : "write");
  // (Also for a name that is not there: what the tool would say of it, a hint of near names among it, is about a
  // folder nobody judged.)
  if (!entry) return moved(p, "the path it names changed between the check and the open");
  // The file the gate saw under this name: the look the call carries, else the gate's latest look at the path.
  const judged = entry === "open" ? undefined : entry.path !== p ? undefined : entry.id !== undefined ? entry.id : latestLook(p);
  // How many names the file had at that look: a write lands under every name it has, and only those were judged.
  const judgedLinks = how === "write" && entry !== "open" && entry.path === p ? entry.links : undefined;
  const relinked = (n: number) => judgedLinks !== undefined && judgedLinks > 0 && n !== judgedLinks ? moved(p, "the number of names it has changed (a hard link was made or removed)") : undefined;
  if (!PROC) {
    // No descriptor's path to read: the name's kind, without following a link, and then the name.
    let st: ReturnType<typeof lstatSync> | undefined;
    try { st = await lstat(p); } catch {} // not there
    if (st?.isSymbolicLink()) return moved(p, "it is a link now");
    const odd = st && KINDS.find(([is]) => is(st!));
    if (odd) return { refused: `${p} is ${odd[1]}, not a file: nothing is read from it or written to it.` };
    if (st && typeof judged === "string" && `${st.dev}:${st.ino}` !== judged && !swappedIn(p, judged, `${st.dev}:${st.ino}`)) return moved(p, "another file has its name now");
    { const no = st && relinked(Number(st.nlink)); if (no) return no; }
    if (!st && how === "read") return absent();
    if (how !== "read") await mkdir(dirname(p), { recursive: true });
    return { path: p, io: p, existed: !!st, links: st ? Number(st.nlink) : 1, beside: (name) => join(dirname(p), name), close() {} };
  }
  const dir = dirname(p), base = basename(p);
  const fds: number[] = [];
  const close = () => { for (const fd of fds.splice(0)) try { closeSync(fd); } catch {} };
  try {
    // (A Stop ends the call that waits on this; the call itself goes on to its end and gives back what it holds.)
    const stopped = () => ctx.signal?.aborted ? { refused: `${p} was not opened: the call was stopped.` } : undefined;
    const folder = early.open && was ? (early.taken = true, await early.open) : await openFolder(dir, how !== "read", () => ctx.signal?.aborted ? "the call was stopped" : undefined);
    if ("fd" in folder) fds.push(folder.fd);
    if ("missing" in folder) return absent();
    if ("moved" in folder) return ctx.signal?.aborted ? (stopped() ?? moved(p, folder.moved)) : moved(p, folder.moved);
    const beside = (name: string) => `${fdPath(folder.fd)}/${name}`;
    let io = beside(base), existed = true, links = 1;
    if (how !== "folder") {
      let fd: number | undefined;
      // A bare handle on whatever has the name, a link itself included: nothing is followed, nothing blocks.
      try { fd = await openAt(beside(base), O_PATH | constants.O_NOFOLLOW); } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") { close(); return code === "ELOOP" ? moved(p, "it is a link now") : { refused: `${p} could not be opened: ${(e as Error).message}` }; }
      }
      if (fd !== undefined) fds.push(fd);
      if (fd === undefined) {
        existed = false;
        if (how === "read") { close(); return absent(); }
        if (typeof judged === "string") { close(); return moved(p, "it is gone"); }
        // (A call that was stopped while its folder was opened creates nothing.)
        { const no = stopped(); if (no) return close(), no; }
        // Made here and only here: a name that appeared meanwhile, a link among them, is not written through.
        try { fd = await openAt(beside(base), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666); } catch (e) {
          close();
          return (e as NodeJS.ErrnoException).code === "EEXIST" ? moved(p, "something took its name while the call ran") : { refused: `${p} could not be made: ${(e as Error).message}` };
        }
        fds.push(fd);
      } else {
        const st = await fstatOf(fd);
        if (st.isSymbolicLink()) { close(); return moved(p, "it is a link now"); }
        const odd = KINDS.find(([is]) => is(st));
        if (odd) { close(); return { refused: `${p} is ${odd[1]}, not a file: nothing is read from it or written to it.` }; }
        // The file the gate saw under this name, when it saw one: another file moved there (a hard link of one) is not it.
        if (typeof judged === "string" && `${st.dev}:${st.ino}` !== judged && !swappedIn(p, judged, `${st.dev}:${st.ino}`)) { close(); return moved(p, "another file has its name now"); }
        if (judged === null) { close(); return moved(p, "it was not there when the call was checked"); }
        { const no = relinked(st.nlink); if (no) { close(); return no; } }
        links = st.nlink;
      }
      io = fdPath(fd);
    }
    const names = [...new Set([p, given])];
    for (const n of names) held.set(n, [...(held.get(n) ?? []), io]);
    return {
      path: p, io, existed, links, beside,
      close() {
        for (const n of names) {
          const l = held.get(n);
          if (l) { const i = l.lastIndexOf(io); if (i >= 0) l.splice(i, 1); if (!l.length) held.delete(n); }
        }
        close();
      },
    };
  } catch (e) {
    close();
    return { refused: `${p} could not be opened: ${(e as Error).message}` };
  }
}

export const READ_CHARS = 100_000;     // about 25k tokens: one read page
export const WHOLE_FILE_BYTES = 256 * 1024;
const LINE_CAP = 2000;
const BINARY = new Set([".zip", ".gz", ".tgz", ".xz", ".zst", ".7z", ".tar", ".xlsx", ".xls", ".docx", ".pptx", ".parquet",
  ".heic", ".so", ".o", ".a", ".dylib", ".exe", ".bin", ".class", ".jar", ".wasm", ".pyc", ".sqlite", ".db", ".mp3", ".mp4",
  ".mov", ".avi", ".mkv", ".flac", ".wav", ".ttf", ".otf", ".woff", ".woff2", ".ico", ".safetensors", ".gguf", ".pt", ".npy"]);
const IMAGE = /^image\/(png|jpeg|gif|webp)$/;

// `compiled`: the text is a reader's compiled reading of the page, not the page (src/tools/reading.ts);
// `shown`: what such a read leaves for the transcript and the savings ledger; of a raw read, the readings it
// read again whole (`reread`).
export type ReadResult = { content: string | (TextBlock | ImageBlock)[]; error?: boolean; partial?: boolean; compiled?: boolean; shown?: unknown };

// A page of a text file as the read answers it: a reader's compiled reading of it by default, the page itself
// when the caller asked for it (`raw`), when it is short, or when no reader gave a reading (said above it once).
// `form`: how the tool presents rows and asks for another page; `first`: its first line.
// `r`: the page as numbered() or lineRange() returned it: its text, and the note at its end (where to continue).
export async function textPage(p: string, ctx: ToolContext, mtime: number, r: { body: string; partial: boolean; note: string },
  o: { raw?: boolean; aim?: unknown; form?: RawForm; first?: number; total?: number }): Promise<ReadResult> {
  const { body, partial, note } = r;
  const page = pageOf(note ? body.slice(0, body.length - note.length - 2) : body, (o.form ?? CLAUDE_RAW).numbered, Math.max(1, o.first ?? 1), o.total, note);
  const via = await throughReader(p, ctx, page, { raw: o.raw, aim: o.aim, mtime, form: o.form });
  if ("content" in via) return { content: via.content, partial, compiled: true, shown: via.shown };
  const again = sawText(ctx, p, mtime, { from: page.first, to: page.last, whole: page.first <= 1 && !partial && o.total !== undefined && page.last >= o.total });
  // (The readings of these lines that this read made worth nothing: what the savings ledger takes back, src/admin/outcomes.ts.)
  return { content: via.note ? `${via.note}\n${body}` : body, partial, ...(again.length ? { shown: { reread: { of: again } } } : {}) };
}

// `unasked`: the limit is the tool's own, not the caller's: a page that ends at it says that the file goes on.
type PageOptions = { offset?: number; limit?: number; unasked?: boolean; form?: RawForm; maxChars?: number };
type TextPage = { body: string; partial: boolean; note: string; total?: number; fittingLines: number };

// Lines `offset`.. in the tool's format, cut to one page; `note` says where to continue.
export function numbered(text: string, options: PageOptions = {}): TextPage & { total: number } {
  const { offset = 1, limit, form = CLAUDE_RAW, maxChars = READ_CHARS } = options;
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  const start = Math.max(1, offset);
  const end = Math.min(total, limit ? start - 1 + limit : total);
  const out: string[] = [];
  let size = 0;
  let last = start - 1;
  for (let i = start; i <= end; i++) {
    let l = lines[i - 1]!;
    if (l.length > LINE_CAP) l = l.slice(0, LINE_CAP) + ` [line cut at ${LINE_CAP} of ${l.length} chars]`;
    const row = form.numbered ? `${i}\t${l}` : l; // compact: the padding cost ~5% of a read
    if (size + row.length > maxChars && out.length) break;
    out.push(row);
    size += row.length + 1;
    last = i;
  }
  let body = out.join("\n");
  const partial = last < total && (!limit || options.unasked === true || last < end);
  const note = partial ? `PARTIAL view: lines ${start}-${last} of ${total}. Continue with ${form.startKey} ${last + 1}.` : "";
  if (note) body += `\n\n${note}`;
  return { body, partial, total, note, fittingLines: size - 1 <= maxChars ? out.length : 0 };
}

const CHUNK = 64 * 1024;

// Lines `offset`.. of a text file of any size, as numbered() gives them, read
// in chunks of 64 KB. The lines before the range are counted and dropped, a
// long line keeps only the part shown, and the read ends with the page: the
// rest of the file is not read, and nothing held grows with the file. `total`
// is the file's line count when the scan reached its end (`past`: the offset
// lies beyond it); a page cut before that says where to continue without it.
// `signal` stops a scan on its way to a far offset. (A limit below 1 is
// refused by the tools before a file is read: readFile, read_file.)
export async function lineRange(p: string, o: PageOptions & { signal?: AbortSignal } = {}): Promise<TextPage & { past?: boolean; stopped?: boolean; bytes: number }> {
  const start = Math.max(1, o.offset ?? 1);
  const end = o.limit ? start - 1 + o.limit : Infinity;
  const maxChars = o.maxChars ?? READ_CHARS;
  const form = o.form ?? CLAUDE_RAW;
  const out: string[] = [];
  let size = 0;
  let line = 1;   // the line being read
  let head = "";  // its first LINE_CAP characters, kept only inside the range
  let len = 0;    // its length so far
  let last = start - 1;
  let cut = false;
  // The line read is over: it joins the page unless the page is full. False ends the read.
  const close = () => {
    if (line >= start) {
      const l = len > LINE_CAP ? `${head} [line cut at ${LINE_CAP} of ${len} chars]` : head;
      const row = form.numbered ? `${line}\t${l}` : l;
      if (size + row.length > maxChars && out.length) return !(cut = true);
      out.push(row);
      size += row.length + 1;
      last = line;
    }
    line++;
    head = "";
    len = 0;
    return line <= end;
  };
  const fh = await open(ioOf(p), "r");
  let bytes = 0; // the file's size when the read began
  const buf = new Uint8Array(CHUNK);
  let pos = 0;
  let ended = false;
  let stopped = false;
  try {
    bytes = (await fh.stat()).size;
    let dec: TextDecoder | undefined;
    scan: for (;;) {
      if (o.signal?.aborted) { stopped = true; break; }
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      const chunk = buf.subarray(0, bytesRead);
      dec ??= new TextDecoder(textEncoding(chunk).encoding);
      const text = dec.decode(chunk, { stream: bytesRead > 0 });
      pos += bytesRead;
      for (let i = 0; i < text.length; ) {
        const nl = text.indexOf("\n", i);
        const to = nl < 0 ? text.length : nl;
        if (line >= start && head.length < LINE_CAP) head += text.slice(i, Math.min(to, i + LINE_CAP - head.length));
        len += to - i;
        if (nl < 0) break;
        if (!close()) {
          if (o.unasked && !cut) cut = nl + 1 < text.length || pos < bytes;
          break scan;
        }
        i = nl + 1;
      }
      if (!bytesRead) {
        // The end of the file: a last line without a line end is a line too.
        if (len) close();
        ended = true;
        break;
      }
    }
  } finally {
    await fh.close();
  }
  const total = ended ? line - 1 : undefined;
  let body = out.join("\n");
  // Cut by its size before the range's end, or at a limit the caller did not name: where to go on, without the line count a whole read would take.
  // The file's scale is said by bytes instead: how far into it the page ends.
  const share = bytes > 0 ? `, ending ${Math.min(99, Math.max(1, Math.round((pos / bytes) * 100)))}% into the file's ${bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`}` : "";
  const note = cut ? `PARTIAL view: lines ${start}-${last}${share}. Continue with ${form.startKey} ${last + 1}.` : "";
  if (note) body += `\n\n${note}`;
  return { body, partial: cut, note, total, past: total !== undefined && start > total, stopped, bytes: pos, fittingLines: size - 1 <= maxChars ? out.length : 0 };
}

// `large` (Claude Code's allow_large): a text read sized to the context left
// (ctx.room) instead of one page and the whole-file limit.
// `raw`: true for the file itself, never a reader's reading of it; false for a reading of a file that is read as
// it is when nothing is said (prose, an instruction file, one the session's prompts name); `aim`: what the caller wants from the file, for the
// reader; `form`: how the caller's family reads a file itself (the words a reading names it by).
export type ReadAsk = { offset?: number; limit?: number; unasked?: boolean; pages?: string; pdfFormat?: "text" | "image"; notebookJson?: boolean; large?: boolean; raw?: boolean; aim?: unknown; form?: RawForm };
export async function readFile(p: string, ctx: ToolContext, o: ReadAsk = {}): Promise<ReadResult> {
  // The file is held for the whole read: what is read is the file that was judged (hold).
  const h = await hold(p, ctx, "read");
  if ("refused" in h) return { content: h.refused, error: true };
  // A spilled output the storage retention removed is said to be that, not a file that never was.
  if (!h.existed) { h.close(); return { content: removedNote(p, ctx.spillDir) ?? notFound(p, ctx.cwd), error: true }; }
  try { return await readHeld(p, ctx, o); } finally { h.close(); }
}
async function readHeld(p: string, ctx: ToolContext, o: ReadAsk): Promise<ReadResult> {
  let st;
  // A spilled output the storage retention removed is said to be that, not a file that never was.
  try { st = statSync(ioOf(p)); } catch { return { content: removedNote(p, ctx.spillDir) ?? notFound(p, ctx.cwd), error: true }; }
  if (st.isDirectory()) return { content: `${p} is a directory. List it with the shell (ls).`, error: true };
  // A count of lines: one below 1 reads nothing, and an empty result with no reason reads as an empty file.
  if (o.limit !== undefined && o.limit < 1) return { content: `limit is the number of lines to read, 1 or more (it was ${o.limit}). Leave it out to read on from the offset.`, error: true };
  { const held = heldFile(p); if (held) return { content: held, error: true }; }
  // (Its kind by its name; its bytes from the file held.)
  const f = Bun.file(ioOf(p), { type: Bun.file(p).type });
  const ext = extname(p).toLowerCase();
  if (IMAGE.test(f.type)) {
    if (st.size > 20 * 1024 * 1024) return { content: `${p} is ${(st.size / 1048576).toFixed(0)} MB; resize it (e.g. magick) and read the copy.`, error: true };
    ctx.seen.set(p, st.mtimeMs);
    // Scaled to what Keel stores before it enters the history (src/engine/image-fit.ts).
    return { content: [{ type: "image", media_type: f.type, data: Buffer.from(await f.arrayBuffer()).toString("base64"), path: p }] };
  }
  if (ext === ".pdf") return readPdf(p, ctx, o);
  if (ext === ".ipynb" && !o.notebookJson) return readNotebook(p, ctx);
  if (BINARY.has(ext)) return { content: `${p} is a binary file (${ext}); read it with a script or tool for that format.`, error: true };
  // About four characters a token; a quarter of the room stays for the work after the read.
  const maxChars = o.large ? Math.floor((ctx.room ?? 0) * 0.75) * 4 : READ_CHARS;
  const range = Boolean(o.offset || o.limit);
  const firstLine = Math.max(1, o.offset ?? 1);
  if (o.large && !range && st.size > maxChars) {
    return { content: `${p} is ${(st.size / 1024).toFixed(0)} KB, more than the context left can take (about ${ctx.room ?? 0} tokens). Read a range with offset and limit, or search it.`, error: true };
  }
  if (!o.large && !range && st.size > WHOLE_FILE_BYTES) {
    const first = (o.form ?? CLAUDE_RAW).range(1, 50, p);
    return { content: `${p} is ${(st.size / 1024).toFixed(0)} KB, over the ${WHOLE_FILE_BYTES / 1024} KB whole-file limit. Try ${first}, or search it.`, error: true };
  }
  const options = { offset: o.offset, limit: o.limit, unasked: o.unasked, form: o.form, maxChars };
  let r: TextPage;
  if (range && st.size > WHOLE_FILE_BYTES) {
    // A range of a file too large to read whole: only the lines up to the page's end are read.
    const scanned = await lineRange(p, { ...options, signal: ctx.signal });
    if (scanned.stopped) return { content: `The read of ${p} was stopped before it reached line ${firstLine}.`, error: true };
    r = scanned;
  } else {
    const { text } = decodeText(new Uint8Array(await f.arrayBuffer()));
    if (!text) { ctx.seen.set(p, st.mtimeMs); return { content: `${p} exists but is empty.` }; }
    r = numbered(text, options);
  }
  if (r.total !== undefined && firstLine > r.total) {
    ctx.seen.set(p, st.mtimeMs);
    return { content: `${p} has ${r.total} lines; offset ${firstLine} is past the end.`, error: true };
  }
  if (o.large && range && (r.partial || r.body.length > maxChars)) {
    const advice = r.fittingLines ? `Try offset ${firstLine} and limit ${r.fittingLines}.` : "Even the first row exceeds that budget. Search for the text you need, or free some context.";
    return { content: `The requested lines of ${p} exceed the remaining read budget (about ${maxChars} characters, including line numbers). ${advice}`, error: true };
  }
  // (A read sized to the context left is a request for all of it: the file itself.)
  return textPage(p, ctx, st.mtimeMs, r, { raw: o.large ? true : o.raw, aim: o.aim, form: o.form, first: firstLine, total: r.total });
}

function pageRange(spec: string, count: number): [number, number] | string {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(spec);
  if (!m) return `pages must look like "3" or "1-5", not "${spec}".`;
  const a = Number(m[1]), b = Number(m[2] ?? m[1]);
  if (a < 1 || b < a) return `pages "${spec}" is not a range.`;
  if (a > count) return `The PDF has ${count} pages.`;
  if (b - a >= 20) return "Read at most 20 pages at a time.";
  return [a, Math.min(b, count)];
}

async function run(argv: string[]): Promise<{ out: string; err: string; code: number }> {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const { out, err, code } = await outputOf(p);
  return { out, err, code };
}

// A PDF: short ones whole as text (far cheaper than page images); a page
// range as images of those pages, for layout, figures and scans. Text longer than one read is paged by its lines.
async function readPdf(p: string, ctx: ToolContext, o: ReadAsk): Promise<ReadResult> {
  let pages = o.pages;
  const format = o.pdfFormat;
  const page = (text: string, head = ""): ReadResult => {
    const first = Math.max(1, o.offset ?? 1);
    const r = numbered(text, { offset: first, limit: o.unasked ? undefined : o.limit, form: { ...(o.form ?? CLAUDE_RAW), numbered: false } });
    return first > r.total ? { content: `The text of ${p} has ${r.total} lines; line ${first} is past the end.`, error: true } : { content: head + r.body };
  };
  if (!Bun.which("pdfinfo")) return { content: "Reading PDFs needs poppler-utils (pdfinfo, pdftotext, pdftoppm).", error: true };
  // (The programs are given the held file's own path, not its name.)
  const at = ioOf(p);
  const info = await run(["pdfinfo", at]);
  const count = Number(/Pages:\s+(\d+)/.exec(info.out)?.[1] ?? 0);
  ctx.seen.set(p, mtime(p));
  if (format && !pages && count <= 10) pages = `1-${Math.max(1, count)}`;
  if (format && pages?.endsWith("-")) pages += count;
  if (!pages) {
    if (count > 10) return { content: `${p} has ${count} pages. Read it in ranges with pages, e.g. "1-5" (at most 20 at a time).`, error: true };
    const t = await run(["pdftotext", "-layout", "-enc", "UTF-8", at, "-"]);
    if (t.code !== 0) return { content: `pdftotext failed: ${t.err.trim()}`, error: true };
    if (t.out.trim()) return page(t.out, `PDF, ${count} pages, as text:\n\n`);
    pages = `1-${Math.max(1, count)}`; // a scan: no text layer, so look at it
  }
  const r = pageRange(pages, count);
  if (typeof r === "string") return { content: r, error: true };
  if (format === "text") {
    const t = await run(["pdftotext", "-layout", "-enc", "UTF-8", "-f", String(r[0]), "-l", String(r[1]), at, "-"]);
    if (t.code !== 0) return { content: `pdftotext failed: ${t.err.trim()}`, error: true };
    return t.out.trim() ? page(t.out) : { content: "These pages contain no extractable text." };
  }
  if (!Bun.which("pdftoppm")) return { content: "pdftoppm is not installed (poppler-utils).", error: true };
  // (A folder of this call's own: its pages go into the result, and the program that draws them writes by name.)
  const dir = await mkdtemp(join(keptFolder(ctx.spillDir, "pdf"), "pages-"));
  try {
    const t = await run(["pdftoppm", "-png", "-r", "100", "-f", String(r[0]), "-l", String(r[1]), at, join(dir, "p")]);
    if (t.code !== 0) return { content: `pdftoppm failed: ${t.err.trim()}`, error: true };
    const files = (await readdir(dir)).filter((f) => f.endsWith(".png")).sort();
    const blocks: (TextBlock | ImageBlock)[] = [{ type: "text", text: `PDF ${p}, pages ${r[0]}-${r[1]} of ${count}:` }];
    for (const f of files) {
      const n = Number(/(\d+)\.png$/.exec(f)?.[1]);
      if (n < r[0] || n > r[1]) continue;
      blocks.push({ type: "image", media_type: "image/png", data: Buffer.from(await Bun.file(join(dir, f)).arrayBuffer()).toString("base64") });
    }
    return { content: blocks };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const srcText = (s: unknown) => (Array.isArray(s) ? s.join("") : String(s ?? ""));

async function readNotebook(p: string, ctx: ToolContext): Promise<ReadResult> {
  const st = statSync(ioOf(p));
  if (st.size > 100 * 1024 * 1024) return { content: `${p} is over 100 MB; read a slice of its cells with jq.`, error: true };
  let nb: any;
  try { nb = JSON.parse(await Bun.file(ioOf(p)).text()); } catch (e) { return { content: `${p} is not valid notebook JSON: ${(e as Error).message}`, error: true }; }
  ctx.seen.set(p, st.mtimeMs);
  const blocks: (TextBlock | ImageBlock)[] = [];
  let text = "";
  (nb.cells ?? []).forEach((c: any, i: number) => {
    const id = c.id ?? `cell-${i}`;
    text += `<cell id="${id}">${c.cell_type === "markdown" ? "<cell_type>markdown</cell_type>" : ""}${srcText(c.source)}</cell id="${id}">\n`;
    for (const o of c.outputs ?? []) {
      if (o.text) text += srcText(o.text) + "\n";
      else if (o.data?.["text/plain"]) text += srcText(o.data["text/plain"]) + "\n";
      else if (o.ename) text += `${o.ename}: ${o.evalue}\n`;
      if (o.data?.["image/png"]) {
        // (A cell's second image has no text before it: an empty text block is refused by the Anthropic wire.)
        if (text) blocks.push({ type: "text", text });
        text = "";
        blocks.push({ type: "image", media_type: "image/png", data: String(o.data["image/png"]).replace(/\s/g, "") });
      }
    }
  });
  if (text) blocks.push({ type: "text", text });
  const size = blocks.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0);
  if (size > WHOLE_FILE_BYTES) return { content: `The notebook's cells come to ${(size / 1024).toFixed(0)} KB; read a slice with jq '.cells[0:10]'.`, error: true };
  return { content: blocks.length === 1 && blocks[0]!.type === "text" ? (blocks[0] as TextBlock).text : blocks };
}

// Overwriting a whole file the model has not seen loses work it does not know
// about: the first try shows the file and marks it seen, so the next applies.
export async function guardOverwrite(p: string, ctx: ToolContext): Promise<string | null> {
  const m = await mtimeOf(p);
  if (m === -1) return await heldWriteOf(p) ?? null;
  { const held = await heldWriteOf(p); if (held) return held; }
  // (Read through a reader only: the session has a reading of it, not its text.)
  const reading = !!knownOf(ctx, p);
  const seen = ctx.seen.get(p);
  if (seen === undefined) {
    ctx.seen.set(p, m);
    const why = `${p} exists and ${reading ? "you have only a compiled reading of it, not its text" : "was not read in this session"}.`;
    const next = "To replace it whole, send the same Write again now. To keep what it holds, Read it first, or use Edit to change part of it.";
    if (secretFile(ctx, p)) return `${why} ${UNSHOWN} ${next}`;
    let head = "";
    const h = await hold(p, ctx, "read");
    if ("refused" in h) return h.refused;
    // (Its start only, and never a read that holds the loop: the file is a session's to name.)
    try {
      const fh = await open(h.io, "r");
      try { const buf = Buffer.alloc(8192); const { bytesRead } = await fh.read(buf, 0, buf.length, 0); head = buf.subarray(0, bytesRead).toString("utf8").slice(0, 2000); } finally { await fh.close(); }
    } catch {} finally { h.close(); }
    return `${why} Its start is below. ${next}\n\n${head}`;
  }
  if (seen !== m) return `${p} changed on disk since it was read. Read it again before replacing it, or use Edit to change part of it.`;
  return null;
}

// After a change of part of a file: a file the session had not read, or that something else changed since it was read,
// is not read by it, so a write of the whole is still held (guardOverwrite). `seen`, `m`: what the session knew of the
// file, and the time it had, before the change.
export function stillUnseen(p: string, ctx: Pick<ToolContext, "seen">, seen: number | undefined, m: number) {
  if (seen === undefined) ctx.seen.delete(p);
  else if (seen !== m) ctx.seen.set(p, seen);
}

// Writes a file (within changing(), when what is written follows from what was read). It answers with words when the write was refused (the tool gives them to the model as its result).
export async function writeFile(p: string, content: string, ctx: ToolContext, createOnly = false): Promise<string | undefined> {
  { const held = await heldWriteOf(p); if (held) throw new Error(held); }
  // The file is held while it is written: made in its folder and nowhere else when it is new, the same file when
  // it is there (hold).
  const h = await hold(p, ctx, "write");
  if ("refused" in h) return h.refused;
  // (A call stopped while its file was held writes nothing.)
  if (ctx.signal?.aborted) { h.close(); return `${p} was not written: the call was stopped.`; }
  try {
    if (createOnly && h.existed) return `${p} already exists. Give the text to replace.`;
    const record = ctx.instructionEdit?.(p);
    // The same held file, not a second lookup of the path. Never make a write depend on this optional detail.
    const before = record ? (h.existed ? await Bun.file(h.io).text().catch(() => undefined) : "") : undefined;
    if (ctx.signal?.aborted) return `${p} was not written: the call was stopped.`;
    const no = await writeHeld(h, content);
    if (no) return no;
    if (before !== undefined) record?.(before, content);
  } finally { h.close(); }
  ctx.seen.set(p, await mtimeOf(p));
  return undefined;
}

// Writes a held file through one descriptor, after its number of names is read on that descriptor: a file that has
// gained or lost a name since it was held (a hard link made meanwhile) is not written, since the write would land
// under a name nobody judged. Words when it was refused. The file stays the same file, its mode with it. The new
// bytes go over the old ones and the end is cut last, so a write that fails part-way (a full disk) puts back what it
// wrote over, in room the file still has.
export async function writeHeld(h: Held, content: string | Uint8Array): Promise<string | undefined> {
  const made = h.io === h.path && !h.existed;
  const fh = await open(h.io, made ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW : constants.O_WRONLY);
  try {
    const st = await fh.stat();
    if (st.nlink !== (made ? 1 : h.links)) return moved(h.path, "the number of names it has changed (a hard link was made or removed)").refused;
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    // (A file that can be written and not read is written with nothing to put back.)
    const old = st.size ? await Bun.file(h.io).slice(0, Math.min(st.size, bytes.length)).bytes().catch(() => undefined) : new Uint8Array();
    try { await writeOver(fh, bytes); await fh.truncate(bytes.length); } catch (e) {
      if (old) try { await writeOver(fh, old); await fh.truncate(st.size); } catch {}
      throw e;
    }
  } finally { await fh.close(); }
  return undefined;
}

async function writeOver(fh: FileHandle, bytes: Uint8Array) {
  for (let at = 0; at < bytes.length; ) at += (await fh.write(bytes, at, bytes.length - at, at)).bytesWritten;
}

// ---- exact-string edits ----------------------------------------------------

const CURLY: Record<string, string> = { "‘": "'", "’": "'", "“": '"', "”": '"' };
const straighten = (s: string) => s.replace(/[‘’“”]/g, (c) => CURLY[c]!);

// Where `want` stands in `hay`, two texts or two lists of lines. Each item of `hay` is looked at once, however much of
// it repeats: after one that differs, the search goes on from the longest start of `want` that what came before ends
// with (`back`: that, for each length matched). `overlap`: also those that share items with the one before.
function places(hay: ArrayLike<string>, want: ArrayLike<string>, overlap: boolean): number[] {
  const at: number[] = [], back = [0];
  for (let i = 1, k = 0; i < want.length; i++) {
    while (k && want[i] !== want[k]) k = back[k - 1]!;
    back.push(want[i] === want[k] ? ++k : 0);
  }
  for (let i = 0, k = 0; i < hay.length; i++) {
    while (k && hay[i] !== want[k]) k = back[k - 1]!;
    if (hay[i] === want[k]) k++;
    if (k < want.length) continue;
    at.push(i + 1 - k);
    k = overlap ? back[k - 1]! : 0;
  }
  return at;
}

function count(hay: string, needle: string): number[] {
  const at: number[] = [];
  if (!needle) return at;
  // (indexOf compares a long text anew at every place that starts like it.)
  if (needle.length > 1000) return places(hay, needle, false);
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) at.push(i);
  return at;
}

// Straight quotes of the new text written the way the file writes them.
function curlLike(s: string, sample: string): string {
  const dq = /[“”]/.test(sample), sq = /[‘’]/.test(sample);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!, prev = s[i - 1] ?? " ";
    const opening = /[\s([{<\u2014-]/.test(prev);
    if (c === '"' && dq) out += opening ? "“" : "”";
    else if (c === "'" && sq) out += /\w/.test(prev) && /\w/.test(s[i + 1] ?? "") ? "’" : opening ? "‘" : "’";
    else out += c;
  }
  return out;
}

export type EditResult = { text: string; count: number; note?: string } | { error: string };

// Replace old with new in text. The exact text wins; then the same text
// with CRLF line ends; then a match that differs only in curly quotes, whose
// new text takes the file's quote style. `secret`: the file holds credentials, and a miss shows none of it.
export function applyEdit(text: string, oldS: string, newS: string, all = false, secret = false): EditResult {
  if (oldS === newS) return { error: "old_string and new_string are the same; nothing to change." };
  if (oldS === "") return { error: "old_string is empty. To create or replace a whole file use the write tool." };
  const crlf = text.includes("\r\n") && !oldS.includes("\r\n");
  const o = crlf ? oldS.replace(/\n/g, "\r\n") : oldS;
  // The new text takes the file's line ends whichever it came with.
  const n = crlf ? newS.replace(/\r?\n/g, "\r\n") : newS;
  let hits = count(text, o);
  let repl = (_at: number) => n;
  let note: string | undefined;
  if (!hits.length) {
    const flat = straighten(text);
    hits = count(flat, straighten(o));
    if (hits.length) {
      repl = (at) => curlLike(n, text.slice(at, at + o.length));
      note = "matched with the file's curly quotes";
    }
  }
  if (!hits.length) {
    // Codex's patch matcher tolerates trailing whitespace on each line; a
    // single such match is safe to take.
    const loose = looseMatch(text, o);
    if (loose) return splice(text, [loose.at], loose.len, () => n, "matched ignoring trailing whitespace");
    return { error: `old_string was not found in the file.${secret ? ` ${UNSHOWN} Read it first and copy the text exactly.` : nearMiss(text, o)}` };
  }
  if (hits.length > 1 && !all) {
    const lines = hits.slice(0, 5).map((at) => text.slice(0, at).split("\n").length);
    return { error: `old_string matches ${hits.length} places (lines ${lines.join(", ")}${hits.length > 5 ? ", ..." : ""}). Add surrounding lines to pick one, or set replace_all.` };
  }
  return splice(text, hits, o.length, repl, note);
}

function splice(text: string, hits: number[], len: number, repl: (at: number) => string, note?: string): EditResult {
  let out = "";
  let last = 0;
  for (const at of hits) {
    out += text.slice(last, at) + repl(at);
    last = at + len;
  }
  return { text: out + text.slice(last), count: hits.length, note };
}

const lineStarts = (text: string) => {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
};

// The one place where old matches line by line once trailing whitespace is
// ignored, as a character range of the file; null when none or several.
function looseMatch(text: string, old: string): { at: number; len: number } | null {
  const want = old.split("\n").map((l) => l.trimEnd());
  if (want.length && want[want.length - 1] === "" && old.endsWith("\n")) want.pop();
  if (!want.some((l) => l.trim())) return null;
  const lines = text.split("\n").map((l) => l.trimEnd());
  const [found, more] = places(lines, want, true);
  if (found === undefined || more !== undefined) return null;
  const starts = lineStarts(text);
  const end = found + want.length;
  const stop = end < starts.length ? starts[end]! - (old.endsWith("\n") ? 0 : 1) : text.length;
  return { at: starts[found]!, len: stop - starts[found]! };
}

// Where old_string almost matches: the window of the file that shares the
// most lines with it and the first line that differs, so the model can fix
// its text without reading the file again. A line the file has in more places than a long old_string can be compared
// at tells nothing of where it is, and has no vote.
const VOTES = 200_000;
export function nearMiss(text: string, old: string): string {
  const want = old.split("\n");
  const lines = text.split("\n");
  const at = new Map<string, number[]>();
  lines.forEach((l, i) => { const k = l.trim(); if (k) (at.get(k) ?? at.set(k, []).get(k)!).push(i); });
  const votes = new Map<number, number>();
  const most = Math.max(20, VOTES / want.length);
  want.forEach((l, k) => { const on = at.get(l.trim()) ?? []; if (on.length <= most) for (const i of on) votes.set(i - k, (votes.get(i - k) ?? 0) + 1); });
  let best = -1, score = 0;
  for (const [s, v] of votes) if (v > score || (v === score && s < best)) { best = s; score = v; }
  if (best >= 0) score = want.filter((l, k) => l.trim() && lines[best + k]?.trim() === l.trim()).length;
  if (best < 0 || score < Math.max(1, Math.ceil(want.length / 2))) {
    return " No part of the file is close to it. Read the file again and copy the text exactly, including indentation.";
  }
  let differ = 0, first = -1;
  for (let k = 0; k < want.length; k++) if (lines[best + k] !== want[k]) { differ++; if (first < 0) first = k; }
  const show = (s: string | undefined) => JSON.stringify((s ?? "<end of file>").slice(0, 200));
  const why = first >= 0 && lines[best + first]?.trim() === want[first]!.trim() ? " (only whitespace differs)" : "";
  return ` The closest text is lines ${best + 1}-${best + want.length} of the file, where ${differ} of ${want.length} lines differ. ` +
    `First difference, file line ${best + first + 1}${why}:\n  file:       ${show(lines[best + first])}\n  old_string: ${show(want[first])}`;
}

// What an edit leaves for its card in the transcript (ToolOutput.shown): the
// line of the file the replaced text began at, so the diff there is numbered
// as the file is. Nothing when the text was matched another way than as written.
export function editShown(before: string, oldS: string): { line: number } | undefined {
  const at = oldS ? before.indexOf(oldS) : -1;
  return at < 0 ? undefined : { line: before.slice(0, at).split("\n").length };
}

// `form`: how the caller's family reads a file itself, for an edit refused over lines it has only a reading of.
type Edited = { ok: string; before: string; after: string } | { error: string };
export const editFile = (p: string, oldS: string, newS: string, all: boolean, ctx: ToolContext, form: RawForm = CLAUDE_RAW): Promise<Edited> =>
  changing([p], ctx.signal, () => editAlone(p, oldS, newS, all, ctx, form));
async function editAlone(p: string, oldS: string, newS: string, all: boolean, ctx: ToolContext, form: RawForm): Promise<Edited> {
  const m = mtime(p);
  if (m === -1) return { error: notFound(p, ctx.cwd) };
  { const held = heldWrite(p); if (held) return { error: held }; }
  const h = await hold(p, ctx, "read");
  if ("refused" in h) return { error: h.refused };
  if (!h.existed) { h.close(); return { error: notFound(p, ctx.cwd) }; }
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await Bun.file(h.io).arrayBuffer()); } finally { h.close(); }
  if (!isUtf8(bytes)) return { error: `${p} is not valid UTF-8; change it with a shell command that keeps its encoding.` };
  // A UTF-8 byte-order mark stays (the decoder drops it from the text).
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const before = new TextDecoder().decode(bytes);
  const r = applyEdit(before, oldS, newS, all, secretFile(ctx, p));
  if ("error" in r) return r;
  // A file read through a reader: only the lines the reading showed as they are, or read since, are changed (refused, and applied when this same edit is sent again).
  { const no = editGuard(ctx, p, m, before, r.text, `${all ? 1 : 0}\0${oldS}\0${newS}`, form); if (no) return { error: no }; }
  const seen = ctx.seen.get(p);
  { const no = await writeFile(p, bom ? `\uFEFF${r.text}` : r.text, ctx); if (no) return { error: no }; }
  stillUnseen(p, ctx, seen, m);
  edited(ctx, p, before, r.text, await mtimeOf(p));
  const notes = [r.note, seen === undefined ? undefined : seen !== m ? "the file had other changes since it was read; read it again before edits that depend on them" : undefined].filter(Boolean);
  return { ok: notes.length ? ` (${notes.join("; ")})` : "", before, after: r.text };
}

function isUtf8(b: Uint8Array): boolean {
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; }
}

// ---- search ----------------------------------------------------------------

// A folder to search that is not there (a guessed tests/ folder, a removed worktree) or is a
// file is answered with where to look instead. Bun's scan throws on both, and on a folder it
// cannot read part-way: the files found until then are returned with what stopped the search.
// The scan examines at most GLOB_SCAN_MAX matches. Reaching that is not the same as
// having more matches than are shown (`truncated`): matches were never looked at, so
// some may be missing and the newest of all may not be among them. `ceiling` says so.
export const GLOB_SCAN_MAX = 20_000;
// A search of names by pattern, for each family's tool: in the folder `path` names, else the session's own.
// A pattern that starts at a folder of its own (an absolute one, one with `..`) is searched for from that folder,
// which the gate judged with the call (src/safety/policy.ts readPaths).
export async function globCall(pattern: string, path: string | undefined, ctx: ToolContext, cap: number) {
  const root = path ? abs(path, ctx) : ctx.cwd;
  const from = globStart(pattern, root);
  if (isAbsolute(pattern) || from.lead.split("/").includes("..")) {
    if (from.rest) return globFiles(from.rest, from.base, ctx.cwd, cap, ctx);
    // No wildcard: the one file it names, if it is there.
    const h = await hold(from.base, ctx, "read");
    if ("refused" in h) return { error: h.refused };
    try { return { files: h.existed && (await stat(h.io)).isFile() ? [from.base] : [], truncated: false }; } finally { h.close(); }
  }
  // (The session's own folder when no path is given: held as itself.)
  return globFiles(pattern, root, ctx.cwd, cap, path ? ctx : { judged: [realOf(root)] });
}
// Whether a file found in a searched folder is left out: it is in a node_modules or .git below that folder which the
// pattern does not name. `below`: its path from the folder on, with the slash. A folder the call names is searched.
export function unnamed(pattern: string): (below: string) => boolean {
  const named = pattern.split(/[/{},]/), out = ["node_modules", ".git"].filter((d) => !named.includes(d)).map((d) => `/${d}/`);
  return (below) => out.some((d) => below.includes(d));
}
// The fixed folders before a pattern's first wildcard, where they are, and the pattern from there on.
export const WILD = /[*?[{]/;
export function globStart(pattern: string, cwd: string): { lead: string; base: string; rest: string } {
  const segs = pattern.split("/"), wild = segs.findIndex((s) => WILD.test(s)), at = wild < 0 ? segs.length : wild;
  const lead = segs.slice(0, at).join("/") || (at ? "/" : ".");
  return { lead, base: realOf(atCwd(cwd, lead)), rest: segs.slice(at).join("/") };
}

// `ctx`: the call's context. The folder is held and scanned from its handle (hold): a folder that became a link
// between the gate's look and the scan is not listed.
export async function globFiles(pattern: string, root: string, cwd: string, cap = 100, ctx?: HoldContext): Promise<{ files: string[]; truncated: boolean; stopped?: string; ceiling?: string } | { error: string }> {
  const h = ctx ? await hold(root, ctx, "read") : undefined;
  if (h && "refused" in h) return { error: h.refused };
  try { return await globHeld(pattern, root, h?.io ?? root, cwd, cap); } finally { h?.close(); }
}
async function globHeld(pattern: string, root: string, at: string, cwd: string, cap: number): Promise<{ files: string[]; truncated: boolean; stopped?: string; ceiling?: string } | { error: string }> {
  let st;
  try { st = statSync(at); } catch { return { error: notFound(root, cwd, "Directory") }; }
  if (!st.isDirectory()) return { error: `${root} is a file, not a directory. Search in ${dirname(root)}.` };
  const files: { p: string; m: number; at: string }[] = [];
  let stopped: string | undefined;
  let ceiling: string | undefined;
  const skip = unnamed(pattern);
  try {
    for await (const found of new Bun.Glob(pattern).scan({ cwd: at, absolute: true, onlyFiles: true, dot: true })) {
      // (Scanned from the folder's handle: named as the folder's own path.)
      // A `..` or a second root further into the pattern can leave the folder: what is found there has no name here.
      if (at !== "/" && !found.startsWith(at + "/")) { stopped = `Matches outside ${root} were left out: give the folder to search as the path.`; continue; }
      const f = at === root ? found : (root === "/" ? "" : root) + found.slice(at.length);
      if (skip(found.slice(at === "/" ? 0 : at.length))) continue;
      // One match past the ceiling proves the scan was cut, not that it ended exactly there.
      if (files.length >= GLOB_SCAN_MAX) {
        ceiling = `The scan stopped after ${GLOB_SCAN_MAX} matches, before it had examined them all: files that match may be missing here, and newest first holds only among the ${GLOB_SCAN_MAX} examined. Use a narrower path or pattern.`;
        break;
      }
      files.push({ p: f, m: 0, at: found });
    }
  } catch (e) {
    stopped = `${stopped ? stopped + " " : ""}The search stopped before it covered every folder, so this list is incomplete: ${(e as Error).message}`;
  }
  // Their times come from the pool, not the loop, and within a limit: a file on a mount that stopped answering
  // after it was listed holds a stat, and it must hold neither the loop nor the call.
  const late = await mtimes(files.map((f) => f.at));
  files.forEach((f, i) => { f.m = late.times[i] ?? -1; });
  if (late.stalled) stopped = `${stopped ? stopped + " " : ""}${late.stalled}`;
  files.sort((a, b) => b.m - a.m);
  // A match reached through a folder that is a link (a literal part of the pattern that became one) is not in
  // this folder: it is left out. (Asked under where the folder is: its own name may go through a link.)
  const real = realOf(root);
  const within = files.filter((f) => canonical(dirname(real + f.p.slice(root.length))));
  return { files: within.slice(0, cap).map((f) => f.p), truncated: within.length > cap, stopped, ceiling };
}

export type RgOpts = {
  pattern: string; path?: string; glob?: string; type?: string; mode?: "content" | "files_with_matches" | "count";
  ignoreCase?: boolean; lineNumbers?: boolean; before?: number; after?: number; context?: number; multiline?: boolean;
  fixed?: boolean; noIgnore?: boolean; perFile?: number; exclude?: string; headLimit?: number; offset?: number;
};

// The credential a path is or is in: the gate's answer (with Keel's own folders), else the home's stores and the names alone.
const credentialOf = (ctx: Pick<ToolContext, "credential">) => ctx.credential ?? ((p: string) => credentialAt(p, placesOf(homeOf())) ?? credentialAt(realOf(p), placesOf(realOf(homeOf()))));
// Whether a file an edit names holds credentials. An edit is not judged as a read, so nothing it answers shows the
// file's text: that is asked for by a Read, which the gate refuses to an agent and asks the owner about.
export const secretFile = (ctx: Pick<ToolContext, "credential">, p: string): boolean => !!credentialOf(ctx)(p);
export const UNSHOWN = "It holds credentials, so none of its text is shown here.";
// The credential a path found inside a searched folder is or is in. What is inside a credential the call names by itself is not one here: the
// gate asked the owner for that path, and the vault was given its values.
export function credentialFor(ctx: Pick<ToolContext, "credential" | "judged">): (path: string) => { what: string } | null {
  const of = credentialOf(ctx);
  const asked = (ctx.judged ?? []).filter((j) => of(j));
  return (p) => (asked.some((j) => contains(j, p)) ? null : of(p));
}
// A search's note of the files it left out because they hold credentials.
export const leftOut = (names: string[]) => names.length ? `\n[Left out ${names.length} file${names.length === 1 ? "" : "s"} that hold${names.length === 1 ? "s" : ""} credentials: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. A search of a folder does not read them; name one as the path to ask the owner.]` : "";

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// What ripgrep prints after the last match it shows of a folder's file that has a NUL byte further on.
const STOPPED = /^(.+): WARNING: stopped searching binary file after match \(/;

// What a search prints, taken as it comes: a pattern that matches most lines of a big log prints far more than the
// page the call answers with, and all of it held and gone through at the end stopped the daemon. A folder's lines each
// have a NUL after their path (a list of files: only that). The files are in path order, a file's own lines and
// separators kept together: ripgrep searches on several threads and prints a file when it is done with it, so its own
// order differs from run to run, and the pages of a search are cut from separate runs. `need`: the lines up to the
// page's end. Of a file no more than that many are kept, only counted, and none of a file the files before it already
// fill the page without. `kept` is asked once for each file.
function pageLines(mode: "content" | "files_with_matches" | "count", folder: boolean, need: number, kept: (path: string) => boolean, rel: (path: string) => string) {
  type File = { path: string; lines: string[]; n: number };
  const files = new Map<string, File | null>(); // null: left out
  const list = folder && mode === "files_with_matches";
  let last: File | null | undefined, gap = false, gaps = false, held = 0, matches = 0;
  const fileAt = (path: string) => {
    let f = files.get(path);
    if (f === undefined) files.set(path, (f = !folder || kept(path) ? { path, lines: [], n: 0 } : null));
    return f;
  };
  const push = (f: File, l: string) => { if (f.n++ < need) { f.lines.push(l); held++; } };
  const inOrder = () => [...files.values()].filter((f) => !!f).sort((a, b) => byText(a.path, b.path));
  const line = (l: string) => {
    if (!folder) { push(fileAt("")!, rel(l)); matches += Number(l) || 0; return; }
    if (list) { const path = l.replace(/^\n/, ""), f = path && fileAt(path); if (f) push(f, rel(path)); return; }
    const cut = l.indexOf("\0");
    if (cut < 0) {
      if (l === "--") gap = gaps = true;
      const at = STOPPED.exec(l)?.[1];
      if (at && fileAt(at)) halted.push(at);
      return;
    }
    const path = l.slice(0, cut), rest = l.slice(cut + 1), f = fileAt(path);
    if (f) {
      if (gap && last === f) push(f, "--");
      // (As rg prints it without the NUL: a match's line number is followed by `:`, a context line's by `-`.)
      push(f, `${rel(path)}${mode === "content" && /^\d+-/.test(rest) ? "-" : ":"}${rest}`);
      if (mode === "count") matches += Number(rest) || 0;
    }
    gap = false; last = f;
  };
  let tail = "", any = false;
  const halted: string[] = []; // the files ripgrep stopped reading at a NUL byte, after a match
  return {
    halted,
    add(text: string) {
      any ||= !!text;
      const rows = (tail + text).split(list ? "\0" : "\n");
      tail = rows.pop()!;
      for (const l of rows) line(l);
      if (held <= 4 * need + files.size + 10_000) return;
      let before = 0;
      for (const f of inOrder()) {
        if (before >= need) { held -= f.lines.length; f.lines = []; }
        before += f.n;
      }
    },
    any: () => any,
    end() {
      if (tail) line(tail);
      const lines: string[] = [];
      let total = 0;
      for (const f of inOrder()) {
        if (gaps && total) { if (lines.length === total) lines.push("--"); total++; }
        if (lines.length === total) for (const l of f.lines) lines.push(l);
        total += f.n;
      }
      return { lines, total, matches };
    },
  };
}

// A child's output handed on in small steps, with the loop let go between them: a pipe can give all that came
// meanwhile as one chunk.
async function pumpSteps(pipe: ReadableStream<Uint8Array>, onText: (t: string) => void) {
  const STEP = 16 * 1024, dec = new TextDecoder();
  let since = performance.now();
  for await (const c of chunks(pipe)) for (let i = 0; i < c.length; i += STEP) {
    onText(dec.decode(c.subarray(i, i + STEP), { stream: true }));
    if (performance.now() - since > 10) { await new Promise<void>((r) => setImmediate(r)); since = performance.now(); }
  }
  onText(dec.decode());
}

// A bad glob in an ignore file: ripgrep skips that glob and searches on. (ripgrep 13 prints no `rg: ` before a message.)
const IGNORE_FILE = /: line \d+: error parsing glob /;
// Whether what was printed beside exit 1 is ripgrep's own. A sandbox that could not start it ends with 1 too,
// which is ripgrep's "no match".
const fromRg = (err: string) => err.split("\n").some((l) => l.startsWith("rg: ") || IGNORE_FILE.test(l));

// What ripgrep said went wrong: the paths inside the searched folder it could not read, and whether it said
// anything else (a bad pattern, the target itself, a message not known here).
function troubleIn(err: string, target: string): { unread: string[]; other: boolean } {
  const unread = new Set<string>();
  let other = false;
  const root = target.endsWith("/") ? target : target + "/";
  for (const l of err.split("\n")) {
    if (!l.trim() || IGNORE_FILE.test(l)) continue;
    const path = /^(?:rg: )?(\/.*): [^:]+ \(os error \d+\)$/.exec(l)?.[1];
    if (path?.startsWith(root)) unread.add(path);
    else other = true;
  }
  return { unread: [...unread].sort(byText), other };
}
const unreadNote = (names: string[], other: boolean) =>
  (names.length ? `\n[${names.length} path${names.length === 1 ? "" : "s"} could not be read, so matches there are missing: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}]` : "") +
  (other ? "\n[ripgrep reported an error part-way, so matches may be missing.]" : "");

const haltedNote = (names: string[]) => names.length ? `\n[${names.length} file${names.length === 1 ? " has" : "s have"} a NUL byte and ${names.length === 1 ? "was" : "were"} searched only up to it, so matches after it are missing: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. grep -a in the shell shows them.]` : "";

const ignoredNote = (names: string[]) => names.length ? `\n[${names.length === 1 ? "1 file that matches is not shown, because an ignore file leaves it out" : `${names.length} files that match are not shown, because ignore files leave them out`}: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. Name one as the path to search it.]` : "";

export async function ripgrep(o: RgOpts, ctx: ToolContext): Promise<{ text: string; error?: boolean }> {
  const args = ["rg", "--color=never", "--max-columns=500", "--max-columns-preview", "--hidden"];
  const mode = o.mode ?? "files_with_matches";
  if (mode === "files_with_matches") args.push("-l");
  // (Without --text a file with a NUL byte anywhere in it is left out of the counts, its matches before the byte too.)
  else if (mode === "count") args.push("-c", "--text");
  else {
    args.push(o.lineNumbers === false ? "-N" : "-n");
    if (o.context) args.push("-C", String(o.context));
    if (o.before) args.push("-B", String(o.before));
    if (o.after) args.push("-A", String(o.after));
  }
  if (o.ignoreCase) args.push("-i");
  if (o.multiline) args.push("-U", "--multiline-dotall");
  if (o.fixed) args.push("-F");
  if (o.noIgnore) args.push("--no-ignore");
  if (o.perFile) args.push("--max-count", String(o.perFile));
  const globs = (o.glob ?? "").split(/[\s,]+(?![^{]*})/).filter(Boolean);
  for (const g of globs) args.push("--glob", g);
  if (o.type) args.push("--type", o.type);
  const here = realOf(ctx.cwd), target = o.path ? abs(o.path, ctx) : here;
  // A folder is searched without what holds credentials in it: the home's stores are not walked (after the
  // model's own globs, so they win), and a file a credential by its name is left out of what is shown. Each path
  // is printed with a NUL after it, so it is read whole whatever its name holds.
  let folder = false;
  try { folder = statSync(target).isDirectory(); } catch {}
  const credential = credentialFor(ctx);
  const never = ["--glob=!.git"];
  if (folder) {
    args.push("--null");
    for (const s of storesUnder(target, realOf(homeOf()))) never.push(`--glob=!**/${s.slice(target.length + 1).replace(/[\\*?[\]{}!]/g, "\\$&")}`);
  }
  args.push(...never, "--", o.pattern, target);
  // (ripgrep reads a glob with a slash in it from the folder it runs in: the searched one.)
  const start = (argv: string[]) => {
    const p = Bun.spawn(ctx.wrapSpawn ? ctx.wrapSpawn(argv) : argv, { cwd: folder && globs.length ? target : ctx.cwd, stdout: "pipe", stderr: "pipe", signal: ctx.signal });
    return { p, ended: outputOf({ exited: p.exited, stderr: p.stderr, kill: (s) => p.kill(s) }) };
  };
  // A glob that names files makes ripgrep search those the ignore files leave out as well, so the files a search
  // without it would read are asked for first, and only those are shown. The others that match are named in a note.
  let open: Set<string> | undefined;
  if (folder && !o.noIgnore && globs.some((g) => !g.startsWith("!"))) {
    const { p, ended } = start(["rg", "--files", "--hidden", "--null", ...never, "--", target]);
    const names = open = new Set<string>();
    let tail = "";
    const [{ err, code }] = await Promise.all([ended, pumpSteps(p.stdout, (t) => { const rows = (tail + t).split("\0"); tail = rows.pop()!; for (const f of rows) names.add(f); })]);
    if (code !== 0 && code !== 1 && code !== 2) return { text: `ripgrep refused the search: ${err.trim() || `exit ${code}`}`, error: true };
  }
  const { p: proc, ended } = start(args);
  const rel = (l: string) => (l.startsWith(here + "/") ? l.slice(here.length + 1) : l);
  const skipped = new Set<string>();
  const clear = (path: string) => { if (!credential(path)) return true; skipped.add(rel(path)); return false; };
  const ignored: string[] = [];
  const kept = (path: string) => { if (!open || open.has(path)) return clear(path); ignored.push(rel(path)); return false; };
  const offset = o.offset ?? 0, limit = o.headLimit ?? 250;
  const page = pageLines(mode, folder, o.exclude ? 100_000 : Math.max(0, offset + limit), kept, rel);
  const [{ err, code }] = await Promise.all([ended, pumpSteps(proc.stdout, (t) => page.add(t))]);
  // Exit 2 is any error, one unreadable file among thousands included: what was searched still counts.
  const { unread, other } = code === 2 ? troubleIn(err, target) : { unread: [], other: false };
  const ran = code === 0 || (code === 1 && (!err.trim() || fromRg(err))) || (code === 2 && !!(page.any() || (err.trim() && !other)));
  if (!ran) return { text: `ripgrep refused the search: ${err.trim() || `exit ${code}`}`, error: true };
  let { lines, total: found, matches } = page.end();
  const note = haltedNote(page.halted.map(rel).sort(byText)) + unreadNote(unread.filter(clear).map(rel), other) + ignoredNote(ignored.sort(byText)) + leftOut([...skipped].sort(byText));
  // (The lines the pattern leaves out go before the rest is counted and paged, and never a note of the search's own.)
  if (o.exclude && lines.length) {
    const left = await withoutLines(lines, o.exclude, ctx);
    if (typeof left === "string") return { text: left, error: true };
    if (mode === "count") matches -= lines.reduce((n, l) => n + countOn(l), 0) - left.reduce((n, l) => n + countOn(l), 0);
    found -= lines.length - left.length;
    lines = left;
  }
  if (!found) return { text: (mode === "count" ? "No matches. Total: 0" : "No matches found.") + note };
  let total = "";
  if (mode === "count") total = `\nTotal: ${matches} matches in ${found} files`;
  if (offset && offset >= found) return { text: "No entries at this offset." + note };
  const more = found - offset - limit;
  lines = lines.slice(offset, offset + limit);
  // (Without line numbers a blank line that matched prints nothing to see.)
  const shown = !lines.length || lines.some((l) => l.trim()) ? lines.join("\n") : `[${lines.length} matching line${lines.length === 1 ? "" : "s, all"} blank]`;
  return { text: shown + (more > 0 ? `\n[${more} more; continue with offset ${offset + limit}]` : "") + total + note };
}
const countOn = (l: string) => Number(l.slice(l.lastIndexOf(":") + 1)) || 0;

// The lines of a result that a pattern of the model's does not match, or why it is no pattern. ripgrep tells them
// apart, not this process: its time grows with the text alone, whatever the pattern is, and a stop ends it.
async function withoutLines(lines: string[], pattern: string, ctx: ToolContext): Promise<string[] | string> {
  const argv = ["rg", "--color=never", "--no-filename", "--no-line-number", "--text", "-v", "-e", pattern, "--", "-"];
  const { out, err, code } = await outputOf(Bun.spawn(ctx.wrapSpawn ? ctx.wrapSpawn(argv) : argv, { cwd: ctx.cwd, stdin: new Blob([lines.join("\n")]), stdout: "pipe", stderr: "pipe", signal: ctx.signal }));
  if (code === 1 && !err.trim()) return [];
  if (code !== 0) return `ripgrep refused the pattern of lines to exclude: ${err.trim() || `exit ${code}`}`;
  return out.replace(/\n$/, "").split("\n");
}
