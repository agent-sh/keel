// Clearing at a cold point. When a session's cache has lapsed, the next request
// writes the whole context again at the cache-write price, and every request
// after it reads the context at the read price. Old tool results are most of
// that context, and the model rarely needs one of them again: a result that is
// still there costs its write once and a read at every step until the context
// is compacted. So at a cold point, and only then (on a warm cache it would
// change the prefix and pay a rewrite of its own), the old results are sent as
// a stub that says what the call was, how large its result was and where the
// full text is, and the thinking of earlier turns is left out (Anthropic: the
// oldest run of thinking may go, and a block left out stays out,
// src/providers/wires/binding.ts). Claude Code does the same after a gap past
// the cache lifetime and counts it as an expected rebuild
// (code.claude.com/docs/en/costs); Anthropic documents the edit as context
// editing (platform.claude.com, context-editing).
//
// The decision is stored as a note of the session (`kind: "cleared"`) at the
// moment it is made. `toMessages` reads the notes of the branch: the results a
// note names are stubs and the thinking before the turn it names is left out,
// in every request after it, from the same stored bytes. Nothing is rewritten,
// a branch from before the note has the whole results again, and a request on
// a warm cache never sees a change.
import type { AssistantBlock, StoredEvent, ToolResultBlock, ToolUseBlock } from "../core/types.ts";
import { ranAs } from "../core/ran-as.ts";
import { toolKind } from "../core/tool-line.ts";
import { savedAt } from "../tools/spill-note.ts";
import { modelResults } from "./terminal-result.ts";

// A result shorter than this stays: the stub is about 250 characters, and a
// small result is often what the model acts on.
export const CLEAR_MIN = 1_500;
// The newest results always stay: the steps the model is in the middle of.
export const KEEP_NEWEST = 10;
// Clearing is not worth a note for less than this many characters carried
// (results and thinking together).
export const CLEAR_GAIN = 12_000;

export type Cleared = {
  kind: "cleared";
  text: string;
  ids: string[];        // the tool_use ids whose results are stubs
  dir: string;          // where the full text of a result without a file of its own is kept: <dir>/cleared/<id>.txt
  thinking?: number;    // thinking of replies before this event seq is left out
  chars: number;        // characters the stubs take out
  thinking_chars?: number;
};

const NOTE = "cleared";
export const isCleared = (e: StoredEvent): boolean => e.kind === "note" && e.data?.kind === NOTE && Array.isArray(e.data.ids);

// What the notes of the lineage (from `from`) say: the stubs' ids with the folder
// of each note, and the seq before which thinking is left out.
export type Clearing = { ids: Map<string, string>; thinking: number; at: number };
export function clearingOf(events: readonly StoredEvent[], from = 0): Clearing | undefined {
  let out: Clearing | undefined;
  for (let i = from; i < events.length; i++) {
    const e = events[i]!;
    if (!isCleared(e)) continue;
    out ??= { ids: new Map(), thinking: -1, at: i };
    out.at = i;
    for (const id of e.data.ids) if (typeof id === "string") out.ids.set(id, String(e.data.dir ?? ""));
    if (typeof e.data.thinking === "number") out.thinking = Math.max(out.thinking, e.data.thinking);
  }
  return out;
}

type Content = ToolResultBlock["content"];

// The text of a result that holds text blocks alone (an image or a tool
// reference keeps its result whole: a reference is how a loaded tool is named).
export function textOnly(c: Content): string | undefined {
  if (typeof c === "string") return c;
  let s = "";
  for (const b of c) {
    if (b.type !== "text") return undefined;
    s += (s ? "\n" : "") + b.text;
  }
  return s;
}

export { savedAt };

// The folder of the skill whose body this result is: only the skill tool's own result is one (a page or a file may
// begin with the same words). A compaction carries it whole (fixedContext).
export const skillOf = (tool: string, text: string): string | undefined =>
  toolKind(tool) === "skill" ? text.match(/^Base directory for this skill: (\S+)/)?.[1] : undefined;

const FIELDS = ["command", "cmd", "file_path", "path", "pattern", "url", "query", "name", "description"];
const brief = (s: string) => { const one = s.replace(/\s+/g, " ").trim(); return one.length > 100 ? `${one.slice(0, 100)}...` : one; };
// What the call was, in words: its tool and the first of its inputs that names a target.
export function callWords(name: string, input: unknown): string {
  const o = input && typeof input === "object" ? input as Record<string, unknown> : {};
  for (const f of FIELDS) if (typeof o[f] === "string" && o[f]) return `${name} ${brief(o[f] as string)}`;
  const j = JSON.stringify(input ?? {});
  return j === "{}" ? name : `${name} ${brief(j)}`;
}

export const clearedFile = (dir: string, id: string) => `${dir}/cleared/${id.replace(/[^\w.-]/g, "_")}.txt`;

// The stub that stands for a result. The same words from the same stored
// result, call and note, on every request.
export function stubOf(b: ToolResultBlock, call: { name: string; input: unknown } | undefined, dir: string): ToolResultBlock {
  const text = textOnly(b.content);
  if (text === undefined) return b;
  const path = savedAt(text) ?? clearedFile(dir, b.tool_use_id);
  const what = call ? callWords(call.name, call.input) : "a call";
  const stub = `[Cleared to keep the context short (the cache had lapsed): the result of ${what}, ${text.length.toLocaleString("en-US")} characters. Its full text is in ${path}: Read it there, or make the call again.]`;
  return { ...b, content: typeof b.content === "string" ? stub : [{ type: "text", text: stub }] };
}

// Keep the projection of a frozen stored result with its call and folder. Recounting a
// context or building the next request then never searches its archived text again.
const stubs = new WeakMap<ToolResultBlock, { call?: ToolUseBlock; dir: string; result: ToolResultBlock }>();
export function resultProjection(clear: Clearing) {
  const calls = new Map<string, ToolUseBlock>();
  return {
    remember(blocks: readonly AssistantBlock[]) {
      for (const b of blocks) if (b.type === "tool_use" && clear.ids.has(b.id)) calls.set(b.id, b);
    },
    result(b: ToolResultBlock): ToolResultBlock {
      const dir = clear.ids.get(b.tool_use_id);
      if (dir === undefined) return b;
      const call = calls.get(b.tool_use_id);
      const cache = Object.isFrozen(b) && (!call || Object.isFrozen(call));
      const old = cache ? stubs.get(b) : undefined;
      if (old && old.call === call && old.dir === dir) return old.result;
      const result = stubOf(b, call, dir);
      if (cache && result !== b) {
        if (Array.isArray(result.content)) {
          for (const part of result.content) Object.freeze(part);
          Object.freeze(result.content);
        }
        stubs.set(b, { call, dir, result: Object.freeze(result) });
      }
      return result;
    },
  };
}

// Instructions the model still works under: a skill's body, or a subfolder's instruction file appended to a call's result
// (nested.ts loads it once while a copy is in the context, and tells that by this mark).
const holdsInstructions = (tool: string, text: string) => skillOf(tool, text) !== undefined || text.includes('<nested-instructions path="');

// Which results and thinking a cold point clears, from the branch as it is.
// `thinking`: the wire takes the oldest run of thinking out (Anthropic's).
// `asks`: a tool whose result is the owner's own words.
// `results: false`: no result is cleared (a session whose calls ran on another machine: a stub would name a file
// of this one, where those hands cannot read it).
// A result after the last prompt is never cleared, and on the Anthropic wire (`thinking`) none is when the turn
// the last prompt opened already holds thinking: a stub changes the prefix every later thinking block is bound
// to, and the wire would take out that turn's own thinking along with the old.
export type Pick = { ids: string[]; chars: number; thinking?: number; thinking_chars: number; files: { id: string; text: string }[] };
export function pickCleared(events: readonly StoredEvent[], from: number, opts: { thinking: boolean; asks: (tool: string) => boolean; keep?: number; results?: boolean }): Pick | undefined {
  const done = clearingOf(events, from);
  type Row = { id: string; name: string; target: string | undefined; chars: number; text: string; ok: boolean };
  const calls = new Map<string, { name: string; input: unknown }>();
  const rows: Row[] = [];
  // For each path, the latest call and the latest call by a different tool.
  // Together they answer whether any other tool touched it after a given result.
  const touches = new Map<string, { name: string; at: number; otherAt: number }>();
  let lastUser = -1, lastUserSeq = -1, rowsAtUser = 0, turnThinks = false;
  for (let i = from; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind === "user") { lastUser = i; lastUserSeq = e.seq; rowsAtUser = rows.length; turnThinks = false; }
    else if (e.kind === "assistant") {
      for (const b of e.data.blocks ?? []) if ((b.type === "thinking" || b.type === "redacted_thinking") && b.bind !== "stale") turnThinks = true;
      for (const b of e.data.blocks ?? []) if (b.type === "tool_use") {
        calls.set(b.id, { name: b.name, input: b.input });
        const t = targetOf(b.input);
        if (t) {
          const last = touches.get(t);
          if (!last) touches.set(t, { name: b.name, at: rows.length, otherAt: -1 });
          else {
            if (last.name !== b.name) last.otherAt = last.at;
            last.name = b.name;
            last.at = rows.length;
          }
        }
      }
    } else if (e.kind === "tool_result") {
      for (const r of modelResults(e.data)) {
        const c = calls.get(r.tool_use_id);
        const text = textOnly(r.content);
        const ok = text !== undefined && !r.is_error && !holdsInstructions(ranAs(c ?? { name: "" }, r), text) && !!c && !opts.asks(c.name) && !done?.ids.has(r.tool_use_id) && text.length >= CLEAR_MIN;
        rows.push({ id: r.tool_use_id, name: c?.name ?? "", target: c ? targetOf(c.input) : undefined, chars: text?.length ?? 0, text: text ?? "", ok });
      }
    }
  }
  const keep = opts.keep ?? KEEP_NEWEST;
  const ids: string[] = [], files: Pick["files"] = [];
  let chars = 0;
  const upto = opts.results === false || (opts.thinking && turnThinks) ? 0 : Math.min(rows.length - keep, rowsAtUser);
  for (let k = 0; k < upto; k++) {
    const r = rows[k]!;
    if (!r.ok) continue;
    // Referred to since: a later call of another tool names the same file or folder (an edit of what it read).
    const last = r.target ? touches.get(r.target) : undefined;
    if (last && (last.name === r.name ? last.otherAt : last.at) > k) continue;
    ids.push(r.id);
    chars += r.chars;
    if (!savedAt(r.text)) files.push({ id: r.id, text: r.text });
  }
  // Thinking of the turns before the one the last prompt opened (its own thinking goes back with its tool calls).
  let thinking: number | undefined, thinkChars = 0;
  if (opts.thinking && lastUser > from) {
    for (let i = from; i < lastUser; i++) {
      const e = events[i]!;
      if (e.kind !== "assistant" || e.seq <= (done?.thinking ?? -1)) continue;
      for (const b of e.data.blocks ?? []) if ((b.type === "thinking" || b.type === "redacted_thinking") && b.bind !== "stale") { thinkChars += (b.thinking ?? b.data ?? "").length; thinking = lastUserSeq; }
    }
  }
  if (chars + thinkChars < CLEAR_GAIN) return undefined;
  return { ids, chars, ...(thinking !== undefined ? { thinking } : {}), thinking_chars: thinkChars, files };
}

function targetOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  const p = o.file_path ?? o.path;
  return typeof p === "string" && p.length >= 4 ? p : undefined;
}

// The note's words for the owner.
export function clearedText(p: Pick): string {
  const n = p.ids.length;
  const bits = [
    n ? `${n} old tool ${n === 1 ? "result" : "results"} (${Math.round(p.chars / 1000).toLocaleString("en-US")} thousand characters) became one line each, with the file that holds the full text` : "",
    p.thinking !== undefined ? "the thinking of earlier turns was left out" : "",
  ].filter(Boolean);
  return `The prompt cache had lapsed, so the context was written again anyway. Before that, ${bits.join(" and ")}. Each later request reads less.`;
}
