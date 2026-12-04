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
  return tasks.length === 1 ? `task ${tasks[0]}` : `${tasks.length} tasks`;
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

export function toolLine(name: string, input: any, cwd?: string): string {
  const k = toolKind(name);
  if (k === "task-output") return `Checking output from ${taskOutputTarget(input?.task_ids)}`;
  if (k === "stdin") {
    const action = isTerminalPoll(name, input) ? "Checking output from" : "Typing into";
    return input?.session_id == null ? `${action} terminal` : `${action} session ${input.session_id}`;
  }
  const arg =
    k === "shell" ? input.cmd ?? input.command
    : k === "read" || k === "edit" || k === "write" ? shortPath(input.target_file ?? input.file_path ?? "", cwd)
    : k === "search" || k === "glob" ? input.pattern
    : k === "list" ? shortPath(input.dir_path ?? input.path ?? "", cwd)
    : k === "web" ? input.query
    : k === "fetch" ? input.url
    : k === "ask" ? "" : name;
  // A command the model described reads by its description: what it is for, not how it is spelled.
  if (k === "shell" && typeof input.description === "string" && input.description.trim()) return input.description.trim();
  return [VERB[k] ?? "Using", arg].filter(Boolean).join(" ");
}
