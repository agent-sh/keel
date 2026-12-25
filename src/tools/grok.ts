// Workspace tools from Grok Build 1.0.97's inference request. The model names
// the same inputs whether it calls a tool directly or inside run_code.
import { basename } from "node:path";
import { claudeTools } from "./claude.ts";
import { fileOf, readFile, ripgrep, writeFile } from "./files.ts";
import { headTail, runShell, shellCwd, shellOutput, syntaxBash } from "./shell.ts";
import { findJob, jobsOf, running, taskEnd, waitJob, type TaskEnd } from "./jobs.ts";
import { readJobLog } from "./terminal.ts";
import { fail, ok, type Tool } from "./types.ts";

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });
const text = { type: "string" };
const optionalText = { type: ["string", "null"] };
const integer = { type: "integer" };
const edit = claudeTools.find((t) => t.name === "Edit")!;
const write = claudeTools.find((t) => t.name === "Write")!;
const stop = claudeTools.find((t) => t.name === "TaskStop")!;

const terminal: Tool = {
  name: "run_terminal_command", kind: "shell", readOnly: false, cwdOf: shellCwd, tracesChecks: true,
  syntaxShell: () => syntaxBash(),
  autoShell: ({ command, ...options }) => typeof command === "string" ? { command, interpreter: "bash -c", options } : undefined,
  description: "Run a bash command. block_until_ms defaults to 30000. Set 0 to start in the background. A command still running returns its task ID and log file.",
  input_schema: obj({ command: text, description: text, block_until_ms: { type: ["integer", "null"], minimum: 0 } }, ["command", "description"]),
  async run(input, ctx) {
    if (typeof input.command !== "string" || !input.command.trim()) return fail("Give a command to run.");
    const ms = Math.min(input.block_until_ms ?? 30_000, 36_000_000);
    const r = await runShell(ctx, { command: input.command, description: input.description, timeoutMs: ms, background: ms === 0, onTimeout: "background" });
    if (r.state === "refused") return fail(r.error);
    if (r.state === "running") {
      const sofar = headTail(r.output.trimEnd(), 20_000);
      return ok(`Task ${r.job.id} is running. Output file: ${r.job.log}${sofar ? `\n${sofar}` : ""}`);
    }
    const failed = !!r.signal || r.exitCode !== 0;
    const output = shellOutput(ctx, r, 20_000, failed);
    const status = r.signal ? `Signal ${r.signal}` : `Exit code ${r.exitCode}`;
    const result = `${status}${output ? `\n${output}` : ""}${r.cwdNote ? `\n${r.cwdNote}` : ""}`;
    return failed ? fail(result) : ok(result);
  },
};

const read: Tool = {
  name: "read_file", peerName: "grok:read_file", readOnly: true, resultCap: Infinity,
  description: "Read a file by target_file. Text starts at offset (line 1 by default) for up to limit lines (default 1000). For PDFs, pages selects a range and format is image or text.",
  input_schema: obj({ target_file: text, offset: { type: "integer", default: 1 }, limit: integer, pages: optionalText, format: optionalText }, ["target_file"]),
  async run(input, ctx) {
    const at = fileOf(input, "target_file", ctx);
    if ("error" in at) return fail(at.error);
    if (input.format != null && input.format !== "image" && input.format !== "text") return fail("format takes image or text.");
    const whole = ["SKILL.md", "AGENTS.md", "CLAUDE.md"].includes(basename(at.p));
    const first = whole ? 1 : Math.max(1, input.offset ?? 1);
    const r = await readFile(at.p, ctx, { offset: first, limit: whole ? undefined : (input.limit ?? 1000), unasked: input.limit == null, raw: true, pages: input.pages, pdfFormat: input.format ?? "image", notebookJson: true });
    // The page reader keeps numbered lines internally. Grok marks the first
    // line of its page and every tenth line in the result it gives the model.
    const content = typeof r.content === "string" && !r.error && !at.p.toLowerCase().endsWith(".pdf")
      ? r.content.replace(/^(\d+)\t/gm, (_, n) => Number(n) === first || Number(n) % 10 === 0 ? `${n}→` : "")
      : r.content;
    return { content, is_error: r.error, shown: r.shown };
  },
};

const replace: Tool = {
  ...edit, name: "search_replace",
  description: "Replace old_string with new_string in file_path. The match must be unique unless replace_all is true. An empty old_string creates a new file.",
  input_schema: obj({ file_path: text, old_string: text, new_string: text, replace_all: { type: "boolean", default: false } }, ["file_path", "old_string", "new_string"]),
  async run(input, ctx) {
    if (input.old_string !== "") return edit.run(input, ctx);
    const at = fileOf(input, "file_path", ctx);
    if ("error" in at) return fail(at.error);
    const refused = await writeFile(at.p, input.new_string, ctx, true);
    return refused ? fail(refused) : ok(`Created ${at.p}`);
  },
};

const grep: Tool = {
  name: "grep", readOnly: true, description: "Search file contents with ripgrep. path defaults to the workspace. Matching lines include their numbers.",
  input_schema: obj({ pattern: text, path: optionalText, glob: optionalText, "-B": integer, "-A": integer, "-C": integer, "-i": { type: "boolean", default: false }, type: optionalText, head_limit: integer, multiline: { type: "boolean" } }, ["pattern"]),
  async run(input, ctx) {
    const r = await ripgrep({ pattern: input.pattern, path: input.path, glob: input.glob, type: input.type, mode: "content", lineNumbers: true, ignoreCase: input["-i"], before: input["-B"], after: input["-A"], context: input["-C"], headLimit: input.head_limit ?? 200, multiline: input.multiline }, ctx);
    return { content: r.text, is_error: r.error };
  },
};

const taskOutput: Tool = {
  name: "get_command_or_subagent_output", readOnly: true,
  description: "Read the status and output of this session's shell tasks. Omit task_ids to list background tasks. timeout_ms optionally waits for completion.",
  input_schema: obj({ task_ids: { type: "array", items: text, default: [] }, timeout_ms: { type: ["integer", "null"], minimum: 0, maximum: 3600000 } }, []),
  async run(input, ctx) {
    const ids: string[] = input.task_ids ?? [];
    const jobs = ids.length ? ids.map((id) => findJob(ctx.sessionId, id)) : jobsOf(ctx.sessionId).filter((j) => j.background);
    const ms = Math.min(input.timeout_ms ?? 0, 3_600_000);
    const ends: Record<string, TaskEnd> = {};
    const liveIds = new Set<string>();
    const missingIds = new Set<string>();
    const rows = await Promise.all(jobs.map(async (j, i) => {
      if (!j) {
        missingIds.add(ids[i]!);
        return `Unknown task ${ids[i]}`;
      }
      if (ms > 0 && running(j)) await waitJob(j, ms, ctx.signal);
      const live = running(j);
      if (live) liveIds.add(j.id);
      else {
        liveIds.delete(j.id);
        ends[j.id] = taskEnd(j);
      }
      const status = `Task ${j.id}: ${live ? "running" : j.signal ? `signal ${j.signal}` : `exit ${j.exitCode}`}\nOutput file: ${j.log}`;
      if (!ids.length) return status;
      const first = readJobLog(ctx.spillDir, ctx.sessionId, j.id, 0);
      if (!first || first.missing) return `${status}\nOutput log unavailable.`;
      const tail = first.to < first.size ? readJobLog(ctx.spillDir, ctx.sessionId, j.id, 0, first.size) : null;
      return `${status}\n${headTail(tail ? `${first.text}\n…\n${tail.text}` : first.text, 20_000)}`;
    }));
    return { ...ok(rows.join("\n\n") || "No shell tasks."), shown: { task_ends: ends, task_running: liveIds.size, task_missing: missingIds.size } };
  },
};

export const grokTools: Tool[] = [
  terminal, read, replace, grep,
  { ...write, name: "write", description: "Write content to file_path, creating the parent directories. Read an existing file before overwriting it." },
  { ...stop, name: "kill_command_or_subagent", description: "Stop this session's background shell task by task_id.", input_schema: obj({ task_id: text }, ["task_id"]) },
  taskOutput,
];
