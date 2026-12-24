// A tool call as one line of what it does, as the transcript renders it: one kind per tool name of
// every family, and the verb a line starts with. The page (ui/src/lib/tools.ts) and the daemon's
// "now" line of an agent (src/automation/now.ts) say a call in the same words.

export type ToolKind = "shell" | "stdin" | "task-output" | "read" | "edit" | "write" | "patch" | "notebook" | "search" | "glob" | "list"
  | "web" | "fetch" | "plan" | "ask" | "skill" | "mcp" | "stop" | "other";

export const KINDS: Record<string, ToolKind> = {
  // (Codex's shell tools by their names in its transcript: shell, shell_command, local_shell, container.exec.)
  run_terminal_command: "shell", get_command_or_subagent_output: "task-output", kill_command_or_subagent: "stop", grep: "search", search_replace: "edit", write: "write",
  Bash: "shell", exec_command: "shell", run_shell_command: "shell", shell: "shell", shell_command: "shell", local_shell: "shell", "container.exec": "shell", write_stdin: "stdin", TaskStop: "stop",
  Read: "read", read_file: "read", Edit: "edit", replace: "edit", Write: "write", write_file: "write",
  apply_patch: "patch", NotebookEdit: "notebook", Grep: "search", grep_search: "search", Glob: "glob", glob: "glob",
  list_directory: "list", WebSearch: "web", google_web_search: "web", WebFetch: "fetch", web_fetch: "fetch",
  TodoWrite: "plan", update_plan: "plan", write_todos: "plan", AskUserQuestion: "ask", request_user_input: "ask", ask_user: "ask",
  Skill: "skill", skill: "skill", activate_skill: "skill", search_tool: "mcp", search_tools: "mcp", ToolSearch: "mcp", mcp_call: "mcp", use_tool: "mcp", keel__run_on: "shell", keel__session_send: "other", keel__sessions_list: "other", keel__machines_list: "other", keel__send_files: "other",
};
export const toolKind = (name: string): ToolKind => KINDS[name] ?? (name.includes("__") ? "mcp" : "other");
// A field of a call's input as text: a model can send a number, a list or an object where a tool takes
// words. A refused call is stored as it was sent, and its line is still drawn.
export const asText = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : JSON.stringify(v));
export const shortPath = (p: string, cwd?: string) => (cwd && p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p.replace(/^\/home\/[^/]+/, "~"));

// A tool call as one line of what it does: "Running bun test", "Editing src/a.ts".
const VERB: Partial<Record<ToolKind, string>> = {
  shell: "Running", read: "Reading", edit: "Editing", write: "Writing", patch: "Patching",
  search: "Searching", glob: "Finding", list: "Listing", web: "Searching the web for", fetch: "Fetching", plan: "Planning",
  ask: "Asking you", skill: "Using skill", mcp: "Calling",
};

export const isTerminalPoll = (name: string, input: unknown): boolean =>
  toolKind(name) === "task-output" || (name === "write_stdin" && !(input as { chars?: string } | null)?.chars);

export function taskOutputTarget(ids: unknown): string {
  const tasks = Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string" && id))] : [];
  if (!tasks.length) return "background tasks";
  if (tasks.length > 1) return `${tasks.length} tasks`;
  const id = tasks[0]!;
  return `task ${id.length <= 96 ? id : `${id.slice(0, 72)}…${id.slice(-12)}`}`;
}

// The check succeeded independently of the jobs it inspected. Only recorded
// statuses supply these counts, since the log itself can print any exit code.
export function taskOutputSummary(value: unknown, attentionOnly = false): string {
  const shown = value as { task_ends?: Record<string, unknown>; task_running?: number; task_missing?: number } | undefined;
  if (!shown?.task_ends) return "";
  const ends = Object.values(shown.task_ends);
  const running = shown.task_running ?? 0;
  const missing = shown.task_missing ?? 0;
  const passed = ends.filter(end => end === 0).length;
  const failures = ends.filter(end => typeof end === "number" && end !== 0);
  const stopped = ends.filter(end => end === "stopped").length;
  const unknown = ends.filter(end => end === "unknown").length;
  if (attentionOnly && !failures.length && !stopped && !unknown && !missing) return "";
  if (shown.task_running === 0 && shown.task_missing === 0 && !ends.length) return "no tasks";
  return [
    failures.length === 1 ? `exit ${failures[0]}` : failures.length && `${failures.length} failed`,
    stopped && `${stopped} stopped`, running && `${running} running`, passed && `${passed} passed`,
    unknown && `${unknown} ended without an exit code`, missing && `${missing} not found`,
  ].filter(Boolean).join(", ");
}

export function taskCheckNotice(ids: unknown, shown: unknown): string | undefined {
  const outcome = taskOutputSummary(shown, true);
  return outcome ? `Checked output from ${taskOutputTarget(ids)} · ${outcome}` : undefined;
}

export const isGptShell = (name?: string) => name === "exec_command" || name === "write_stdin";

// The process status precedes stdout. A command may itself print an exit code or a session ID.
// A queued Keel command starts with its wait notice. Older Codex records start with "Exit code:".
const GPT_STATUS = /^(?:\[Waited [^\r\n]+ for a heavy-command slot [^\r\n]*\]\r?\n)?(?:Chunk ID:[^\r\n]*\r?\n(?:Wall time:[^\r\n]*\r?\n)?(?:Process exited with code (-?\d+)|Process running with session ID (\d+))|Exit code: (-?\d+))(?=\r?\n|$)/;

export function gptShellStatus(text: string): { exit?: number; session?: string } | undefined {
  const status = GPT_STATUS.exec(text);
  if (!status) return undefined;
  const exit = status[1] ?? status[3];
  return { exit: exit === undefined ? undefined : Number(exit), session: status[2] };
}

// What Keel writes at the start of a command's result that is another each run: the wait for a slot (waitedLine,
// src/tools/heavy.ts), first or after the line or lines a family leads with, and the id and the time of a GPT run
// (execResult, src/tools/gpt.ts).
const WAITED = /^((?:Command: [\s\S]*?\nOutput: |(?:Exit code|Signal|Killed|Command) [^\r\n]*\n)?)\[Waited [\dms ]{1,20} for a heavy-command slot [^\r\n]*\]\n/;
const GPT_RUN = /^Chunk ID: [^\r\n]*\nWall time: [^\r\n]*\n(?=Process )/;
export const withoutRunLines = (text: string): string => text.replace(WAITED, "$1").replace(GPT_RUN, "");

export function gptShellBody(text: string): string {
  return gptShellStatus(text) ? text.replace(/^[\s\S]*?\r?\n(?:Final output|Output):(?:\r?\n|$)/, "") : text;
}

export function toolLine(name: string, input: any, cwd?: string): string {
  const k = toolKind(name);
  if (k === "task-output") return `Checking output from ${taskOutputTarget(input?.task_ids)}`;
  if (k === "stdin") {
    const action = isTerminalPoll(name, input) ? "Checking output from" : "Typing into";
    return input?.session_id == null ? `${action} terminal` : `${action} session ${input.session_id}`;
  }
  const arg =
    k === "shell" ? input.cmd ?? input.command
    : k === "read" || k === "edit" || k === "write" ? shortPath(asText(input.target_file ?? input.file_path), cwd)
    : k === "search" || k === "glob" ? asText(input.pattern)
    : k === "list" ? shortPath(asText(input.dir_path ?? input.path), cwd)
    : k === "web" ? asText(input.query)
    : k === "fetch" ? asText(input.url)
    : k === "ask" ? "" : name;
  // A command the model described reads by its description: what it is for, not how it is spelled.
  if (k === "shell" && typeof input.description === "string" && input.description.trim()) return input.description.trim();
  return [VERB[k] ?? "Using", arg].filter(Boolean).join(" ");
}
