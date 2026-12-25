// The shell every family's command tool runs on: a per-session working
// directory that follows `cd` (inside the workspace only), merged
// stdout/stderr, and the move to the background when a foreground command
// outlives its timeout instead of killing it.
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { slotRefusal, startHeld, takeFor, waitedLine } from "./heavy.ts";
import { backgrounded, moveToBackground, steerDue, stopJob, takeUnread, UNREAD_CAP, waitJob, type Handle, type Job } from "./jobs.ts";
import { notFound } from "./missing.ts";
import { TRACE_CAP } from "../checks/named.ts";
import { cutMarker, lineCount } from "./spill-note.ts";
import type { ToolContext } from "./types.ts";
import { SessionMap } from "../core/session-map.ts";
import { contains } from "../core/paths.ts";
import { readPlain } from "../core/plain-file.ts";
import { terminalExcerpt } from "../core/shell-preview.ts";
import { markSeen } from "./shell-seen.ts";
import { shellSaw } from "./reading.ts";

// Where each session's shell is, and the session's folder it moved in: a session moved to another folder or worktree
// starts in that one.
const cwds = new SessionMap<{ root: string; dir: string }>(1024);

export const BASH_PROGRAM = "bash";
export function syntaxBash(shell = BASH_PROGRAM): string | undefined {
  // The probe uses an empty environment. Do not compare it to a shell whose startup can change parsing.
  if (process.env.BASH_ENV || process.env.BASHOPTS || process.env.SHELLOPTS || process.env.BASH_COMPAT || process.env.POSIXLY_CORRECT) return;
  const path = shell === BASH_PROGRAM ? Bun.which(BASH_PROGRAM, { PATH: process.env.PATH }) : shell;
  if (path === "/bin/bash" || path === "/usr/bin/bash") return path;
  // A repo's PATH shim, or a path from the tool's input, is not a program the gate starts outside confinement.
  return path && path === process.env.SHELL && /^(?:\/[^/]+)+\/bash$/.test(path) ? path : undefined;
}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

export const shellCwd = (ctx: ToolContext) => {
  const at = cwds.get(ctx.sessionId);
  return at?.root === ctx.cwd ? at.dir : ctx.cwd;
};
const setCwd = (ctx: ToolContext, dir: string) => cwds.set(ctx.sessionId, { root: ctx.cwd, dir });
// Where a command left the shell, as a command's end moves it: inside the session's folder only.
export function moveShell(ctx: ToolContext, dir: string) {
  const next = real(dir);
  if (next === real(shellCwd(ctx))) return;
  if (contains(real(ctx.cwd), next)) setCwd(ctx, next);
}
export const logDir = (ctx: ToolContext) => join(ctx.spillDir, "jobs");

// Why no command can start in `dir`, or nothing when one can. A spawn into a
// folder that is not there fails as ENOENT of the program it was to start
// (`posix_spawn 'systemd-run'`), which a model reads as a missing sandbox and
// answers by asking to run unconfined. This names the folder and the places
// near it instead. A folder the shell had moved into and that was removed
// since is left: the next command starts in the session's folder.
export function goneCwd(ctx: ToolContext, dir: string): string | undefined {
  let why: string;
  try {
    if (statSync(dir).isDirectory()) return;
    why = `Not a directory: ${dir}`;
  } catch { why = notFound(dir, ctx.cwd, "Directory"); }
  const out = ["Nothing ran: the command's working directory is not there.", why];
  if (cwds.get(ctx.sessionId)?.dir === dir) { cwds.delete(ctx.sessionId); out.push(`Shell cwd was reset to ${ctx.cwd}`); }
  return out.join("\n\n");
}

export type ShellRun =
  | { state: "done"; output: string; lead: number; exitCode: number | null; signal?: string | null; cwdNote?: string; job: Job }   // lead: the characters of `output` before the log's own (waitedLine)
  | { state: "running"; job: Job; output: string; movedBy?: "owner" | "steer" }   // movedBy: the owner moved it (or the owner's steer did), no timeout
  | { state: "refused"; error: string };   // nothing started (see goneCwd)

export type ShellOpts = {
  command: string;
  description?: string;
  timeoutMs: number;
  cwd?: string;            // explicit directory (Codex workdir, Gemini dir_path): no cd tracking
  background?: boolean;    // start in the background right away
  onTimeout: "background" | "kill";
  pty?: boolean;
  handle?: Handle;         // how the family's tools name a job to the model (Claude's task ID by default)
};

export async function runShell(ctx: ToolContext, o: ShellOpts): Promise<ShellRun> {
  const track = !o.cwd;
  const cwd = o.cwd ?? shellCwd(ctx);
  const gone = goneCwd(ctx, cwd);
  if (gone) return { state: "refused", error: gone };
  const dir = logDir(ctx);
  // (Beside the jobs' folder, not in it: a sandboxed command writes these files, and that folder is read-only to it.)
  const cwdFile = join(ctx.spillDir, `cwd-${ctx.callId ?? Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  // A check's run (src/checks): each simple command the shell runs, in this
  // shell and its groups (set -T), is reported with its shell's process and
  // level and the statuses of the pipe before it, read first (anything in the
  // trap resets them; bash gives the command back its own). At most
  // TRACE_CAP lines a shell, 400 characters a command. The last line is the
  // end's statuses: the exit trap runs at line 1, where no command of the
  // script is, so its own commands are not reported (they would repeat the
  // last command's words), and it takes the statuses the debug trap read
  // before its first command. The trap's own lines are not traced (set -x
  // before the check stays the command's), and the file is the owner's alone:
  // it holds the command as it ran.
  const traceFile = ctx.checkRun ? `${cwdFile}.trace` : undefined;
  if (traceFile) { mkdirSync(ctx.spillDir, { recursive: true }); writeFileSync(traceFile, "", { mode: 0o600, flag: "wx" }); }
  const quiet = (body: string, ps: string) => `{ ${ps}__keel_x=$-; set +x; } 2>/dev/null; ${body}; if [[ $__keel_x == *x* ]]; then set -x; fi`;
  const debug = traceFile ? quiet(`(( LINENO > 1 && __keel_n++ < ${TRACE_CAP} )) && printf 'D\\t%s\\t%s\\t%s\\t%s\\n' "$BASHPID" "$BASH_SUBSHELL" "$__keel_ps" "\${BASH_COMMAND:0:400}" >> ${shq(traceFile)} 2>/dev/null`, `__keel_ps="\${PIPESTATUS[*]}"; `) : "";
  const end = traceFile ? `{ __keel_e=$__keel_ps; set +x; } 2>/dev/null; printf 'E\\t%s\\n' "$__keel_e" >> ${shq(traceFile)} 2>/dev/null; ` : "";
  // The command is handed to bash as written; the trap records where it ended.
  // The traps' words are quoted as a whole around the quoted file names, so a
  // state folder with a space, a quote or a `$` in its name stays one word.
  const trap = `${end}${track ? `pwd -P >| ${shq(cwdFile)} 2>/dev/null` : ""}`;
  const head = `${debug ? `set -T\ntrap ${shq(debug)} DEBUG\n` : ""}${trap ? `trap ${shq(trap)} EXIT\n` : ""}`;
  const script = `${head}exec 2>&1\n${o.command}`;
  // A heavy command waits here for its slot (src/tools/heavy.ts); its timeout starts once it runs.
  const slot = await takeFor(ctx, o.command);
  if (typeof slot === "string") { if (traceFile) rmSync(traceFile, { force: true }); return { state: "refused", error: slotRefusal(slot) }; }
  const said = waitedLine(slot);
  const job = startHeld({
    sessionId: ctx.sessionId, command: o.command, description: o.description, cwd, logDir: dir,
    argv: [BASH_PROGRAM, "-c", script], pty: o.pty, background: o.background, wrap: ctx.wrapSpawn, vars: true, callId: ctx.callId,
    // In the foreground the call stops the command when its turn is stopped (below).
    handle: o.handle, stops: !o.background, traceFile,
  }, slot);
  if (o.background) return { state: "running", job, output: said };
  // Its limit outlives a restart that lets it run on (releaseFronts): the next daemon kills it then.
  if (o.onTimeout === "kill") job.killAt = Date.now() + o.timeoutMs;

  // The owner can end this wait early and move the command behind the call (moveToBackground), or
  // the owner's steer that waits on it: only a call whose limit moves it behind too. One whose limit
  // kills it (the fleet's run_on kept here) has no background to go to: a move would kill it.
  const mover = o.onTimeout === "kill" ? undefined : new AbortController();
  job.mover = mover;
  if (mover && steerDue(ctx.sessionId)) moveToBackground(ctx.sessionId, { job: job.id }, "steer");
  let finished = await waitJob(job, o.timeoutMs, mover ? AbortSignal.any([ctx.signal, mover.signal]) : ctx.signal);
  job.mover = undefined;
  // It ended in the moment of the move (or of the timeout): that is its end, not a move.
  if (!finished && job.ended !== undefined && !ctx.signal.aborted) finished = true;
  if (!finished) {
    // Every command a tool says it moves is moved, one that starts with sleep
    // too: what follows the sleep still runs.
    // A restart let it run on (releaseFronts): the next daemon tells the call what became of it.
    if (ctx.signal.aborted && job.released) return { state: "running", job, output: said + takeUnread(job) };
    if (ctx.signal.aborted || o.onTimeout === "kill") {
      await stopJob(job, ctx.signal.aborted ? "was interrupted" : `was killed at its ${Math.round(o.timeoutMs / 1000)}s timeout`);
      return { state: "done", output: said + takeUnread(job), lead: said.length, exitCode: job.exitCode ?? null, signal: job.signal, job };
    }
    backgrounded(job);
    return { state: "running", job, output: said + takeUnread(job), movedBy: job.movedBy };
  }
  let cwdNote: string | undefined;
  if (track && existsSync(cwdFile)) {
    let next = "";
    try { next = readPlain(cwdFile).trim(); } catch {} // not the file the shell wrote: the shell stays where it was
    rmSync(cwdFile, { recursive: true, force: true });
    const root = real(ctx.cwd);
    if (next && next !== real(cwd)) {
      if (contains(root, next)) setCwd(ctx, next);
      else { cwds.delete(ctx.sessionId); cwdNote = `Shell cwd was reset to ${ctx.cwd}`; }
    }
  }
  const output = said + takeUnread(job);
  // What the command showed or made is a file the session knows (the overwrite guard of Write).
  // (And the lines it printed of a file the session has only a reader's reading of are lines the session has.)
  if (job.exitCode === 0 && !job.signal) { markSeen(ctx, o.command, cwd, output); shellSaw(ctx, o.command, cwd, output); }
  return { state: "done", output, lead: said.length, exitCode: job.exitCode ?? null, signal: job.signal, cwdNote, job };
}

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// Head and tail of a long text, with what was cut in the middle.
export function headTail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const { beginning, end, omitted } = terminalExcerpt(text, Math.floor(cap * 0.5), Math.floor(cap * 0.45));
  return `${beginning}\n\n[... ${omitted} characters cut ...]\n\n${end}`;
}

// The output of an ended command for its result: a failure's cut to `cap`, with its log named where the middle
// was. A success goes whole to the engine where the engine sizes it (`ctx.inline`): cut here first, the file
// capResult (spill.ts) names as the full output would hold the cut text.
export function shellOutput(ctx: ToolContext, r: Extract<ShellRun, { state: "done" }>, cap: number, failed: boolean): string {
  const text = r.output.slice(r.lead).trimEnd();
  const said = r.output.slice(0, r.lead);
  if (text.length <= cap || (!failed && ctx.inline)) return (said + text).trimEnd();
  const { log, taken = 0, readOff } = r.job;
  if (!existsSync(log)) return said + headTail(text, cap);
  const { beginning, end, omitted } = terminalExcerpt(text, Math.floor(cap * 0.5), Math.floor(cap * 0.45));
  // Past UNREAD_CAP the text is only the log's two ends: the bytes are counted, not the lines of what was read.
  const cut = taken > UNREAD_CAP
    ? { omitted: taken - Buffer.byteLength(beginning) - Buffer.byteLength(end), unit: "bytes" as const, size: readOff }
    : { omitted, size: lineCount(text) };
  return `${said}${beginning}\n\n${cutMarker({ ...cut, path: log, search: failed })}\n\n${end}`;
}
