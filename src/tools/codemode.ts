// Code mode: the model writes one JavaScript program that calls its other
// tools as functions, and only what the program prints or returns comes back
// into the context. The intermediate results stay in the program.
//
// The program runs in a Bun child process (this binary acting as bun), started
// through the session's confinement like a shell command of the session. Its
// tool calls come back over Bun's IPC channel and each one runs as a call of
// its own (ctx.callTool): the permission gate, the hooks, the dispatcher. A
// refused or failed call throws ToolError inside the program.
//
// Sources (read 2026-11-19): Claude Code's Code Mode (JavaScript; each call the
// code makes meets the deny and ask rules and the PreToolUse hooks under the
// tool's own name), Codex's `exec` (JavaScript in a fresh isolate, nested tools
// on a global `tools` object, output only what the code emits), Anthropic's
// programmatic tool calling (async functions taking one input, returning the
// result text; not on Bedrock) and Cloudflare's Code Mode (tools as a typed
// API, results by console.log).
import type { ToolResultBlock } from "../core/types.ts";
import { stripSgr } from "../core/sgr.ts";
import { logDir, shq } from "./shell.ts";
import { codeJob, endCodeJob, sessionScope, sessionVars, toolEnv, UNREAD_CAP, type Job } from "./jobs.ts";
import { incompleteUTF8 } from "../core/text.ts";
import { OUTPUT_CAP, saveSpill, spill, spillEdges, spillPreview } from "./spill.ts";
import { OUTPUT_EDGE, outputExcerpt } from "../core/shell-preview.ts";
import { conceal } from "../core/conceal.ts";
import { fail, ok, type RecordedToolResult, type Tool, type ToolContext, type ToolOutput } from "./types.ts";
import { appendFileSync, writeFileSync } from "node:fs";
import { pump } from "../core/proc.ts";
import { begin } from "../admin/activity.ts";
import { timed } from "../admin/stall.ts";

export const RUN_CODE = "run_code";

// Each output channel has the same capture budget as a running command.
// A return value or diagnosis keeps both ends. The model-facing result is bounded again by spill().
const KEPT = UNREAD_CAP;
const TAIL_BYTES = 4096;
// How long after a program's exit its output streams are still read to their end.
const STREAMS_GRACE_MS = 500;

const overProgramBudget = (text: string) => text.length > KEPT || Buffer.byteLength(text) > KEPT;

// The program's side. Runs as `bun -e`; the program's source is the first IPC
// message. console output is collected (not written to a stream), so nothing the
// program or its commands print reaches the channel.
const PRELUDE = `
const KEPT = ${KEPT};
const enc = new TextEncoder();
// encodeInto stops before a partial UTF-8 character. Count the bytes actually kept.
const clip = (s, limit, size = Buffer.byteLength(s)) => {
  if (size <= limit) return { text: s, bytes: size, dropped: 0 };
  if (!limit) return { text: "", bytes: 0, dropped: size };
  const { read, written } = enc.encodeInto(s, new Uint8Array(limit));
  return { text: s.slice(0, read), bytes: written, dropped: size - written };
};
// The return or error can finish with the only verdict or recovery instruction.
// Encoding just the last half-budget of UTF-16 units bounds the temporary buffer.
let endingGap;
const captureEnding = (s, label) => {
  const size = Buffer.byteLength(s);
  if (size <= KEPT) return s;
  const half = Math.floor(KEPT / 2);
  const head = clip(s, half, size);
  const tailBudget = KEPT - half;
  const tail = Buffer.from(s.slice(-tailBudget));
  let start = Math.max(0, tail.length - tailBudget);
  while ((tail[start] & 0xc0) === 0x80) start++;
  const omitted = size - head.bytes - (tail.length - start);
  endingGap = "[" + omitted + " bytes of " + label + " omitted at the capture limit]";
  return head.text + "\\n" + endingGap + "\\n" + tail.toString("utf8", start);
};
let printed = "", held = 0, dropped = 0, lastPrintLength = 0;
// A program can report only by printing. Keep the latest 4 KiB past the head,
// in a ring so many small progress lines never copy the preceding lines.
const tailCap = ${TAIL_BYTES};
let ring, at = 0, tailBytes = 0;
const keepTail = (s, headLength, size) => {
  ring ??= Buffer.allocUnsafe(tailCap);
  const count = Math.min(size, tailCap);
  if (size <= tailCap - at) {
    ring.write(s.slice(headLength), at, size, "utf8");
  } else {
    const bytes = Buffer.from(s.slice(Math.max(headLength, s.length - tailCap)));
    const tail = bytes.subarray(bytes.length - count);
    const first = Math.min(count, tailCap - at);
    tail.copy(ring, at, 0, first);
    tail.copy(ring, 0, first);
  }
  at = (at + count) % tailCap;
  tailBytes = Math.min(tailCap, tailBytes + count);
};
const printedTail = () => {
  if (!tailBytes) return "";
  const bytes = tailBytes < tailCap ? ring.subarray(0, tailBytes)
    : Buffer.concat([ring.subarray(at), ring.subarray(0, at)]);
  let start = 0;
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
};
const keep = (s) => {
  lastPrintLength = s.length;
  const part = clip(s, dropped ? 0 : KEPT - held);
  printed += part.text;
  held += part.bytes;
  dropped += part.dropped;
  if (part.dropped) keepTail(s, part.text.length, part.dropped);
  if (liveAt >= 0) liveTimer ??= setTimeout(flush, 250);
};
const show = (v) => typeof v === "string" ? v : Bun.inspect(v, { depth: 6 });
const log = (...a) => keep(a.map(show).join(" ") + "\\n");
console.log = console.info = console.debug = console.warn = console.error = console.trace = log;
globalThis.print = log;
const readSavedJson = (path, bytes) => Bun.file(path).slice(0, bytes).json();
class ToolError extends Error {
  constructor(message, tool, savedPath, savedJsonBytes) {
    super(message);
    this.name = "ToolError";
    this.tool = tool;
    if (savedPath !== undefined) this.savedPath = savedPath;
    if (savedPath !== undefined && savedJsonBytes !== undefined) {
      this.readSavedJson = () => readSavedJson(savedPath, savedJsonBytes);
    }
  }
}
globalThis.ToolError = ToolError;
const pending = new Map();
let seq = 0;
const call = (tool, input, options) => new Promise((resolve, reject) => {
  const name = String(tool);
  const format = options?.result ?? "text";
  if (!["text", "plain", "structured", "document"].includes(format)) return reject(new ToolError("result must be 'text', 'plain', 'structured', or 'document'.", name));
  const id = ++seq;
  pending.set(id, { resolve, reject, format, name });
  process.send({ call: id, tool: name, input: input ?? {}, format, pointer: options?.pointer });
});
globalThis.tools = new Proxy({}, {
  get(_, name) {
    if (typeof name !== "string" || name === "then") return undefined;
    if (name === "call") return call;
    return (input, options) => call(name, input, options);
  },
});
// The daemon went away (a restart, a crash): nothing reads this program's calls or its end any more.
process.on("disconnect", () => process.exit(143));
process.on("unhandledRejection", (e) => keep("[unhandled rejection] " + show(e?.stack ?? e) + "\\n"));
// Once the program goes on in the background, what it prints reaches the daemon as it prints (the job's log
// shows it live): from the character the call's result stopped at, at most four times a second.
let liveAt = -1, liveTimer = null;
const flush = () => {
  liveTimer = null;
  if (liveAt < 0 || printed.length <= liveAt) return;
  process.send({ print: printed.slice(liveAt), from: liveAt, to: printed.length });
  liveAt = printed.length;
};
const finish = (error, returned) => {
  clearTimeout(liveTimer);
  flush();
  process.send({ done: true, printed, printedTail: error || returned ? "" : printedTail(), lastPrintLength, dropped, error, returned, endingGap });
};
process.on("message", async (m) => {
  if (m?.snap) { process.send({ snap: true, printed, printedTail: printedTail(), dropped }); return; }
  if (typeof m?.live === "number") { liveAt = m.live; liveTimer ??= setTimeout(flush, 250); return; }
  if (typeof m?.code === "string") {
    let error = null, returned = "";
    try {
      const AsyncFunction = (async () => {}).constructor;
      const fn = new AsyncFunction("tools", "ToolError", "require", m.code);
      const r = await fn(globalThis.tools, ToolError, require);
      if (r !== undefined) returned = captureEnding(show(r), "the return value");
    } catch (e) {
      error = e instanceof ToolError && e.tool ? "ToolError: " + e.tool + ": " + e.message
        : e instanceof Error ? (e.name + ": " + e.message) : "Thrown: " + show(e);
      error = captureEnding(error, "the error");
    }
    finish(error, returned);
    return;
  }
  const p = pending.get(m?.id);
  if (!p) return;
  pending.delete(m.id);
  if (!m.ok) return p.reject(new ToolError(m.output, p.name, m.savedPath, m.savedJsonBytes));
  if (p.format === "document" && m.savedJsonBytes !== undefined) {
    readSavedJson(m.savedPath, m.savedJsonBytes).then(p.resolve,
      () => p.reject(new ToolError("The saved JSON document could not be read from " + m.savedPath + ".", p.name)));
  } else if (p.format === "structured" || p.format === "document") {
    try { p.resolve(JSON.parse(m.output)); }
    catch { p.reject(new ToolError("The structured result could not be read as JSON.", p.name)); }
  } else p.resolve(m.output);
});
`;

// The shell command a program is judged as: what running it directly would be.
export const asShellCommand = (code: string) => `bun -e ${shq(code)}`;

// A nested result as the program reads it: its text (images are named, not sent).
export function resultText(r: ToolResultBlock): string {
  if (typeof r.content === "string") return r.content;
  return r.content.map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");
}

// One call a program made, as the owner's page shows it under the program.
export type CodeCall = { id: string; parent: string; seq: number; tool: string; input: any; result?: RecordedToolResult; structured_error?: string; process_exit?: number | null; process_preview?: string | null; started: number; ended?: number };

export type CodeRecorder = { start(sessionId: string, c: CodeCall): void; end(sessionId: string, c: CodeCall): void };

type Printed = { printed: string; printedTail: string; dropped: number };
type ProgramEnd = Printed & { endingGap?: string; lastPrintLength?: number; returned: string; error: string | null };
type Outcome = ProgramEnd & { output: string; commandGaps: string[]; calls: number; finished: boolean; exit: number | null };
// A program that outlived its wait: the job it goes on as, and what it had printed when the call returned.
export type Moved = Outcome & { moved?: Job };

// The child's count covers everything beyond the head. A completion includes
// only bytes printed since the timeout snapshot, which ends on a print boundary.
function printedSince(frame: Printed | null, from: { printed: number; dropped: number }): Printed {
  const dropped = Math.max(0, (frame?.dropped ?? 0) - from.dropped);
  let printedTail = frame?.printedTail ?? "";
  if (Buffer.byteLength(printedTail) > dropped) {
    printedTail = dropped ? Buffer.from(printedTail).subarray(-dropped).toString("utf8") : "";
  }
  return { printed: frame?.printed.slice(from.printed) ?? "", printedTail, dropped: dropped - Buffer.byteLength(printedTail) };
}

// Drain the pipe even after the budget fills. Reserve the last 4 KiB for the
// command's final diagnostic. A timeout takes what it saw and starts a fresh
// capture for the job; the decoder carries any unfinished character across it.
function collect(stream: ReadableStream<Uint8Array> | undefined) {
  const headCap = KEPT - TAIL_BYTES;
  const parts: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let headBytes = 0, restBytes = 0, at = 0;
  let ring: Uint8Array | undefined;
  const done = stream ? pump(stream, (chunk) => {
    const n = Math.min(chunk.length, headCap - headBytes);
    if (n) { parts.push(n === chunk.length ? chunk : chunk.slice(0, n)); headBytes += n; }
    if (n === chunk.length) return;
    ring ??= new Uint8Array(TAIL_BYTES);
    restBytes += chunk.length - n;
    const tail = chunk.subarray(Math.max(n, chunk.length - TAIL_BYTES));
    const first = Math.min(tail.length, TAIL_BYTES - at);
    ring.set(tail.subarray(0, first), at);
    ring.set(tail.subarray(first), 0);
    at = (at + tail.length) % TAIL_BYTES;
  }, "run_code output") : Promise.resolve();
  function take(label: "stdout" | "stderr", final: boolean) {
    const head = Buffer.concat(parts, headBytes);
    const tail = !ring ? new Uint8Array() : restBytes < TAIL_BYTES ? ring.subarray(0, at)
      : Buffer.concat([ring.subarray(at), ring.subarray(0, at)]);
    let omitted = restBytes - tail.length, end = head.length, start = 0;
    if (omitted) {
      end -= incompleteUTF8(head);
      while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
      omitted += head.length - end + start;
    }
    const gap = omitted ? `[${omitted} more bytes of ${label} were not kept]` : "";
    const beginning = decoder.decode(head.subarray(0, end), { stream: !omitted });
    const ending = decoder.decode(tail.subarray(start), { stream: !final });
    parts.length = 0;
    headBytes = restBytes = at = 0;
    return { text: beginning + (gap ? `\n${gap}\n` : "") + ending, gap };
  }
  return { done, take };
}

// `waitMs`: past it the program goes on in the background (the call returns with `moved` set), unless the
// turn was stopped (then it is killed, as always). Without it the call waits for the program.
export async function runProgram(code: string, ctx: ToolContext, rec: CodeRecorder, waitMs?: number): Promise<Moved> {
  const argv = [process.execPath, "-e", PRELUDE];
  let calls = 0;
  let done: ProgramEnd | null = null;
  let resolveDone!: () => void;
  const doneP = new Promise<void>((r) => (resolveDone = r));
  let snapped: ((m: Printed | null) => void) | undefined;
  // Once the program is a job: what it printed that was appended to the job's log as it came (the character
  // the log has reached, in the program's printed text), and the log to append to.
  let live: { log: string; at: number } | undefined;
  // What a call of the program runs under: the turn's own stop, until the program goes on past its turn.
  let signal: AbortSignal | undefined;
  // In a scope of its own, as a shell command is (else in a process group and session of its own): a
  // request it makes to the daemon's API has its session's authority only (src/server/peer-scope.ts).
  const scope = sessionScope("code", ctx.wrapSpawn ? ctx.wrapSpawn(argv) : argv, ctx.sessionId);
  const proc = Bun.spawn(scope.argv, {
    cwd: ctx.cwd,
    env: { ...toolEnv(ctx.sessionId, {}), ...sessionVars(ctx.sessionId), BUN_BE_BUN: "1", NO_COLOR: "1", ...scope.env },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: !scope.cgroup,
    ipc(m: any) {
      if (m?.done) { done = m; resolveDone(); return; }
      if (m?.snap) { snapped?.(m); return; }
      if (typeof m?.print === "string") {
        if (live && m.from === live.at) { try { appendFileSync(live.log, m.print); live.at = m.to; } catch { /* the log is gone: the end says it all */ } }
        return;
      }
      if (typeof m?.call !== "number") return;
      const pointer = m.pointer;
      if (pointer !== undefined && (m.format !== "structured" || typeof pointer !== "string" || (pointer !== "" && !pointer.startsWith("/")) || /~(?![01])/.test(pointer))) {
        try { proc.send({ id: m.call, ok: false, output: 'pointer requires result:"structured" and an RFC 6901 JSON Pointer such as "/rows/0".' }); } catch {}
        return;
      }
      const n = ++calls;
      void (async () => {
        // This ID keys the saved result across sessions. Providers may reuse the parent's ID.
        const c: CodeCall = { id: Bun.randomUUIDv7(), parent: ctx.callId ?? "", seq: n, tool: String(m.tool), input: m.input ?? {}, started: Date.now() };
        timed(() => `run_code: storing a call of the program (${c.tool})`, () => rec.start(ctx.sessionId, c));
        let r: RecordedToolResult;
        const format = m.format === "structured" || m.format === "document" ? "structured" : "text";
        let saved: { visible: string; missing: boolean; value?: string; stripped: boolean; path?: string; jsonBytes?: number } | undefined;
        if (c.tool === RUN_CODE) r = { type: "tool_result", tool_use_id: c.id, is_error: true, content: "A program cannot start another program." };
        else if (!ctx.callTool) r = { type: "tool_result", tool_use_id: c.id, is_error: true, content: "Tools cannot be called from here." };
        else {
          try {
            r = await ctx.callTool(c.tool, c.input, c.id, signal, {
              format, pointer,
              capture(visible, value, path, savedJsonBytes) {
                // The IPC budget applies to the selected text. The saved file and
                // the preview used to check the final hook result keep their colors.
                const stripped = m.format === "plain" && value !== undefined && value.includes("\x1b[");
                if (stripped) value = stripSgr(value!);
                const oversized = value !== undefined && overProgramBudget(value);
                saved = { visible, missing: value === undefined, path, stripped, value: oversized ? undefined : value,
                  jsonBytes: oversized ? savedJsonBytes?.() : undefined };
              },
            });
          } catch (e) {
            const message = (e as { message?: unknown } | null)?.message ?? String(e);
            r = { type: "tool_result", tool_use_id: c.id, is_error: true, content: `Tool failed: ${message}` };
          }
        }
        // A program that already ended reads no answers. (The message is written out on the loop: a long result is a stall
        // of its own, named by its size.)
        // Only publish a value from this call when its visible result survived the hooks intact.
        const matched = saved && !r.is_error && r.content === saved.visible ? saved : undefined;
        let selected = matched?.value;
        if (matched?.stripped && selected !== undefined) {
          // Removing styles can join a concealed word. Apply the rules in force
          // after the hooks, and count the replacement if it grew.
          const hidden = conceal(selected, ctx.sessionId);
          selected = hidden !== selected && overProgramBudget(hidden) ? undefined : hidden;
        }
        let output = selected ?? resultText(r);
        let ok = !r.is_error;
        let savedPath: string | undefined;
        let savedJsonBytes: number | undefined;
        if (m.format === "document" && matched?.path && matched.jsonBytes !== undefined) {
          // Only a verified result supplies a file. Send its JSON byte range
          // instead of moving the oversized document through IPC again.
          savedPath = matched.path;
          savedJsonBytes = matched.jsonBytes;
          output = "";
        } else if (ok && format === "structured" && matched?.value === undefined) {
          ok = false;
          const path = pointer ? conceal(pointer, ctx.sessionId) : "";
          const where = path ? ` at JSON Pointer ${JSON.stringify(path.length <= 160 ? path : path.slice(0, 78) + "…" + path.slice(-78))}` : "";
          savedPath = matched && !matched.missing ? matched.path : undefined;
          savedJsonBytes = savedPath ? matched?.jsonBytes : undefined;
          const recovery = savedJsonBytes !== undefined ? `Use await error.readSavedJson() to read the root from ${savedPath}.`
            : savedPath ? `The saved output at ${savedPath} contains the complete JSON.` : "Request a smaller field with a JSON Pointer.";
          output = matched?.missing ? `No accessible value${where || " at the root of the structured result"}.`
            : matched ? `The structured result${where} exceeds 1 MiB. ${recovery}`
            : saved ? "The tool result was changed after the call. Its structured value is unavailable."
            : "This call has no accessible structured result. Its text output is recorded with the call.";
          c.structured_error = output;
        }
        c.result = r;
        c.ended = Date.now();
        timed(() => `run_code: storing a call's result (${c.tool})`, () => rec.end(ctx.sessionId, c));
        // An error, a changed result or an oversized selection uses the actual
        // final preview, projected in the same way as a complete plain report.
        if (m.format === "plain" && selected === undefined && output.includes("\x1b[")) output = conceal(stripSgr(output), ctx.sessionId);
        timed(() => `run_code: sending a call's result to the program (${c.tool}, ${Math.round(output.length / 1024)} KB)`, () => { try { proc.send({ id: m.call, ok, output, savedPath, savedJsonBytes }); } catch {} });
      })();
    },
  });
  const release = scope.hold(proc.pid);
  const endCounted = begin("run_code");
  void proc.exited.then(endCounted, endCounted);
  void proc.exited.then(release, release);
  // A stop ends the program with the commands it started: its scope's, else its group's. (Only while it runs: its pid
  // names nobody else then.)
  const onAbort = () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      if (scope.cgroup) try { writeFileSync(`${scope.cgroup}/cgroup.kill`, "1"); } catch { /* no scope yet, or gone */ }
      else try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ }
    }
    proc.kill("SIGKILL");
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const out = collect(proc.stdout), err = collect(proc.stderr);
  const streams = Promise.all([out.done, err.done]);
  function takeCommands(final: boolean) {
    const streams = [out.take("stdout", final), err.take("stderr", final)];
    return { output: streams.map(s => s.text).filter(t => t.trim()).join("\n"), commandGaps: streams.map(s => s.gap).filter(Boolean) };
  }
  const outcome = (exit: number | null, from = { printed: 0, dropped: 0 }): Outcome => {
    const d = done as ProgramEnd | null;
    return {
      ...printedSince(d, from), endingGap: d?.endingGap, returned: d?.returned ?? "", error: d?.error ?? null,
      lastPrintLength: d?.lastPrintLength,
      ...takeCommands(true), calls, finished: !!d, exit: d ? 0 : exit,
    };
  };
  const ended = (async () => {
    await Promise.race([doneP, proc.exited]);
    // Unawaited work of a finished program is dropped with it.
    if (done) proc.kill("SIGKILL");
    const exit = await proc.exited;
    // The streams end with the program, unless a child it left behind holds them open: a program that
    // has ended is not kept running for that.
    await Promise.race([streams, Bun.sleep(STREAMS_GRACE_MS)]);
    return { exit };
  })();
  let keep = false;
  try {
    proc.send({ code });
    let timer: Timer | undefined;
    const late = waitMs === undefined ? undefined : new Promise<"late">((r) => { timer = setTimeout(() => r("late"), waitMs); });
    const first = await Promise.race([ended, late].filter((p): p is NonNullable<typeof p> => !!p));
    clearTimeout(timer);
    if (first !== "late") return outcome(first.exit);
    // The turn was stopped as the wait ran out: the program goes with it.
    if (ctx.signal.aborted) return outcome((await ended).exit);
    // Its wait is over: what it printed so far is asked of the program (one stuck in a loop of its own
    // answers nothing, and the call says what its commands wrote).
    const snap = await Promise.race([
      new Promise<Printed | null>((r) => { snapped = r; try { proc.send({ snap: true }); } catch { r(null); } setTimeout(() => r(null), 500); }),
      ended.then(() => null),
    ]);
    if (done || proc.exitCode !== null || proc.signalCode !== null) return outcome((await ended).exit);
    const given = { printed: snap?.printed.length ?? 0, dropped: snap?.dropped ?? 0 };
    const sofar: Outcome = { ...printedSince(snap, { printed: 0, dropped: 0 }), returned: "", error: null, ...takeCommands(false), calls, finished: true, exit: null };
    const first_ = code.trim().split("\n")[0]!.slice(0, 80);
    const job = codeJob({ sessionId: ctx.sessionId, command: `run_code: ${first_}`, cwd: ctx.cwd, logDir: logDir(ctx), callId: ctx.callId, proc, cgroup: scope.cgroup });
    // From here the program is the job's: the turn's stop is not its stop, and its calls stop with it.
    const own = new AbortController();
    signal = own.signal;
    ctx.signal.removeEventListener("abort", onAbort);
    keep = true;
    // What it prints from here on goes to the job's log as it comes.
    live = { log: job.log, at: given.printed };
    try { proc.send({ live: given.printed }); } catch { /* it ended: its end writes the log */ }
    void ended.then(({ exit }) => {
      const rest = outcome(exit, given);
      // The log already has what streamed: only the rest is appended (the wake carries it all).
      const streamed = live!.at > given.printed;
      const tail = { ...rest, ...printedSince(done, { ...given, printed: live!.at }) };
      const quiet = streamed && !tail.printed && !tail.printedTail && !tail.dropped && !tail.returned && !tail.output.trim() && !tail.error && tail.finished;
      // (A program that finished was ended by us, with a kill: that is no signal of its own.)
      const sig = rest.finished || proc.signalCode == null ? null : String(proc.signalCode);
      endCodeJob(job, {
        code: rest.finished ? (rest.error ? 1 : 0) : exit, signal: sig,
        result: backgroundOutput(rest, ctx.sessionId), log: quiet ? "" : `${render(tail)}\n`,
      });
      if (job.stopReason) own.abort();
    }, () => {});
    return { ...sofar, moved: job };
  } finally {
    if (!keep) ctx.signal.removeEventListener("abort", onAbort);
  }
}

const commandsLabel = "[output of commands]\n";
const cut = (n: number, what: string) => (n > 0 ? `\n[${n} more bytes of ${what} were not kept]` : "");
const commandBlock = (o: Outcome) => commandsLabel + o.output.trimEnd();

// The full capture, in the order used in the saved log.
function programOutput(o: Outcome): string {
  // Ordinary console output already ends in a newline. Preserve its spacing before the return value.
  if (!o.dropped && !o.output.trim()) return (o.printed + o.printedTail + o.returned).trimEnd();
  const parts: string[] = [];
  const head = o.printedTail ? o.printed : o.printed.trimEnd();
  const separator = o.dropped && o.printedTail ? "\n" : "";
  const printed = head + cut(o.dropped, "printed output") + separator + o.printedTail;
  if (printed) parts.push(printed.trimEnd());
  if (o.output.trim()) parts.push(commandBlock(o));
  // Keep the answer at the end so it also survives the inline head/tail preview.
  return [parts.join("\n\n"), o.returned].filter(Boolean).join("\n").trimEnd();
}

function programError(o: Outcome) {
  return o.error ?? (o.finished ? null : `The program ended without finishing (exit ${o.exit}).`);
}

export function render(o: Outcome): string {
  const parts = [programOutput(o)].filter(Boolean);
  const error = programError(o);
  if (error) parts.push(error);
  if (!parts.length) parts.push(`(the program printed nothing; ${o.calls} tool call${o.calls === 1 ? "" : "s"})`);
  return parts.join("\n\n");
}

// A program can print progress, print its answer, then return it. Fold only an
// exact copy of the whole printed channel or its last print, never a substring
// of a message. Larger captures keep both copies in their downloadable log.
function foldedEcho(o: Outcome, cap: number, sessionId: string | null, concealed?: string) {
  const note = "[Printed and returned]\n";
  // The print already includes one copy of the report and its final newline.
  if (!o.finished || o.error !== null || o.dropped || o.printedTail || o.endingGap || o.commandGaps.length || o.output.length > cap
    || o.printed.length - 1 + note.length > cap || o.returned.trimEnd().length <= note.length) return;
  const echo = o.returned + "\n";
  if ((o.printed.length !== echo.length && o.lastPrintLength !== echo.length) || !o.printed.endsWith(echo)) return;
  // A secret can span two messages. Fold only if the concealed capture still
  // ends with both complete copies, so the preview agrees with the saved log.
  const text = concealed ?? conceal(render(o), sessionId);
  const report = conceal(o.returned, sessionId);
  // With command output the capture trims the printed channel, then puts the
  // diagnostic between the two copies. Verify that entire span after redaction.
  const commands = o.output ? conceal(commandBlock(o), sessionId) : "";
  const first = commands ? report.trimEnd() + "\n\n" + commands : report;
  const copies = first + "\n" + report.trimEnd();
  if (!text.endsWith(copies)) return;
  const prefix = text.slice(0, -copies.length);
  if (prefix && !prefix.endsWith("\n")) return;
  const folded = conceal(prefix + (commands ? commands + "\n\n" : "") + note + report, sessionId);
  if (folded.length < text.length && folded.length <= cap) return folded;
}

// Keep a fitting return or diagnosis whole. If it exceeds the inline budget,
// spend both excerpts on it. The log holds the entire capture, including progress.
function programEdges(text: string, ending: string, failed: boolean, cap: number, sessionId: string | null = null) {
  const value = failed ? ending : ending.trimEnd();
  if (!value) return;
  const last = conceal(value, sessionId);
  if (last.length > cap) {
    if (!text.endsWith(last)) return;
    const head = Math.floor(cap / 2);
    return { head, tail: cap - head, from: text.length - last.length, complete: false };
  }
  const head = Math.min(OUTPUT_EDGE, Math.floor((cap - last.length) / 2));
  return { head, tail: last.length + head, from: 0, complete: true };
}

function lastPrint(o: Outcome) {
  const length = o.lastPrintLength ?? 0;
  if (!length) return "";
  if (!o.dropped && o.printedTail.length < length) {
    return o.printed.slice(o.printedTail.length - length) + o.printedTail;
  }
  return (o.printedTail || o.printed).slice(-length);
}

// When earlier console messages push the last print out of the ordinary
// tail, excerpt the report itself. A single print already has both edges.
function reportEnding(o: Outcome, ordinaryTail: number) {
  if (o.returned || o.output.trim()) return o.returned;
  const length = o.lastPrintLength ?? 0;
  if (!o.printedTail && (length === o.printed.length || length <= ordinaryTail + 1)) return "";
  return lastPrint(o);
}

// A fitting report can still be several screens below its progress. Record where
// it starts in the displayed text without repeating any of it in the transcript.
function inlineReportLine(o: Outcome, text: string, sessionId: string) {
  const ending = (o.returned || (!o.output.trim() && o.lastPrintLength ? lastPrint(o) : "")).trimEnd();
  const raw = text.trimEnd();
  if (!ending || raw === ending) return;
  const visible = conceal(text, sessionId).trimEnd();
  const suffix = visible === raw ? ending : conceal(ending, sessionId);
  if (!visible.endsWith(suffix)) return;
  const start = visible.length - suffix.length;
  if (visible[start - 1] !== "\n") return;
  let line = 1;
  for (let at = visible.indexOf("\n"); at >= 0 && at < start; at = visible.indexOf("\n", at + 1)) line++;
  return line;
}

// In the saved log the last console message can sit between two long streams.
// Excerpt each channel from the concealed capture and put the console verdict in view.
function mixedPreview(o: Outcome, text: string, cap: number, location: string, sessionId: string | null = null) {
  if (programError(o) || o.returned || !o.lastPrintLength || !o.output.trim()) return;
  const raw = commandBlock(o);
  const commands = text.endsWith(raw) ? raw : conceal(raw, sessionId);
  const split = text.length - commands.length - 2;
  if (split <= 0 || text.slice(split, split + 2) !== "\n\n" || !commands.startsWith(commandsLabel) || !text.endsWith(commands)) return;
  const printed = text.slice(0, split);
  const output = commands.slice(commandsLabel.length);
  const excerpt = (channel: string, budget: number, ending = "") => {
    if (channel.length <= budget) return channel;
    const edges = programEdges(channel, ending, false, budget, sessionId);
    const edge = Math.min(OUTPUT_EDGE, Math.floor(budget / 2));
    const { beginning, end, omitted } = outputExcerpt(channel, edges?.head ?? edge, edges?.tail ?? edge, edges?.from);
    return `${beginning}\n[... ${omitted} characters cut ...]\n${end}`;
  };
  const commandBudget = Math.floor(cap / 2);
  const diagnostic = excerpt(output, commandBudget);
  const verdict = excerpt(printed, cap - Math.min(commandBudget, diagnostic.length), lastPrint(o));
  return `${location}\n\n${commandsLabel}${diagnostic}\n\n[printed output]\n${verdict}`;
}

// An inline excerpt can skip the marker in the file. Tell the model which bytes
// were discarded before saving so it knows what a read of the log can recover.
function withCaptureGap(o: Outcome, preview: string) {
  const printedGap = o.dropped ? `[${o.dropped} more bytes of printed output were not kept]` : "";
  const missing = [o.endingGap, printedGap, ...o.commandGaps].filter(gap => gap && !preview.includes(gap));
  return [...missing, preview].join("\n");
}

// The session learns a background program's outcome in its next input. Its job log holds the full capture.
const CODE_CARRY = 8_000;
function backgroundOutput(o: Outcome, sessionId: string) {
  const capture = conceal(render(o), sessionId);
  const text = (foldedEcho(o, CODE_CARRY, sessionId, capture) ?? capture).trim();
  if (text.length <= CODE_CARRY) return text;
  const mixed = mixedPreview(o, text, CODE_CARRY, "See the saved job log for the full capture.", sessionId);
  if (mixed) return withCaptureGap(o, mixed);
  const error = programError(o);
  const edges = programEdges(text, error?.trimEnd() ?? reportEnding(o, CODE_CARRY / 2), !!error, CODE_CARRY, sessionId);
  const { beginning, end, omitted } = outputExcerpt(text, edges?.head ?? CODE_CARRY / 2, edges?.tail ?? CODE_CARRY / 2, edges?.from);
  return withCaptureGap(o, `${beginning}\n[... ${omitted} characters cut; see the saved log ...]\n${end}`);
}

async function completedOutput(o: Outcome, ctx: ToolContext): Promise<ToolOutput> {
  const error = programError(o);
  // Failed tools can carry a larger diagnosis than the session's ordinary log allowance.
  const cap = Math.max(ctx.inline?.cap ?? OUTPUT_CAP, Math.min(error?.length ?? 0, OUTPUT_CAP));
  const text = render(o);
  const result = error ? fail : ok;
  const saved = text.length > cap ? await saveSpill(text, ctx.spillDir, RUN_CODE) : undefined;
  const echo = foldedEcho(o, cap, saved ? null : ctx.sessionId, saved?.text);
  if (!saved || echo) {
    if (error) return { ...fail(text), shown: { error_at_end: true } };
    const preview = (saved ? `Full output saved to: ${saved.path}\n\n` : "") + (echo ?? text);
    const line = inlineReportLine(o, preview, ctx.sessionId);
    return line ? { ...ok(preview), shown: { result_line: line } } : ok(preview);
  }
  const mixed = mixedPreview(o, saved.text, cap, `Full output saved to: ${saved.path}`);
  if (mixed) return { ...ok(withCaptureGap(o, mixed)), shown: { return_at_end: true } };
  const [head, tail] = spillEdges(cap, ctx.inline?.head);
  const edges = programEdges(saved.text, error ?? reportEnding(o, tail), !!error, cap);
  if (edges) {
    return { ...result(withCaptureGap(o, spillPreview(saved, edges.head, edges.tail, edges.from))),
      shown: error ? { error_at_end: edges.complete } : { return_at_end: edges.complete } };
  }
  return result(withCaptureGap(o, spillPreview(saved, head, tail)));
}

export function runCodeTool(rec: CodeRecorder): Tool {
  return {
    name: RUN_CODE,
    urgent: "named-program-tool-errors",
    description:
      "Batch workspace tool calls or filter large results in Bun JavaScript. Make simple single calls directly. " +
      "Call `await tools[name](input)` or `tools.call(name, input)`. Results are text. Pass `{result:\"plain\"}` as the options argument to remove ANSI styling before matching lines. Catch `ToolError` for failed or refused calls (`.tool`, `.message`). Use `Promise.all` for independent calls. " +
      "The program uses the session's shell sandbox. Each nested call is permission-checked and recorded. Only console logs, command output and your return enter context. Above 1 MiB each output stream, return or error keeps both ends. Write to a workspace file to keep every byte. " +
      "For MCP JSON, select a field with `{result:\"structured\", pointer:\"/rows/0\"}`. Omit `pointer` for the root. Missing or oversized selections throw ToolError (1 MiB). Use `{result:\"document\"}` to process the whole JSON inside the program, including large saved results. Inspect fields with `await tools.mcp__get_output_schema({tool:name}, {result:\"structured\"})`. " +
      "At timeout you get a background job ID and output so far. Completion delivers subsequent output and the return value automatically. Do not wait or rerun.",
    input_schema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async function body. Top-level await and return work." },
        timeout: { type: "number", description: "Foreground wait in milliseconds (default 120000, range 1000–600000)." },
      },
      required: ["code"],
      additionalProperties: false,
    },
    readOnly: false,
    inputAlso: ["sandbox_permissions"], // read by the gate: an escalation asked for gets the card of a shell command's
    cwdOf: (ctx) => ctx.cwd,
    // The gate judges the program as the command it is; one that asks to run
    // outside the sandbox gets the card a shell command's escalation gets.
    async target(input) {
      const code = typeof input?.code === "string" ? input.code : "";
      const escalate = input?.sandbox_permissions === "require_escalated" || undefined;
      return { name: RUN_CODE, readOnly: false, input, cls: { kind: "shell", command: asShellCommand(code), escalate } };
    },
    async run(input, ctx): Promise<ToolOutput> {
      const code = typeof input?.code === "string" ? input.code : "";
      if (!code.trim()) return fail("Give the program in `code`.");
      const timeout = Math.min(Math.max(Number(input?.timeout) || 120_000, 1000), 600_000);
      const o = await runProgram(code, ctx, rec, timeout);
      if (o.moved) {
        const j = o.moved;
        const sofar = programOutput(o);
        const head = `The program did not finish within its ${Math.round(timeout / 1000)}s timeout and went on in the background with ID: ${j.id} (pid ${j.pid}). `
          + `You are told when it ends, with what it printed since and its value: do not run it again. It is listed with your other background tasks; stop it with TaskStop (ID ${j.id}) if you have that tool, or the owner can. `
          + `What it prints from now on is written to ${j.log} as it prints.`;
        const preview = await spill(sofar ? `${head}\n\nPrinted so far:\n${sofar}` : head, ctx.spillDir, RUN_CODE, ctx.inline?.cap, ctx.inline?.head);
        return { ...ok(withCaptureGap(o, preview)), shown: { background_job: j.id } };
      }
      return completedOutput(o, ctx);
    },
  };
}
