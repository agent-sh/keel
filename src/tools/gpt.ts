// The tool profile GPT models are trained on: the Codex tool set on
// openai/codex main (exec_command and write_stdin over a real PTY,
// apply_patch in the V4A grammar, update_plan, request_user_input).
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { atCwd, realOf } from "../core/paths.ts";
import { heldFile } from "../core/store-files.ts";
import { terminalExcerpt } from "../core/shell-preview.ts";
import { hold } from "./files.ts";
import { APPLY_PATCH_GRAMMAR as grammar } from "./apply_patch_grammar.ts";
import { ask, ruledText, shownOf, type Question } from "./interact.ts";
import { cleanTerm, findJob, hasUnread, running, takeUnread, UNREAD_CAP, waitJob, writeJob, type Job } from "./jobs.ts";
import { memoryWords } from "./job-slice.ts";
import { slotRefusal, startHeld, takeFor, waitedLine } from "./heavy.ts";
import { BASH_PROGRAM, goneCwd, logDir, shellCwd, syntaxBash } from "./shell.ts";
import { skillTool } from "./skills.ts";
import { typedTarget, typedWrite, typedWrote } from "./typed.ts";
import { fail, ok, type Tool, type ToolContext } from "./types.ts";
import { applyPatch, extractShellApplyPatch, PatchNotWritten, patchTargetPaths } from "./v4a.ts";

const obj = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false });

const clamp = (v: unknown, def: number, lo: number, hi: number) => Math.min(Math.max(Number(v) || def, lo), hi);

const omittedText = (tokens: number, log: string) => `\n…${tokens} tokens truncated (the whole output is in ${log})…\n`;

// About four bytes a token: keep the head and the tail of a long output.
function truncate(text: string, maxTokens: number, job: Job): { text: string; original?: number } {
  const budget = maxTokens * 4;
  // takeUnread may already have omitted the middle of this read. Count it once.
  const captured = job.taken ?? 0;
  if (maxTokens === 0 && captured > 0) {
    const original = Math.ceil(captured / 4);
    return { text: omittedText(original, job.log), original };
  }
  const bytes = Buffer.byteLength(text);
  const original = captured > UNREAD_CAP ? captured : bytes;
  if (bytes <= budget) return { text, original: captured > UNREAD_CAP ? Math.ceil(original / 4) : undefined };
  const half = Math.floor(budget / 2);
  let head = half, tail = half;
  if (bytes !== text.length) {
    // Each code unit takes at least one UTF-8 byte. Encode only the two candidate edges.
    const prefix = Buffer.from(text.slice(0, half)), suffix = Buffer.from(text.slice(-half));
    let left = half, right = suffix.length - half;
    while (left < prefix.length && (prefix[left]! & 0xc0) === 0x80) left--;
    while (right < suffix.length && (suffix[right]! & 0xc0) === 0x80) right++;
    head = prefix.toString("utf8", 0, left).length;
    tail = suffix.toString("utf8", right).length;
  }
  const { beginning, end } = terminalExcerpt(text, head, tail);
  const omitted = original - Buffer.byteLength(beginning) - Buffer.byteLength(end);
  return { text: beginning + omittedText(Math.ceil(omitted / 4), job.log) + end, original: Math.ceil(original / 4) };
}

// The model names its own output budget in tokens (max_output_tokens, 10,000
// by default and at most MAX_TOKENS): the result is cut to it here, with the
// log named, so the engine's cap is that budget plus the few lines around it.
const MAX_TOKENS = 50_000;
const EXEC_CAP = MAX_TOKENS * 4 + 1000;

function outputBudget(value: unknown): number {
  const requested = Number(value ?? 10_000);
  return Number.isFinite(requested) ? Math.max(0, Math.min(MAX_TOKENS, Math.floor(requested))) : 10_000;
}

function execResult(job: Job, t0: number, maxTokens: number): string {
  const raw = takeUnread(job, maxTokens === 0);
  const { text, original } = truncate(job.pty ? cleanTerm(raw) : raw, maxTokens, job);
  const lines = [`Chunk ID: ${Math.random().toString(16).slice(2, 8)}`, `Wall time: ${((Date.now() - t0) / 1000).toFixed(4)} seconds`];
  if (!running(job)) lines.push(`Process exited with code ${job.exitCode ?? (job.signal ? 128 : -1)}`, ...(job.oom ? [memoryWords(job.oom, job.oomCap)] : []));
  else lines.push(`Process running with session ID ${job.num}`);
  if (original) lines.push(`Original token count: ${original}`);
  lines.push("Output:");
  return `${lines.join("\n")}\n${text}`;
}

async function runPatch(text: string, base: string, ctx: ToolContext) {
  try {
    // The gate judged these files where they land before the call ran (policy.ts reads a patch as the edit of
    // them): one outside the session's folder that it let through is written, as a Write there is. (The judged
    // paths when the gate named them; else the patch's own targets.)
    const cleared = patchTargetPaths(text).map((p) => realOf(atCwd(base, p)));
    const r = await applyPatch(ctx.cwd, text, { base, allowOutside: ctx.judged ?? cleared, judged: ctx.judged, looked: ctx.looked, sessionId: ctx.sessionId, signal: ctx.signal, credential: ctx.credential, instructionEdit: ctx.instructionEdit });
    for (const f of r.files) ctx.seen.set(resolve(base, f.path), Date.now());
    return ok(r.summary);
  } catch (e) {
    return fail(`apply_patch ${e instanceof PatchNotWritten ? "failed" : "verification failed"}: ${(e as Error).message}`);
  }
}

const execCwd = (ctx: ToolContext, input: any) => input?.workdir ? resolve(shellCwd(ctx), input.workdir) : shellCwd(ctx);

// The shell a call runs its command with: the one it names, else the owner's.
const execShell = (input: any): string => (typeof input?.shell === "string" && input.shell) || process.env.SHELL || BASH_PROGRAM;

const exec_command: Tool = {
  name: "exec_command",
  urgent: "wait-poll,slot-steer",
  resultCap: EXEC_CAP,
  readOnly: false,
  kind: "shell",
  appliesPatch: true,
  cwdOf: execCwd,
  // The owner's own shell, when it is a bash, is bash wherever it is installed.
  interpreter: (input) => { const sh = execShell(input); return sh === process.env.SHELL && /(^|\/)bash$/.test(sh) ? "bash" : sh; },
  syntaxShell: (input) => input.login === false ? syntaxBash(execShell(input)) : undefined,
  autoShell: ({ cmd, ...options }) => typeof cmd === "string" && options.shell === "bash" && options.login === false && !extractShellApplyPatch(cmd)
    ? { command: cmd, interpreter: "bash -c", options } : undefined,
  description: "Runs a command in a PTY, returning output or a session ID for ongoing interaction.",
  input_schema: obj({
    cmd: { type: "string", description: "Shell command to execute." },
    workdir: { type: "string", description: "Working directory for the command. Defaults to the turn cwd." },
    tty: { type: "boolean", description: "True allocates a PTY for the command; false or omitted uses plain pipes." },
    yield_time_ms: { type: "number", description: "Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms." },
    max_output_tokens: { type: "number", description: "Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy." },
    shell: { type: "string", description: "Shell binary to launch. Defaults to the user's default shell." },
    login: { type: "boolean", description: "Request login-shell startup. Omit to inherit." },
    sandbox_permissions: { type: "string", enum: ["use_default", "require_escalated"], description: "Per-command sandbox override. Defaults to `use_default`; use `require_escalated` for unsandboxed execution." },
    justification: { type: "string", description: "User-facing approval question for `require_escalated`; omit otherwise." },
    prefix_rule: { type: "array", items: { type: "string" }, description: "Reusable approval prefix for `cmd`, only with `sandbox_permissions: \"require_escalated\"`; for example [\"git\", \"pull\"]." },
  }, ["cmd"]),
  async run(input, ctx) {
    if (input.cmd != null && typeof input.cmd !== "string") return fail("exec_command failed: cmd must be one string");
    const cmd: string = input.cmd ?? "";
    if (!cmd.trim()) return fail("exec_command failed: cmd is empty");
    const cwd = execCwd(ctx, input);
    const gone = goneCwd(ctx, cwd);
    if (gone) return fail(`exec_command failed: ${gone}`);
    // Models trained on Codex often send apply_patch through the shell.
    const sp = extractShellApplyPatch(cmd);
    if (sp) return runPatch(sp.patch, sp.cd ? atCwd(cwd, sp.cd) : cwd, ctx);
    const shell = execShell(input);
    // A heavy command waits for its slot first (src/tools/heavy.ts); the yield counts from its start.
    const slot = await takeFor(ctx, cmd);
    if (typeof slot === "string") return fail(slot === "steered" ? slotRefusal(slot) : `exec_command failed: ${slotRefusal(slot)}`);
    const t0 = Date.now();
    const job = startHeld({
      sessionId: ctx.sessionId, command: cmd, cwd, logDir: logDir(ctx), pty: !!input.tty,
      argv: [shell, input.login === false ? "-c" : "-lc", cmd], wrap: ctx.wrapSpawn, vars: true, callId: ctx.callId, handle: "num",
    }, slot);
    await waitJob(job, clamp(input.yield_time_ms, 10_000, 250, 30_000), ctx.signal);
    return ok(waitedLine(slot) + execResult(job, t0, outputBudget(input.max_output_tokens)));
  },
};

const write_stdin: Tool = {
  name: "write_stdin",
  // A wait polled again in a shell gets a line naming the wait tool (src/engine/wait-poll.ts); a write to a terminal
  // that runs with no sandbox is judged as the lines it types (src/tools/typed.ts), under the same input schema.
  urgent: "wait-poll,typed-lines-judged",
  resultCap: EXEC_CAP,
  readOnly: false,
  kind: "control",
  target: typedTarget,
  description: "Writes characters to an existing unified exec session and returns recent output.",
  input_schema: obj({
    session_id: { type: "number", description: "Identifier of the running unified exec session." },
    chars: { type: "string", description: "Bytes to write to stdin. Defaults to empty, which polls without writing." },
    yield_time_ms: { type: "number", description: "Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms by default." },
    max_output_tokens: { type: "number", description: "Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy." },
  }, ["session_id"]),
  async run(input, ctx) {
    const job = findJob(ctx.sessionId, Number(input.session_id));
    if (!job || (!running(job) && !hasUnread(job))) return fail(`write_stdin failed: Unknown process id ${input.session_id}${job ? `: it has ended${job.exitCode != null ? ` (exit code ${job.exitCode})` : ""}` : ""}`);
    const chars = String(input.chars ?? "");
    if (chars && job.pty) { const changed = typedWrite(job, chars); if (changed) return fail(`write_stdin failed: ${changed}`); }
    if (chars && !writeJob(job, chars)) {
      if (!job.pty) return fail("write_stdin failed: stdin is closed for this session; rerun exec_command with tty=true to keep stdin open");
    } else if (chars) typedWrote(job, chars);
    const t0 = Date.now();
    const wait = chars ? clamp(input.yield_time_ms, 250, 0, 30_000) : clamp(input.yield_time_ms, 5_000, 5_000, 300_000);
    await waitJob(job, wait, ctx.signal);
    return ok(execResult(job, t0, outputBudget(input.max_output_tokens)));
  },
};

export const applyPatchTool: Tool = {
  name: "apply_patch",
  inputAlias: { input: ["patch"] },
  readOnly: false,
  kind: "edit",
  cwdOf: shellCwd,
  description: "The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.",
  freeform: { syntax: "lark", definition: grammar },
  input_schema: obj({ input: { type: "string", description: "The entire contents of the apply_patch command" } }, ["input"]),
  run: (input, ctx) => runPatch(typeof input === "string" ? input : String(input.input ?? input.patch ?? ""), shellCwd(ctx), ctx),
};

const update_plan: Tool = {
  name: "update_plan",
  readOnly: false, kind: "own",
  description: "Updates the task plan.\nProvide an optional explanation and a list of plan items, each with a step and status.\nAt most one step can be in_progress at a time.\n",
  input_schema: obj({
    explanation: { type: "string", description: "Optional explanation for this plan update." },
    plan: {
      type: "array", description: "The list of steps",
      items: obj({ step: { type: "string", description: "Task step text." }, status: { type: "string", enum: ["pending", "in_progress", "completed"], description: "Step status." } }, ["step", "status"]),
    },
  }, ["plan"]),
  async run(input) {
    if (!Array.isArray(input.plan)) return fail("failed to parse function arguments: plan must be a list");
    if (input.plan.filter((p: any) => p.status === "in_progress").length > 1) return fail("At most one step can be in_progress at a time.");
    return ok("Plan updated");
  },
};

const request_user_input: Tool = {
  name: "request_user_input",
  readOnly: true,
  asksOwner: true,
  description: "Request user input for one to three short questions and wait for the response.",
  input_schema: obj({
    questions: {
      type: "array", description: "Questions to show the user. Prefer 1 and do not exceed 3",
      items: obj({
        id: { type: "string", description: "Stable identifier for mapping answers (snake_case)." },
        header: { type: "string", description: "Short header label shown in the UI (12 or fewer chars)." },
        question: { type: "string", description: "Single-sentence prompt shown to the user." },
        options: {
          type: "array",
          description: "Provide 2-3 mutually exclusive choices. Put the recommended option first and suffix its label with \"(Recommended)\". Do not include an \"Other\" option in this list; the client will add a free-form \"Other\" option automatically.",
          items: obj({ label: { type: "string", description: "User-facing label (1-5 words)." }, description: { type: "string", description: "One short sentence explaining impact/tradeoff if selected." } }, ["label", "description"]),
        },
      }, ["id", "header", "question", "options"]),
    },
  }, ["questions"]),
  async run(input, ctx) {
    const qs: Question[] = input.questions ?? [];
    if (!qs.length || qs.some((q) => !q.options?.length)) return fail("request_user_input requires non-empty options for every question");
    const g = await ask(ctx, qs);
    if (!g) return fail("request_user_input was interrupted before the user answered");
    const a = g.answers;
    const answers = Object.fromEntries(qs.map((q, i) => {
      const x = a[q.id] ?? a[String(i)] ?? { picked: [] };
      if (x.skipped) return [q.id, { answers: [], skipped_by_owner: true }];
      return [q.id, { answers: [...x.picked, ...(x.other?.trim() ? [`user_note: ${x.other.trim()}`] : [])] }];
    }));
    return { ...ok(ruledText(g, JSON.stringify({ answers }))), shown: shownOf(g) };
  },
};

// Codex's view_image: a local image into the context, for a model that
// inspects screenshots, plots or diagrams already on disk. A relative path is
// the shell's folder's.
const view_image: Tool = {
  name: "view_image",
  readOnly: true,
  description: "View a local image file from the filesystem when visual inspection is needed. Use this for images already available on disk.",
  input_schema: obj({ path: { type: "string", description: "Local filesystem path to an image file." } }, ["path"]),
  async run(input, ctx) {
    const raw = String(input?.path ?? "").trim();
    if (!raw) return fail("view_image needs a path");
    const p = realOf(atCwd(shellCwd(ctx), raw));
    // (The file is held for the read: what is read is the file that was judged.)
    const h = await hold(p, ctx, "read");
    if ("refused" in h) return fail(h.refused);
    try {
    let st;
    try { st = statSync(h.io); } catch { return fail(`unable to locate image at \`${p}\``); }
    if (!st.isFile()) return fail(`image path \`${p}\` is not a file`);
    { const held = heldFile(p); if (held) return fail(held); }
    const type = Bun.file(p).type;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(type)) return fail(`\`${p}\` is not a PNG, JPEG, GIF or WebP image (${type})`);
    if (st.size > 20 * 1024 * 1024) return fail(`\`${p}\` is ${(st.size / 1048576).toFixed(0)} MB; resize it (e.g. magick) and view the copy`);
    ctx.seen.set(p, st.mtimeMs);
    return { content: [{ type: "image", media_type: type, data: Buffer.from(await Bun.file(h.io).arrayBuffer()).toString("base64"), path: p }] };
    } finally { h.close(); }
  },
};

export const gptTools: Tool[] = [
  exec_command, write_stdin, applyPatchTool, update_plan, request_user_input, view_image,
  skillTool("skill", "name", "arguments"),
];

