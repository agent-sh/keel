// A reply that ends a turn and answers nothing: empty, thinking alone, or a tool call written as text that
// the server's parser left in the reply. The turn asks again with a message that says what was missing, and
// after MAX_RECOVERIES of those in a row it ends "no_answer" (src/engine/turn.ts). A call written as text is
// never run: its name serves the words of that message and nothing else. Pure.
import { isNotice } from "../core/notice.ts";
import type { StoredEvent } from "../core/types.ts";
import type { ProviderResult } from "../providers/types.ts";
import { resolveToolName } from "../tools/resolve.ts";

// `tool`: the offered tool's own name, never the model's string.
export type Missed = { kind: "empty" | "thinking" | "text_call"; tool?: string };
export const MAX_RECOVERIES = 2;

// The stops of a model that is done. Every other one (the output limit, a refusal, a pause) has a path of its own.
const DONE = new Set(["end_turn", "stop", "stop_sequence", "tool_use"]);
// The most of a reply's end that is searched for a call.
const TAIL = 64 * 1024;

const textOf = (blocks: readonly { type: string; text?: string }[]) => blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");

// The calls a text ends in, in the forms `<function=NAME>` and `<tool_call>` with JSON or a `<function=NAME>`
// after it: where the first begins, and their names. Each begins a line outside a code fence, only
// whitespace stands between them and after the last, and a missing closing tag is taken as the end.
function endCalls(text: string): { at: number; names: string[] } | undefined {
  const opener = /^[ \t]*(?:(`{3,}|~{3,})|(<tool_call>)|<function=([^\s<>]+)>)/gm;
  const inner = /\s*<function=([^\s<>]+)>/y, wrap = /\s*<\/tool_call>/y;
  let run: { at: number; names: string[]; end: number } | undefined;
  for (let m = opener.exec(text); m; m = opener.exec(text)) {
    const at = m.index;
    let i = opener.lastIndex;
    const past = (tag: string) => { const k = text.indexOf(tag, i); return (i = k < 0 ? text.length : k + tag.length); };
    if (m[1]) {
      // A fence: what it holds is an example. One never closed runs to the end.
      const close = new RegExp(`^[ \\t]*${m[1][0]}{${m[1].length},}[ \\t]*$`, "gm");
      close.lastIndex = i;
      if (!close.exec(text)) break;
      opener.lastIndex = close.lastIndex;
      continue;
    }
    let name = m[3];
    if (m[2]) {
      inner.lastIndex = i;
      name = inner.exec(text)?.[1];
      if (name) i = inner.lastIndex;
    }
    if (name) {
      past("</function>");
      wrap.lastIndex = i;
      if (wrap.exec(text)) i = wrap.lastIndex;
    } else {
      const from = i;
      if (/\s*\{/y.exec(text.slice(from, from + 100))) past("</tool_call>");
      name = i > from ? jsonName(text.slice(from, i).replace(/<\/tool_call>$/, "")) : undefined;
      if (!name) { opener.lastIndex = from; continue; }
    }
    run = run && !text.slice(run.end, at).trim() ? { ...run, names: [...run.names, name], end: i } : { at, names: [name], end: i };
    opener.lastIndex = i;
  }
  return run && !text.slice(run.end).trim() ? run : undefined;
}

// The `name` of a call's JSON, read off its text when it does not parse (cut, or quotes left bare).
function jsonName(body: string): string | undefined {
  try {
    const name = JSON.parse(body)?.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return body.match(/"name"\s*:\s*"([^"\n]+)"/)?.[1];
  }
}

// What a reply missed, or nothing when it answers, calls a tool or stopped for another reason.
export function missedReply(res: Pick<ProviderResult, "blocks" | "stop">, tools: readonly { name: string }[]): Missed | undefined {
  if (!DONE.has(res.stop) || res.blocks.some((b) => b.type === "tool_use")) return undefined;
  const text = textOf(res.blocks);
  const said = text.trim() ? text : res.blocks.map((b) => (b.type === "thinking" ? b.thinking : "")).join("\n");
  // (Names alone: a tool offered with its schema is matched by the call's input too, and this call has none.)
  const names = tools.map((t) => ({ name: t.name }));
  for (const asked of endCalls(said.slice(-TAIL))?.names ?? []) {
    const r = resolveToolName(asked, names);
    if ("as" in r) return { kind: "text_call", tool: r.as.name };
  }
  if (text.trim()) return undefined;
  return { kind: res.blocks.some((b) => b.type === "thinking" || b.type === "redacted_thinking") ? "thinking" : "empty" };
}

// The prose before the call a text ends in: what an agent's report may quote of such a reply.
export const wordsBefore = (text: string): string => text.slice(0, endCalls(text)?.at).trim();

// Whether the branch still waits for an answer: false when the last input that asked for something has its
// final answer and only notices came after that, so a model with nothing to add may say nothing.
export function owesAnswer(line: readonly StoredEvent[]): boolean {
  for (let i = line.length - 1; i >= 0; i--) {
    const e = line[i]!;
    if (e.kind === "user" && !isNotice(e)) return true;
    if (e.kind === "assistant" && !e.data.missed && DONE.has(e.data.stop) && !e.data.blocks.some((b: any) => b.type === "tool_use") && textOf(e.data.blocks).trim()) return false;
  }
  return true;
}

// The marked replies in a row at the end of the branch. Read from the history, so a restart does not start the
// count again: what the harness puts between two tries is stepped over, and any other event ends the row.
export function missedInRow(line: readonly StoredEvent[]): number {
  let n = 0;
  for (let i = line.length - 1; i >= 0; i--) {
    const e = line[i]!, d = e.data;
    if (e.kind === "assistant" && d.missed) n++;
    else if (!(e.kind === "note" || e.kind === "turn_start" || e.kind === "compaction" || (e.kind === "turn_end" && d.reason === "restart") || (e.kind === "user" && (d.nudge || d.origin === "restart")))) break;
  }
  return n;
}

// What the model is asked before its next try.
export const nudge = (m: Missed): string =>
  m.kind === "text_call" ? `[harness] Your last reply wrote a call to ${m.tool} as text, so it was not run. If you still need that call for the task, make it through the tool interface. If it was an example or a quote, give your answer in words.`
  : m.kind === "thinking" ? "[harness] Your last reply held only thinking, which nobody else sees. Call the tool you meant, or give your answer in words. If there is nothing left to do, say so in one line."
  : "[harness] Your last reply was empty. Go on with the task: call a tool, or give your answer in words. If there is nothing left to do, say so in one line.";

// What the owner is told when the turn ends without an answer. `tries`: the replies in a row that gave none.
// (Of the last reply alone: the ones before it may have missed in another way.)
export function endWords(m: Missed, model: string, provider: string, tries: number): string {
  const head = `${model} gave no answer${tries > 1 ? ` in ${tries} tries` : ""}: its ${tries > 1 ? "last " : ""}reply`;
  return m.kind === "text_call" ? `${head} wrote a tool call as text, so the call did not run. The server at ${provider} probably does not parse this model's tool calls: check its tool-call and reasoning parser settings.`
    : `${head} ${m.kind === "thinking" ? "held only thinking" : "was empty"}. Resume to try again.`;
}
