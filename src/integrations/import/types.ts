// What every reader of another harness's store gives: sessions it finds
// (cheap: a file's head and tail), and one session read whole as keel-bun
// events. Readers only read: they never write beside the files they read.
import type { EventKind } from "../../core/types.ts";

export type Harness = "claude" | "codex" | "keel" | "agy" | "hermes" | "opencode" | "gemini" | "grok" | "kimi" | "pi" | "cursor" | "copilot" | "aider" | "qwen" | "goose" | "crush";
// A store that keeps every session in one database: a source's path is `<database>#<session id>`.
const DATABASES = new Set<string>(["keel", "hermes", "opencode", "goose", "crush", "cursor", "aider"]);
export const inDatabase = (h: string) => DATABASES.has(h);
export type Kind = "interactive" | "subagent" | "headless";

export type Found = {
  harness: Harness;
  id: string;
  path: string;          // the file (or the database) it is read from
  cwd?: string;
  title: string;
  first_prompt?: string;
  last_prompt?: string;
  updated_ms: number;
  size_bytes: number;
  model?: string;
  // The permission mode the source session last ran in, as a Keel mode (a
  // Claude Code session in auto is Auto, bypassPermissions is Full auto).
  perm_mode?: "ask" | "auto-edits" | "auto" | "full-auto" | "plan" | "read-only";
  kind: Kind;
  parent_id?: string;
  archived?: boolean;   // the source keeps it archived
};

// `typed`: a prompt the source's own client recorded as entered at its prompt by a person (its reader says which
// records are: never a tool result, a notice, a hand-back or a hook's text). It is not part of the event's data:
// a copy keeps it only when it was read from the owner's own store on this machine (Imports.copy), and the
// provenance gate then counts its words as the owner's (src/safety/imported.ts).
// `open`: the calls of a round whose source holds no result, each given one that says so (not in the data either):
// at the end of a source that still runs, the real one may come (Imports.import).
export type ImportedEvent = { kind: EventKind; data: any; ts: number; typed?: true; open?: string[] };

// Fleet import links encode the source machine as `<machine>:<absolute path>`.
export const sourceMachine = (path: string) => /^(m[0-9a-f]{8}):\//.exec(path)?.[1];

// Whether words a client recorded as typed read as the person's own. Not when they open with markup (a notice, a
// reminder, command output, a slash command, a paste or a relayed session's message that a harness or a program put
// at the prompt), carry one of the harnesses' notices anywhere, or open with a label another program puts before what
// it types into a terminal ("[name] ..."); Claude Code's own image placeholder ("[Image #1]") is the person's.
const NOTICE = /<\/?(system-reminder|user-prompt-submit-hook|local-command-stdout|local-command-stderr|command-stdout|command-name|bash-stdout|bash-input|task-notification|external_input|keel_note)\b/;
export function typedWords(text: string): boolean {
  const t = text.trimStart();
  if (!t.trim() || t.startsWith("<") || NOTICE.test(t)) return false;
  return !/^\[(?!Image #\d+\])[^\]\n]{1,120}\]/.test(t);
}

export type Counts = { prompts: number; assistant_messages: number; tool_calls: number; thoughts_dropped: number; skipped: number; media: number };

export type Read = {
  found: Found;
  events: ImportedEvent[];
  counts: Counts;
  notes: string[];
  older?: Older;
};

// The events as an earlier version of the reader gave them, where this one gives more of the same source: a copy made
// then is still told from one whose source rewound. `to[i]`: what of the read's own events stands where the older
// ones stood with event i (how many, and what the last held: see lastHeld); without it they stand place by place.
export type Older = { events: ImportedEvent[]; to?: { items: number; last: string | null }[] };

export const emptyCounts = (): Counts => ({ prompts: 0, assistant_messages: 0, tool_calls: 0, thoughts_dropped: 0, skipped: 0, media: 0 });

export const clip = (s: string, n = 200) => {
  const l = s.replace(/\s+/g, " ").trim();
  return l.length > n ? l.slice(0, n - 1) + "…" : l;
};

// Grouping helper: assistant blocks of one reply become one event, results of
// one round one event, so the history reads as keel-bun writes its own.
// A note the model reads, written where a destination has only user messages:
// labelled, so it never reads as the owner's words, and read back as a note.
export const NOTE_OPEN = "<keel_note>";
export const NOTE_CLOSE = "</keel_note>";
// A failed result where the destination has no failure flag: a label line before the text.
export const FAILED_LABEL = "[Keel: this call failed]";

export class Builder {
  events: ImportedEvent[] = [];
  counts = emptyCounts();
  // A copy followed as its source grows (src/integrations/outside/service.ts) stores an event before
  // the source is done with it when the source goes quiet: that event never grows after. `sealed`:
  // the items (a reply's blocks, a round's results) each such event held, by its place counted from
  // the first event this builder made; `base`: the place of `events[0]` (the copy lets go of events).
  sealed = new Map<number, number>();
  base = 0;
  private last(kind: EventKind) {
    const e = this.events[this.events.length - 1];
    if (!e || e.kind !== kind) return undefined;
    const held = this.sealed.get(this.base + this.events.length - 1);
    return held !== undefined && held === itemsOf(e) ? undefined : e;
  }
  // `typed`: the reader found the record to be a prompt a person entered (see ImportedEvent).
  user(text: string, ts: number, images: any[] = [], typed = false) {
    // Stored as Keel stores a prompt's images (the providers' wires read that shape).
    images = images.map((b) => (b?.type === "image" && b.source?.type === "base64" ? { type: "image", media_type: b.source.media_type, data: b.source.data } : b));
    if (!text.trim() && !images.length) return;
    this.counts.prompts++;
    this.counts.media += images.length;
    this.events.push({ kind: "user", data: { text, images: images.length ? images : undefined }, ts, ...(typed && typedWords(text) ? { typed: true as const } : {}) });
  }
  // `stop` is a stored outcome the source says outright (an interrupted reply);
  // without one, a reply with calls asked for tools and one without ended.
  assistant(blocks: any[], ts: number, model?: string, newMessage = false, stop?: string) {
    if (!blocks.length) return;
    const prev = newMessage ? undefined : this.last("assistant");
    for (const b of blocks) if (b.type === "tool_use") this.counts.tool_calls++;
    let e = prev;
    if (e) e.data.blocks.push(...blocks);
    else {
      this.counts.assistant_messages++;
      this.events.push((e = { kind: "assistant", data: { blocks: [...blocks], model, stop: blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", imported: true }, ts }));
    }
    e.data.stop = stop ?? (e.data.blocks.some((b: any) => b.type === "tool_use") ? "tool_use" : "end_turn");
  }
  // The source says its last reply was stopped before completion.
  interrupted() {
    const at = this.events.findLastIndex((x) => x.kind === "assistant" || x.kind === "user");
    const e = this.events[at];
    // (A reply already stored as it was stays so.)
    if (e?.kind === "assistant" && !this.sealed.has(this.base + at)) e.data.stop = "interrupted";
  }
  // `open`: the source holds no result for the call, and this one says so (see ImportedEvent).
  result(r: { tool_use_id: string; content: any; is_error?: boolean; open?: boolean }, ts: number) {
    let e = this.last("tool_result");
    const block = { type: "tool_result", tool_use_id: r.tool_use_id, content: r.content, is_error: r.is_error || undefined };
    if (Array.isArray(r.content)) this.counts.media += r.content.filter((c: any) => c?.type === "image").length;
    if (e) e.data.results.push(block);
    else this.events.push((e = { kind: "tool_result", data: { results: [block] }, ts }));
    if (r.open) (e.open ??= []).push(r.tool_use_id);
  }
  // The source compacted its context here: what came before stays in the
  // history, and the model reads from this summary on (a Keel checkpoint,
  // src/engine/compact.ts), as the source's model did. `tail`: how many events
  // right before it the source kept verbatim beside the summary (see storedData). `owner_messages`: the
  // owner's messages it kept from further back; `owner_media`: the images of each, in the same order.
  compacted(summary: string, ts: number, extra: { owner_messages?: string[]; owner_media?: any[][]; trigger?: string; tail?: number } = {}) {
    this.events.push({ kind: "compaction", data: { mode: "summary", summary, imported: true, ...(extra.owner_messages?.length ? { owner_messages: extra.owner_messages } : {}), ...(extra.owner_media?.some((m) => m.length) ? { owner_media: extra.owner_media } : {}), ...(extra.trigger ? { trigger: extra.trigger } : {}), ...(extra.tail ? { tail: extra.tail } : {}) }, ts });
  }
  note(text: string, ts: number, model = false) {
    this.events.push({ kind: "note", data: { text, model: model || undefined, imported: true }, ts });
  }
}

// What an event holds that a later record of the same source can add to (see Builder.sealed).
export const itemsOf = (e: ImportedEvent): number | undefined =>
  e.kind === "assistant" ? e.data.blocks.length : e.kind === "tool_result" ? e.data.results.length : undefined;

// A source still running may end in a reply not whole yet. Its open calls get no result in a copy (the model is told
// of a call without one, src/engine/turn.ts), so that the real one can follow.
export function settledPart(events: ImportedEvent[]): ImportedEvent[] {
  const e = events.at(-1);
  if (!e?.open?.length) return events;
  const results = e.data.results.filter((r: any) => !e.open!.includes(r.tool_use_id));
  return [...events.slice(0, -1), ...(results.length ? [{ kind: e.kind, data: { ...e.data, results }, ts: e.ts }] : [])];
}

// What the last event of a copy held (a reply's blocks and stop, a round's results), kept with its link, and that
// event as the source has it now, in two: what the copy holds, and what came to it since.
export const lastHeld = (e: ImportedEvent | undefined): string | null =>
  e?.kind === "assistant" ? JSON.stringify({ blocks: e.data.blocks.length, stop: e.data.stop })
    : e?.kind === "tool_result" ? JSON.stringify({ results: e.data.results.map((r: any) => r.tool_use_id) }) : null;
export function splitHeld(e: ImportedEvent, last: string | null): [ImportedEvent, ImportedEvent?] {
  const held = last ? JSON.parse(last) : {};
  const part = (key: string, was: any[], since: any[], stop = {}): [ImportedEvent, ImportedEvent?] =>
    [{ ...e, data: { ...e.data, [key]: was, ...stop } }, since.length ? { ...e, data: { ...e.data, [key]: since } } : undefined];
  if (e.kind === "assistant" && held.blocks) return part("blocks", e.data.blocks.slice(0, held.blocks), e.data.blocks.slice(held.blocks), { stop: held.stop });
  if (e.kind === "tool_result" && held.results) {
    const has = (r: any) => held.results.includes(r.tool_use_id);
    return part("results", e.data.results.filter(has), e.data.results.filter((r: any) => !has(r)));
  }
  return [e];
}

// A read event as it is stored. A compaction that kept the source's newest
// events verbatim says how many (`tail`); stored, it names the event before
// them (`covered`), as a Keel summary made ahead does, so the model reads the
// summary, then those events, then what follows (checkpointAt,
// src/engine/compact.ts). `idBack(n)`: the stored id of the event n places
// before this one, if it is known. The read keeps the count, so the same
// source reads the same every time (the copy's digest).
export function storedData(e: ImportedEvent, idBack: (n: number) => string | undefined): any {
  if (e.kind !== "compaction" || !(e.data?.tail > 0)) return e.data;
  const { tail, ...data } = e.data;
  const covered = idBack(tail + 1);
  return covered ? { ...data, covered } : data;
}

// What a source holds that cannot be read here (a file id, a remote link,
// encrypted content): named, never invented.
export const unavailable = (what: string) => ({ type: "text", text: `[unavailable: ${what}]` });

// An image as Keel stores one (bytes and type), from Anthropic's base64
// source or a Responses input_image data URL; a reference to bytes the file
// does not hold is named as unavailable.
function imageOf(p: any): any {
  if (p.source?.type === "base64") return { type: "image", media_type: p.source.media_type, data: p.source.data };
  if (p.type === "image" && typeof p.data === "string") return p;
  const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
  const [, media_type, data] = (typeof url === "string" && url.match(/^data:([^;,]+);base64,(.*)$/)) || [];
  if (media_type && data) return { type: "image", media_type, data };
  return unavailable(p.file_id ? `image file ${p.file_id}` : p.source?.url || url ? `image at ${p.source?.url ?? url}` : "image");
}

// Text and images of a tool result in any of the shapes harnesses write.
export function resultText(c: any): string | any[] {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    const out: any[] = [];
    for (const p of c) {
      if (typeof p === "string") out.push({ type: "text", text: p });
      else if (p?.type === "text" || p?.type === "input_text" || p?.type === "output_text") out.push({ type: "text", text: p.text ?? "" });
      else if (p?.type === "image" || p?.type === "input_image") out.push(imageOf(p));
      else if (p?.type === "input_audio") out.push(unavailable(p.file_id ? `audio file ${p.file_id}` : "audio"));
      else if (p?.type === "input_file") out.push(unavailable(`file ${p.filename ?? p.file_id ?? ""}`.trim()));
      else if (p?.type === "encrypted_content") out.push(unavailable("encrypted content"));
      else if (p?.type) out.push(unavailable(`${p.type} content`));
    }
    return out.length === 1 && out[0].type === "text" ? out[0].text : out;
  }
  return c == null ? "" : JSON.stringify(c);
}
