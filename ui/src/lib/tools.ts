// How the UI reads tool calls of every family: one kind per tool name, and
// the few shapes (plans, questions, shell results) normalized.
import type { Asked, ToolResultBlock } from "../../../src/core/types.ts";

import { gptShellStatus, isGptShell, shortPath, toolKind, toolLine, KINDS, type ToolKind } from "../../../src/core/tool-line.ts";
export { isGptShell, shortPath, toolKind, toolLine, type ToolKind };
export { isTerminalPoll } from "../../../src/core/tool-line.ts";
export { taskOutputTarget } from "../../../src/core/tool-line.ts";

// The check itself succeeded. Its subjects may have exited, stopped, still be running,
// or be missing from this session. Only the daemon's observation supplies those counts.
export function taskOutputOutcome(result?: ToolResultBlock): string {
  const shown = (result as { shown?: { task_ends?: Record<string, unknown>; task_running?: number; task_missing?: number } } | undefined)?.shown;
  if (!shown?.task_ends || result?.is_error) return "";
  const ends = Object.values(shown.task_ends);
  const running = shown.task_running ?? 0;
  const missing = shown.task_missing ?? 0;
  const passed = ends.filter(end => end === 0).length;
  const failures = ends.filter(end => typeof end === "number" && end !== 0);
  const stopped = ends.filter(end => end === "stopped").length;
  const unknown = ends.filter(end => end === "unknown").length;
  if (shown.task_running === 0 && shown.task_missing === 0 && !ends.length) return "no tasks";
  return [
    failures.length === 1 ? `exit ${failures[0]}` : failures.length && `${failures.length} failed`,
    stopped && `${stopped} stopped`, running && `${running} running`, passed && `${passed} passed`,
    unknown && `${unknown} ended without an exit code`, missing && `${missing} not found`,
  ].filter(Boolean).join(", ");
}

export const PLAN_TOOLS = Object.keys(KINDS).filter((n) => KINDS[n] === "plan");

export type PlanItem = { text: string; status: "pending" | "in_progress" | "completed" | "cancelled"; active?: string };

// A call the model got wrong (not a list) is an empty plan, not a crash.
export function planItems(name: string, input: any): PlanItem[] {
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  if (name === "update_plan") return list(input?.plan).map((p: any) => ({ text: String(p?.step ?? ""), status: p?.status }));
  if (name === "write_todos") return list(input?.todos).map((t: any) => ({ text: String(t?.description ?? ""), status: t?.status }));
  return list(input?.todos).map((t: any) => ({ text: String(t?.content ?? ""), status: t?.status, active: t?.activeForm }));
}

// `optional`: the card can be sent without it. `secret`: typed masked.
export type UiQuestion = { id: string; header?: string; question: string; options: { label: string; description?: string }[]; multi: boolean; optional?: boolean; secret?: boolean };

// The questions a server asked on a call's card (the registry's, by their own ids).
export const askedQuestions = (asked: Asked): UiQuestion[] =>
  asked.questions.map((q) => ({ id: q.id, header: q.header, question: q.question, options: q.options, multi: !!q.multiSelect, optional: !!q.optional, secret: !!q.secret }));

// A page a server sends the owner to, split at its site: what comes before
// it, the site, the rest. The site is the host after any name and @ sign,
// which is where the browser goes, so that is the part the card sets apart.
export function siteOf(url: string, host: string): [string, string, string] {
  const from = url.indexOf("//") + 2;
  const tail = url.slice(from).search(/[/?#]/);
  const end = tail < 0 ? url.length : from + tail;
  const at = url.lastIndexOf("@", end - 1);
  const i = host ? url.indexOf(host, at >= from ? at + 1 : from) : -1;
  return i < 0 || i >= end ? [url, "", ""] : [url.slice(0, i), host, url.slice(i + host.length)];
}

export function questions(name: string, input: any): UiQuestion[] {
  return (input?.questions ?? []).map((q: any, i: number) => ({
    id: name === "request_user_input" ? String(q.id ?? i) : String(i),
    header: q.header, question: q.question ?? "",
    options: q.type === "yesno" ? [{ label: "Yes" }, { label: "No" }] : q.options ?? [],
    multi: !!q.multiSelect,
  }));
}

export function resultText(r?: ToolResultBlock): string {
  if (!r) return "";
  if (typeof r.content === "string") return r.content;
  // A tool search's result names the tools it loaded (tool_reference blocks).
  const loaded = r.content.filter((c: any) => c.type === "tool_reference").map((c: any) => c.tool_name as string);
  const text = r.content.map((c) => (c.type === "text" ? c.text : "")).filter(Boolean).join("\n");
  return loaded.length ? [text, `Loaded ${loaded.join(", ")}`].filter(Boolean).join("\n") : text;
}

// Instruction files the daemon appended to a call's result when the work
// reached their folder (src/engine/nested.ts): taken out of the output and
// shown as what they are.
export function splitNested(text: string): { text: string; nested: { path: string; body: string }[] } {
  const nested: { path: string; body: string }[] = [];
  const rest = text.replace(/\n*<nested-instructions path="([^"]+)">\n([\s\S]*?)\n<\/nested-instructions>/g, (_m, path: string, body: string) => {
    nested.push({ path, body });
    return "";
  });
  return { text: nested.length ? rest.trimEnd() : text, nested };
}

// A memory block an integration appended to a tool's result (tacit's
// pre-tool hook): shown apart as the note it is, labelled with its source. The
// model's input keeps it as it was.
export type ResultMemory = { source: string; hook: string; body: string };
export function splitMemory(text: string): { text: string; memory: ResultMemory[] } {
  const memory: ResultMemory[] = [];
  const rest = text.replace(/\n*<memory source="([^"]+)" hook="([^"]+)">\n([\s\S]*?)\n<\/memory>/g, (_m, source: string, hook: string, body: string) => {
    memory.push({ source, hook, body: body.replace(/^From the owner's memory store.*\n/, "").trim() });
    return "";
  });
  return { text: memory.length ? rest.trimEnd() : text, memory };
}

// The diagnostics an edit caused, as a language server reported them
// (src/lsp/diff.ts wrote the block into the result): shown apart on the card,
// so the owner sees what the model was told. The model's input keeps it.
export type ResultDiagnostics = { server: string; head: string; lines: { where?: string; severity?: "error" | "warning"; text: string }[]; late: boolean; pending: boolean };
export function splitDiagnostics(text: string): { text: string; diagnostics: ResultDiagnostics[] } {
  const diagnostics: ResultDiagnostics[] = [];
  // Only blocks that end the result: the harness appends them there, and a
  // file's own text that happens to hold such a block is a file's text.
  const END = /\n*<diagnostics server="([^"]*)">\n([\s\S]*?)\n<\/diagnostics>\s*$/;
  let rest = text;
  for (let m = END.exec(rest); m && diagnostics.length < 4; m = END.exec(rest)) {
    const rows = m[2]!.split("\n");
    const listed = (l: string) => /^(\S.*?:\d+:\d+) (error|warning) (.*)$/.exec(l);
    const head = rows.filter((l) => !listed(l)).join(" ");
    diagnostics.unshift({
      server: m[1]!,
      head: head.replace(/^From an earlier edit \([^)]*\): /, ""),
      lines: rows.flatMap((l) => { const x = listed(l); return x ? [{ where: x[1]!, severity: x[2] as "error" | "warning", text: x[3]! }] : []; }),
      late: head.startsWith("From an earlier edit"),
      pending: /(^| )Not checked( yet)?: /.test(head),
    });
    rest = rest.slice(0, m.index);
  }
  return { text: diagnostics.length ? rest.trimEnd() : text, diagnostics };
}

export const resultImages = (r?: ToolResultBlock) =>
  !r || typeof r.content === "string" ? [] : r.content.filter((c): c is { type: "image"; media_type: string; data: string } => c.type === "image");

// What the shell said about the run, read from each family's result wording.
export function shellStatus(name: string, text: string): { exit?: number; background?: string; session?: string } {
  if (isGptShell(name)) return gptShellStatus(text) ?? {};
  const exit = /^(?:Exit code|Exit Code:|Process exited with code) ?(-?\d+)/m.exec(text);
  const bg = /(?:in background|moved to the background) with ID: (\w+)/.exec(text) ?? /Background PIDs: (\d+)/.exec(text);
  const session = /Process running with session ID (\d+)/.exec(text);
  return { exit: exit ? Number(exit[1]) : undefined, background: bg?.[1], session: session?.[1] };
}

// Shell output without the result's own framing lines.
export function shellBody(name: string, text: string): string {
  if (isGptShell(name)) return gptShellStatus(text) ? text.replace(/^[\s\S]*?\r?\n(?:Final output|Output):(?:\r?\n|$)/, "") : text;
  if (name === "run_shell_command") return (/^Output: ([\s\S]*?)\nExit Code:/m.exec(text)?.[1] ?? text);
  return text.replace(/^Exit code \d+\n?/, "");
}

export { stripAnsi } from "../../../src/core/text.ts";

export function patchFiles(patch: string): { path: string; op: "add" | "delete" | "update"; lines: string[]; moveTo?: string }[] {
  const out: { path: string; op: "add" | "delete" | "update"; lines: string[]; moveTo?: string }[] = [];
  for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^\*\*\* (Add|Delete|Update) File: (.+)$/.exec(line);
    if (m) { out.push({ path: m[2]!.trim(), op: m[1]!.toLowerCase() as any, lines: [] }); continue; }
    const mv = /^\*\*\* Move to: (.+)$/.exec(line);
    if (mv && out.length) { out[out.length - 1]!.moveTo = mv[1]!.trim(); continue; }
    if (/^\*\*\* (Begin|End) Patch|^\*\*\* End of File/.test(line) || !out.length) continue;
    out[out.length - 1]!.lines.push(line);
  }
  return out;
}
