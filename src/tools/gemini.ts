// The tool profile Gemini models are trained on: Gemini CLI's names and
// shapes (packages/core/src/tools/definitions/model-family-sets/gemini-3.ts).
import { readdirSync, statSync } from "node:fs";
import { heldFile } from "../core/store-files.ts";
import { decodeText } from "../core/text.ts";
import { join } from "node:path";
import { notFound } from "./missing.ts";
import { abs, changing, editFile, editShown, fileOf, globCall, guardOverwrite, hold, lineRange, mtime, mtimeOf, numbered, readFile, ripgrep, textPage, WHOLE_FILE_BYTES, withoutLines, writeFile, type ReadResult } from "./files.ts";
import { GEMINI_RAW } from "./reading.ts";
import { sizeWords } from "./blob.ts";
import { answerText, ask, ruledText, shownOf, type Question } from "./interact.ts";
import { jobsOf, running, waitJob } from "./jobs.ts";
import { memoryWords } from "./job-slice.ts";
import { noMatch } from "./no-match.ts";
import { headTail, runShell, shellCwd, shellOutput, syntaxBash } from "./shell.ts";
import { skillTool } from "./skills.ts";
import { fail, ok, type Tool } from "./types.ts";
import { fetched, fetchFor, webSearch } from "./web.ts";

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });

const run_shell_command: Tool = {
  name: "run_shell_command",
  // A wait polled again in a shell gets a line naming the wait tool (src/engine/wait-poll.ts); a background
  // command's end starts a turn of its idle session, and an agent waits on one it started.
  urgent: "command-end-wakes-serve-held,slot-steer",
  readOnly: false,
  kind: "shell",
  cwdOf: (ctx, input) => input?.dir_path ? abs(input.dir_path, ctx) : shellCwd(ctx),
  tracesChecks: true, // runs on runShell (src/tools/shell.ts)
  syntaxShell: () => syntaxBash(),
  autoShell: ({ command, ...options }) => typeof command === "string" ? { command, interpreter: "bash -c", options } : undefined,
  description:
    "Executes a given shell command as `bash -c <command>`. Set is_background for servers and watchers; " +
    "a command still running after 5 minutes moves to the background, and its end wakes you with a notice " +
    "(where your tools run on another machine it does not: wait for it there with a command). As an agent, your report " +
    "waits for a background command's end unless it serves: listens on a port or a socket and sits idle " +
    "(a container's published port is not seen, so start a container with -d). " +
    "The result gives Output, Exit Code and Background PIDs.",
  input_schema: obj({
    command: { type: "string", description: "Exact bash command to execute as `bash -c <command>`" },
    description: { type: "string", description: "Brief description of the command for the user." },
    dir_path: { type: "string", description: "Optional: the absolute path of the directory to run the command in." },
    is_background: { type: "boolean", description: "Set to true if this command should be run in the background (e.g. for long-running servers or watchers). The command will be started, allowed to run for a brief moment to check for immediate errors, and then moved to the background." },
    delay_ms: { type: "integer", description: "Optional. Delay in milliseconds to wait after starting the process in the background. Useful to allow the process to start and generate initial output before returning." },
  }, ["command"]),
  async run(input, ctx) {
    if (input.command != null && typeof input.command !== "string") return fail("command must be one string.");
    const command = String(input.command ?? "");
    // A background start with a delay runs in front for that long, then moves behind.
    const delay = input.is_background ? Math.max(0, Number(input.delay_ms) || 0) : 0;
    const r = await runShell(ctx, {
      command, description: input.description, cwd: input.dir_path ? abs(input.dir_path, ctx) : undefined,
      timeoutMs: delay || 300_000, background: !!input.is_background && !delay, onTimeout: "background", handle: "pid",
    });
    if (r.state === "refused") return fail(r.error);
    if (r.state === "running") {
      return ok(`${r.movedBy === "steer" ? "The owner wrote to you while the command ran, so it was moved to the background; it still runs, and you are told when it ends." : r.movedBy ? "The owner moved the command to the background; it still runs, and you are told when it ends." : "Command moved to the background."}\nBackground PIDs: ${r.job.pid}\nOutput file: ${r.job.log}${r.output.trim() ? `\nOutput so far: ${headTail(r.output, 2000)}` : ""}`);
    }
    const failed = (r.exitCode !== 0 && !noMatch(command, r.exitCode)) || !!r.signal;
    // A long command takes from its output's room: past the engine's cap the result would be cut a second time.
    const room = Math.max(10_000, 30_000 - command.length - r.job.cwd.length);
    const lines = [`Command: ${command}`, `Directory: ${r.job.cwd}`, `Output: ${shellOutput(ctx, r, room, failed) || "(empty)"}`, `Exit Code: ${r.exitCode ?? "(none)"}`];
    if (r.signal) lines.push(`Signal: ${r.signal}`);
    if (r.job.oom) lines.push(memoryWords(r.job.oom, r.job.oomCap));
    if (r.cwdNote) lines.push(r.cwdNote);
    return { content: lines.join("\n"), is_error: failed };
  },
};

const read_file: Tool = {
  name: "read_file",
  // A long text file comes back as a reader's compiled reading unless `raw` asks for the file itself (src/tools/reading.ts).
  urgent: "read-through-reader",
  inputAlias: { file_path: ["path"] },
  readOnly: true,
  resultCap: Infinity, // it pages the file itself, as Read does
  description: "Reads and returns the content of a specified file. Use start_line and end_line for targeted reads of long files. Handles text, images and PDF files. " +
    "A long text file is read for you by a reader model and comes back as a compiled reading: what the file is, its parts with their line ranges, what matters for your aim, " +
    "and the file's own lines (as `N<tab>text`) where you need exact text. Say what you want from the file in `for`. Set raw to true to get the file's content itself: " +
    "do that for the lines you will change when the reading does not show them, and for a text you must follow to the letter. " +
    "Prose, instruction files and logs (.md, .txt, .rst, .log, AGENTS, CLAUDE, GEMINI), a saved tool output and files your task names come back as they are; raw: false asks for a reading of one.",
  input_schema: obj({
    file_path: { type: "string", description: "The path to the file to read." },
    start_line: { type: "integer", description: "Optional: the 1-based line number to start reading from." },
    end_line: { type: "integer", description: "Optional: the 1-based line number to end reading at (inclusive)." },
    raw: { type: "boolean", description: "Optional: true for the file's own content instead of a compiled reading (lines you will change or must see exactly); false for a compiled reading of a file that would come back as it is." },
    for: { type: "string", description: "Optional: what you want from the file, in a sentence: the reader looks for that and shows the lines it needs." },
  }, ["file_path"]),
  async run(input, ctx) {
    const at = fileOf(input, "file_path", ctx);
    if ("error" in at) return fail(at.error);
    const p = at.p;
    const s = Number(input.start_line) || undefined;
    const e = Number(input.end_line) || undefined;
    const asked = { raw: typeof input.raw === "boolean" ? input.raw : undefined, aim: input.for, form: GEMINI_RAW };
    const page = (r: ReadResult) => ({ content: r.content, is_error: r.error, ...(r.shown ? { shown: r.shown } : {}) });
    const limit = e ? e - (s ?? 1) + 1 : undefined;
    if (limit !== undefined && limit < 1) return fail(`end_line ${e} is before start_line ${s}: no line is in that range. Leave end_line out to read on from start_line.`);
    // (A PDF's lines are its text's, not the file's.)
    if (p.toLowerCase().endsWith(".pdf")) return page(await readFile(p, ctx, { ...asked, offset: s, limit }));
    if (s || e) {
      if (mtime(p) === -1) return fail(notFound(p, ctx.cwd));
      { const held = heldFile(p); if (held) return fail(held); }
      // (The file is held for the read: what is read is the file that was judged.)
      const h = await hold(p, ctx, "read");
      if ("refused" in h) return fail(h.refused);
      if (!h.existed) { h.close(); return fail(notFound(p, ctx.cwd)); }
      try {
      if (Bun.file(h.io).size > WHOLE_FILE_BYTES) {
        // Too large to read whole: only the lines up to the range's end are read.
        const r = await lineRange(p, { offset: s ?? 1, limit, form: GEMINI_RAW, signal: ctx.signal });
        if (r.stopped) return fail(`The read of ${p} was stopped before it reached line ${s ?? 1}.`);
        if (r.past) { ctx.seen.set(p, mtime(p)); return fail(`${p} has ${r.total} lines; line ${s} is past the end.`); }
        return page(await textPage(p, ctx, mtime(p), r, { ...asked, first: s ?? 1, total: r.total }));
      }
      const { text } = decodeText(new Uint8Array(await Bun.file(h.io).arrayBuffer()));
      // As a whole read says it: an empty file has no line 1 to be past.
      if (!text) { ctx.seen.set(p, mtime(p)); return ok(`${p} exists but is empty.`); }
      const r = numbered(text, { offset: s, limit, form: GEMINI_RAW });
      // The same answer as for a file read in chunks: a start past the end is said, not an empty success.
      if (s && s > r.total) { ctx.seen.set(p, mtime(p)); return fail(`${p} has ${r.total} lines; line ${s} is past the end.`); }
      return page(await textPage(p, ctx, mtime(p), r, { ...asked, first: s ?? 1, total: r.total }));
      } finally { h.close(); }
    }
    return page(await readFile(p, ctx, asked));
  },
};

const write_file: Tool = {
  name: "write_file",
  inputAlias: { file_path: ["path"], content: ["file_text"] },
  readOnly: false,
  kind: "edit",
  description: "Writes the complete content to a file, automatically creating missing parent directories. Overwrites existing files. Best for new or small files; use 'replace' for targeted edits.",
  input_schema: obj({
    file_path: { type: "string", description: "Path to the file." },
    content: { type: "string", description: "The content to write to the file. Do not use omission placeholders; provide complete literal content." },
  }, ["file_path", "content"]),
  async run(input, ctx) {
    const at = fileOf(input, "file_path", ctx);
    if ("error" in at) return fail(at.error);
    const p = at.p;
    return changing([p], ctx.signal, async () => {
      const existed = (await mtimeOf(p)) !== -1;
      const g = await guardOverwrite(p, ctx);
      if (g) return fail(g);
      { const no = await writeFile(p, String(input.content ?? ""), ctx); if (no) return fail(no); }
      return ok(existed ? `Successfully overwrote file: ${p}.` : `Successfully created and wrote to new file: ${p}.`);
    });
  },
};

const replace: Tool = {
  name: "replace",
  // A change of lines the session has only a reader's reading of is refused, and applied when the same change is sent again (src/tools/reading.ts editGuard).
  urgent: "edit-after-reading",
  inputAlias: { file_path: ["path"] },
  inputOptional: ["instruction"], // the run reads no instruction
  readOnly: false,
  kind: "edit",
  description:
    "Replaces text within a file. By default, the tool expects to find and replace exactly ONE occurrence of `old_string`. " +
    "Set `allow_multiple` to replace every occurrence. Include enough surrounding context to target one place. " +
    "Of a file you have as a compiled reading, change the lines it shows with their numbers; read other lines with read_file and raw first.",
  input_schema: obj({
    file_path: { type: "string", description: "The path to the file to modify." },
    instruction: { type: "string", description: "A clear, semantic instruction for the code change." },
    old_string: { type: "string", description: "The exact literal text to replace, including whitespace and indentation." },
    new_string: { type: "string", description: "The exact literal text to replace `old_string` with." },
    allow_multiple: { type: "boolean", description: "If true, the tool will replace all occurrences of `old_string`." },
  }, ["file_path", "instruction", "old_string", "new_string"]),
  async run(input, ctx) {
    const at = fileOf(input, "file_path", ctx);
    if ("error" in at) return fail(at.error);
    const p = at.p;
    if (input.old_string === "" && mtime(p) === -1) {
      { const no = await writeFile(p, String(input.new_string ?? ""), ctx); if (no) return fail(no); }
      return ok(`Created new file: ${p} with provided content.`);
    }
    const r = await editFile(p, String(input.old_string ?? ""), String(input.new_string ?? ""), !!input.allow_multiple, ctx, GEMINI_RAW);
    if ("error" in r) return fail(`Failed to edit: ${r.error}`);
    return { ...ok(`Successfully modified file: ${p}.${r.ok}`), shown: editShown(r.before, String(input.old_string ?? "")) };
  },
};

const glob: Tool = {
  name: "glob",
  readOnly: true,
  description: "Efficiently finds files matching specific glob patterns (e.g., `src/**/*.ts`, `**/*.md`), returning absolute paths sorted by modification time (newest first).",
  input_schema: obj({
    pattern: { type: "string", description: "The glob pattern to match against (e.g., '**/*.py', 'docs/*.md')." },
    dir_path: { type: "string", description: "Optional: the absolute path to the directory to search within." },
    case_sensitive: { type: "boolean" },
    respect_git_ignore: { type: "boolean" },
  }, ["pattern"]),
  async run(input, ctx) {
    const root = input.dir_path ? abs(input.dir_path, ctx) : ctx.cwd;
    const r = await globCall(String(input.pattern ?? ""), input.dir_path, ctx, 200);
    if ("error" in r) return fail(r.error);
    const stopped = r.stopped ? `\n(${r.stopped})` : "";
    if (!r.files.length) return ok(`No files found matching pattern "${input.pattern}" within ${root}${stopped}`);
    // A scan cut at its ceiling orders only what it examined, and says so.
    const order = r.ceiling ? "newest first among the matches examined" : "sorted by modification time (newest first)";
    return ok(`Found ${r.files.length}${r.truncated ? "+" : ""} file(s) matching "${input.pattern}" within ${root}, ${order}:\n${r.files.join("\n")}${r.ceiling ? `\n(${r.ceiling})` : ""}${stopped}`);
  },
};

const grep_search: Tool = {
  name: "grep_search",
  readOnly: true,
  description: "Searches for a regular expression pattern within file contents (ripgrep). Returns matching lines with file paths and line numbers.",
  input_schema: obj({
    pattern: { type: "string", description: "The pattern to search for (Rust-flavored regex by default)." },
    dir_path: { type: "string", description: "Directory or file to search. Defaults to the working directory." },
    include_pattern: { type: "string", description: "Glob pattern to filter files (e.g., '*.ts', 'src/**')." },
    exclude_pattern: { type: "string", description: "Regex to exclude matching lines from the results." },
    names_only: { type: "boolean", description: "Only return file paths." },
    case_sensitive: { type: "boolean", description: "Case-sensitive search (default false)." },
    fixed_strings: { type: "boolean", description: "Treat pattern as a literal string." },
    context: { type: "integer" }, after: { type: "integer" }, before: { type: "integer" },
    no_ignore: { type: "boolean", description: "Also search the files that ignore files (.gitignore, .ignore) leave out." },
    max_matches_per_file: { type: "integer", description: "Maximum matching lines to return from each file." },
    total_max_matches: { type: "integer", description: "Maximum total matches to return (default 100)." },
  }, ["pattern"]),
  async run(input, ctx) {
    const r = await ripgrep({
      pattern: String(input.pattern ?? ""), path: input.dir_path, glob: input.include_pattern, fixed: input.fixed_strings,
      mode: input.names_only ? "files_with_matches" : "content", ignoreCase: input.case_sensitive !== true,
      context: input.context, after: input.after, before: input.before,
      noIgnore: String(input.no_ignore) === "true", perFile: input.max_matches_per_file, headLimit: Number(input.total_max_matches) || 100,
    }, ctx);
    const left = input.exclude_pattern && !r.error ? await withoutLines(r.text, String(input.exclude_pattern), ctx) : r;
    return { content: left.text, is_error: left.error };
  },
};

const list_directory: Tool = {
  name: "list_directory",
  readOnly: true,
  inputOptional: ["dir_path"], // the run lists the working directory without it
  description: "Lists the names of files and subdirectories directly within a specified directory path.",
  input_schema: obj({
    dir_path: { type: "string", description: "The path to the directory to list" },
    ignore: { type: "array", items: { type: "string" }, description: "List of glob patterns to ignore" },
  }, ["dir_path"]),
  async run(input, ctx) {
    const dir = abs(String(input.dir_path ?? "."), ctx);
    // (The folder is held while it is listed: the folder that was judged, not what its name is by now.)
    const h = await hold(dir, input.dir_path ? ctx : { judged: [dir] }, "read");
    if ("refused" in h) return fail(h.refused);
    let rows: { n: string; d: boolean }[];
    try {
      let names: string[];
      try { names = readdirSync(h.io); } catch { return fail(`Directory not found or not readable: ${dir}`); }
      const ign = (input.ignore ?? []).map((g: string) => new Bun.Glob(g));
      rows = names.filter((n) => !ign.some((g: any) => g.match(n))).map((n) => {
        let d = false;
        try { d = statSync(join(h.io, n)).isDirectory(); } catch {}
        return { n, d };
      }).sort((a, b) => Number(b.d) - Number(a.d) || a.n.localeCompare(b.n));
    } finally { h.close(); }
    return ok(`Directory listing for ${dir}:\n${rows.map((r) => (r.d ? `[DIR] ${r.n}` : r.n)).join("\n")}`);
  },
};

const write_todos: Tool = {
  name: "write_todos",
  readOnly: false, kind: "own",
  description: "Keeps the list of subtasks for a complex request, shown to the user. Send the whole list each time; one task in_progress at a time.",
  input_schema: obj({
    todos: {
      type: "array", description: "The complete list of todo items. This will replace the existing list.",
      items: obj({
        description: { type: "string", description: "The description of the task." },
        status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"], description: "The current status of the task." },
      }, ["description", "status"]),
    },
  }, ["todos"]),
  async run(input) {
    const t: any[] = input.todos ?? [];
    return ok(`Successfully updated the todo list. The current list is now:\n${t.map((x, i) => `${i + 1}. [${x.status}] ${x.description}`).join("\n")}`);
  },
};

const google_web_search: Tool = {
  name: "google_web_search",
  readOnly: true,
  web: { search: true },
  description: "Searches the web and returns results with titles, URLs and snippets. Follow up with 'web_fetch' to read a result.",
  input_schema: obj({ query: { type: "string", description: "The search query to find information on the web." } }, ["query"]),
  async run(input, ctx) {
    const r = await webSearch(String(input.query ?? ""), {}, ctx.signal);
    return { content: r.text, is_error: r.error };
  },
};

// The URLs a web_fetch prompt names, as the tool fetches them.
const promptUrls = (prompt: unknown) => [...new Set(String(prompt ?? "").match(/https?:\/\/[^\s<>"')\]]+/g) ?? [])].slice(0, 20);

const web_fetch: Tool = {
  name: "web_fetch",
  readOnly: true,
  web: { fetches: (input) => promptUrls(input?.prompt), links: true, public: (input, own) => !promptUrls(input?.prompt).some(own) },
  description: "Fetches up to 20 URLs named in the prompt (http/https) and answers the prompt from their content.",
  input_schema: obj({
    prompt: { type: "string", description: "A prompt that includes the URL(s) (up to 20) to fetch and what to look for." },
  }, ["prompt"]),
  async run(input, ctx) {
    const urls = promptUrls(input.prompt);
    if (!urls.length) return fail("The prompt must contain at least one URL starting with http:// or https://.");
    const got = await Promise.all(urls.map(async (u) => {
      const r: Awaited<ReturnType<typeof fetchFor>> = await fetchFor(u, String(input.prompt), ctx).catch((e) => ({ text: String(e.message), error: true }));
      return { ...r, text: `--- ${u} ---\n${r.text}` };
    }));
    return fetched({ text: got.map((r) => r.text).join("\n\n"), images: got.flatMap((r) => r.images ?? []), files: got.flatMap((r) => r.files ?? []) });
  },
};

const ask_user: Tool = {
  name: "ask_user",
  readOnly: true,
  asksOwner: true,
  description: "Ask the user one or more questions to gather preferences or clarify requirements, and wait for the answers.",
  input_schema: obj({
    questions: {
      type: "array", minItems: 1, maxItems: 4,
      items: obj({
        question: { type: "string", description: "The complete question to ask the user." },
        header: { type: "string", description: "Very short label (max 16 chars)." },
        type: { type: "string", enum: ["choice", "text", "yesno"], description: "Question type (default choice)." },
        options: { type: "array", items: obj({ label: { type: "string" }, description: { type: "string" } }, ["label", "description"]) },
        multiSelect: { type: "boolean" },
        placeholder: { type: "string" },
      }, ["question", "header", "type"]),
    },
  }, ["questions"]),
  async run(input, ctx) {
    const qs: Question[] = (input.questions ?? []).map((q: any, i: number) => ({
      id: String(i), ...q, options: q.type === "yesno" ? [{ label: "Yes" }, { label: "No" }] : q.options ?? [],
    }));
    const g = await ask(ctx, qs);
    if (!g) return fail("The user did not answer; the turn was interrupted.");
    const a = g.answers;
    return { ...ok(ruledText(g, JSON.stringify({ answers: Object.fromEntries(qs.map((q) => [q.id, answerText(a[q.id] ?? { picked: [] })])) }))), shown: shownOf(g) };
  },
};

// Gemini CLI's background process tools (tools/shellBackgroundTools.ts).
const list_background_processes: Tool = {
  name: "list_background_processes",
  readOnly: true,
  description: "Lists all active and recently completed background shell processes orchestrating by the agent.",
  input_schema: { type: "object", properties: {} },
  async run(_input, ctx) {
    const js = jobsOf(ctx.sessionId).filter((j) => j.background || j.ended === undefined);
    if (!js.length) return ok("No background processes found.");
    return ok(js.map((j) => `- [PID ${j.pid}] ${running(j) ? "RUNNING" : "EXITED"}: \`${j.command}\`${j.exitCode != null ? ` (Exit Code: ${j.exitCode})` : ""}${j.signal ? ` (Signal: ${j.signal})` : ""}`).join("\n"));
  },
};

// How much of a log's end is read for its last lines: a log can grow to gigabytes.
const LOG_TAIL = 1 << 20;
const read_background_output: Tool = {
  name: "read_background_output",
  readOnly: true,
  description: "Reads the output log of a background shell process. Support reading tail snapshot.",
  input_schema: obj({
    pid: { type: "integer", description: "The process ID (PID) of the background process to inspect." },
    lines: { type: "integer", minimum: 1, description: "Optional. Number of lines to read from the end of the log. Defaults to 100." },
    delay_ms: { type: "integer", description: "Optional. Delay in milliseconds to wait before reading the output. Useful to allow the process to start and generate initial output." },
  }, ["pid"]),
  async run(input, ctx) {
    const j = jobsOf(ctx.sessionId).find((x) => x.pid === Number(input.pid));
    if (!j) return fail(`Access denied. Background process ID ${input.pid} not found in this session's history.`);
    if (Number(input.delay_ms) > 0) await waitJob(j, Number(input.delay_ms), ctx.signal);
    let text: string, size: number;
    try {
      const f = Bun.file(j.log);
      size = (await f.stat()).size;
      text = await f.slice(Math.max(0, size - LOG_TAIL), size).text();
    } catch { return ok(`No output log found for process ID ${j.pid}. It might not have produced output or was cleaned up.`); }
    if (!text) return ok("Log is empty.");
    const all = text.replace(/\n$/, "").split("\n");
    const n = Math.max(1, Number(input.lines) || 100);
    if (size > LOG_TAIL) {
      // (The first line is the rest of one the cut went through, unless it is all there is.)
      const last = (all.length > 1 ? all.slice(1) : [all[0]!.replace(/^\uFFFD+/, "")]).slice(-n);
      return ok(`Showing last ${last.length} lines of a log of ${sizeWords(size)}, all of it in ${j.log}:\n${last.join("\n")}`);
    }
    return ok(`${n < all.length ? `Showing last ${n} of ${all.length} lines:` : "Full Log Output:"}\n${all.slice(-n).join("\n")}`);
  },
};

export const geminiTools: Tool[] = [
  run_shell_command, list_background_processes, read_background_output, read_file, write_file, replace, glob, grep_search, list_directory, write_todos,
  google_web_search, web_fetch, ask_user,
  skillTool("activate_skill", "name", null, "Activates a skill listed in the system prompt by name and returns its instructions."),
];

