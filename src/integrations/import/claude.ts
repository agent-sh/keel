// Claude Code: one JSON-lines transcript per session under
// ~/.claude/projects/<folder slug>/<session id>.jsonl, subagents under
// <session id>/subagents/. Records chain by parentUuid; the branch shown is the
// chain from the newest record back; a compaction's boundary record has no
// parent and names the record it follows (logicalParentUuid), so the chain
// goes on through it, and its summary is a checkpoint in the copy. A reply
// that made several calls is several records, each result under its own call's:
// the chain holds one of them, and Replies puts the others back beside it.
import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Builder, clip, itemsOf, lastHeld, resultText, typedWords, type Found, type Older, type Read } from "./types.ts";
import { damageNotes, headTail, readLines, scanBack, scanFor } from "./files.ts";
import { ownerEnv, ownerHome } from "../../core/paths";

export const claudeRoot = () => process.env.KEEL_IMPORT_CLAUDE_DIR ?? join(ownerEnv("CLAUDE_CONFIG_DIR") ?? join(ownerHome(), ".claude"), "projects");

// Every transcript file with its size and time (no file is opened).
export function* claudeFiles(root = claudeRoot()): Generator<{ path: string; size: number; mtime: number }> {
  let dirs: string[] = [];
  try { dirs = readdirSync(root); } catch { return; }
  for (const d of dirs) {
    const dir = join(root, d);
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const p = join(dir, n);
      if (n.endsWith(".jsonl")) {
        try { const s = statSync(p); yield { path: p, size: s.size, mtime: s.mtimeMs }; } catch {}
      } else if (!n.includes(".")) {
        // <session>/subagents/agent-*.jsonl
        let subs: string[] = [];
        try { subs = readdirSync(join(p, "subagents")); } catch { continue; }
        for (const s of subs) if (s.endsWith(".jsonl")) {
          const sp = join(p, "subagents", s);
          try { const st = statSync(sp); yield { path: sp, size: st.size, mtime: st.mtimeMs }; } catch {}
        }
      }
    }
  }
}

// The words of a user record the owner typed, or null for a record that is not that.
// A question of only images (no caption) is a prompt too: its words are "Image prompt".
function promptOf(r: any): string | null {
  if (r?.type !== "user" || r.isMeta || r.isCompactSummary) return null;
  const c = r.message?.content;
  const blocks = Array.isArray(c) && !c.some((b: any) => b?.type === "tool_result") ? c : [];
  const text = typeof c === "string" ? c : blocks.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
  if (!text.trim()) return blocks.some((b: any) => b?.type === "image") ? IMAGE_PROMPT : null;
  if (/^<(local-command|command-stdout|bash-stdout|system-reminder)/.test(text.trim())) return null;
  return text;
}

// Whether a prompt is a person's, for what names a session in a list (its title, first and last prompt): not one
// Claude Code marks as started by no person (a task's notification, another session's message, a scheduled or a
// system turn: origin.kind, turnOrigin, promptSource "system"), nor a task notification of a version that marked
// none, nor a notice of Keel's own in a file a Keel handoff wrote before it marked them (claude-format.ts notTyped).
// A session with no prompt of a person's is still listed, by the prompts it has.
const personal = (r: any, text: string): boolean =>
  !(typeof r.origin?.kind === "string" && r.origin.kind !== "human") && !(typeof r.turnOrigin === "string" && r.turnOrigin !== "human") &&
  r.promptSource !== "system" && !/^<task-notification>/.test(text.trim()) && !/^\[harness\] /.test(text);
const IMAGE_PROMPT = "Image prompt";

// How Claude Code (or a writer of its format) recorded a reply that did not
// simply finish; null and the plain endings say nothing more.
const shortStop = (s: unknown) => (typeof s === "string" && !["end_turn", "tool_use", "stop_sequence", "pause_turn"].includes(s) ? s : undefined);

const INTERRUPTED = /^\[Request interrupted by user( for tool use)?\]$/;
const commandText = (t: string) => {
  const name = t.match(/<command-name>([^<]*)<\/command-name>/)?.[1];
  if (!name) return t;
  const args = t.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? "";
  return `${name}${args ? " " + args : ""}`;
};

// The model a record answered with ("<synthetic>" marks Claude Code's own notices).
const modelOf = (r: any): string | undefined => (r?.type === "assistant" && typeof r.message?.model === "string" && r.message.model !== "<synthetic>" ? r.message.model : undefined);

// Claude Code's permission modes as Keel's (recorded on each prompt).
const PERM = new Map<string, Found["perm_mode"]>([["default", "ask"], ["acceptEdits", "auto-edits"], ["auto", "auto"], ["bypassPermissions", "full-auto"], ["plan", "plan"], ["dontAsk", "read-only"]]);
const permOf = (r: any): Found["perm_mode"] =>
  r?.type === "user" && typeof r.permissionMode === "string" && r.permissionMode ? PERM.get(r.permissionMode) ?? "ask" : undefined;

export function claudeFound(path: string, size: number, mtime: number): Found | null {
  const { head, tail } = headTail(path, 48 * 1024);
  let perm: Found["perm_mode"];
  let cwd: string | undefined, model: string | undefined, first: string | undefined, entry: string | undefined, sid: string | undefined;
  // (The first and last prompt of any kind, for a session with none of a person's.)
  let firstAny: string | undefined, lastAny: string | undefined;
  for (const r of head) {
    cwd ??= r.cwd;
    sid ??= r.sessionId;
    entry ??= r.entrypoint;
    if (!first) {
      const p = promptOf(r);
      if (p && !/^\/(clear|exit|resume)\b/.test(commandText(p))) { firstAny ??= commandText(p); if (personal(r, p)) first = commandText(p); }
    }
  }
  let title: string | undefined, last: string | undefined;
  for (const r of tail) {
    if (r.type === "custom-title" && r.customTitle) title = r.customTitle;
    else if (!title && r.type === "ai-title" && r.aiTitle) title = r.aiTitle;
    else if (!title && r.type === "summary" && r.summary) title = r.summary;
    if (r.type === "last-prompt" && r.lastPrompt) last = r.lastPrompt;
    else { const p = promptOf(r); if (p) { lastAny = commandText(p); if (personal(r, p)) last = commandText(p); } }
    cwd ??= r.cwd;
    model = modelOf(r) ?? model; // the latest reply's model: a session can switch models
    perm = permOf(r) ?? perm;
  }
  // A Claude Code transcript whose head and tail hold no prompt (long tool
  // outputs around it) is read through for its first one.
  first ??= firstAny;
  last ??= lastAny;
  if (!first && !last) {
    const hit = scanFor(path, (r) => { const p = promptOf(r); return p && !/^\/(clear|exit|resume)\b/.test(commandText(p)) ? { text: commandText(p), r } : undefined; });
    if (hit) { first = hit.text; cwd ??= hit.r.cwd; sid ??= hit.r.sessionId; }
  }
  if (!first && !last) return null; // no conversation in it
  // The tail of a long transcript can be all tool output: then the last reply
  // anywhere in the file names the model (the first one can be from before a
  // model switch).
  model ??= scanBack(path, modelOf);
  perm ??= head.map(permOf).findLast(Boolean);
  const sub = basename(dirname(path)) === "subagents";
  return {
    harness: "claude",
    id: sub ? basename(path, ".jsonl") : sid ?? basename(path, ".jsonl"),
    path,
    cwd,
    title: clip(title ?? first ?? last ?? "", 120),
    first_prompt: first && clip(first),
    last_prompt: last && clip(last),
    updated_ms: Math.round(mtime),
    size_bytes: size,
    model,
    perm_mode: perm,
    kind: sub ? "subagent" : entry && /^sdk/.test(entry) ? "headless" : "interactive",
    parent_id: sub ? basename(dirname(dirname(path))) : undefined,
  };
}

// A prompt a person entered at Claude Code's own prompt, by the marks Claude Code records on it: typed there (or typed
// while a reply ran and queued), from a human, in a turn a human started. Not a record without those marks (an older
// version's, or a file another writer made), a hand-back of a peer or a subagent (origin peer), a task's notice
// (origin task-notification), a scheduled or an SDK prompt (a program's), a meta record (system reminders, hook and
// skill text), a summary, or a side chain (a subagent's). Tool results, attachments and queue records are no prompt
// at all (ClaudeConvert.push).
// It fails closed: a record that carries any key outside the ones Claude Code writes on a typed prompt is not one.
// Claude Code marks what was not typed with keys of its own (textNotTyped, handedOff, isVirtual, promptRewritten,
// fromAnotherSession, fromConnector, a wake's wakeupSource and scheduledTaskId, hookText, modelOnlyText, the queue's
// queueSkipAttachments and queueTranscriptOnly, and more each release), so a key it adds later counts against the
// record until it is read and added here. The set is the keys Claude Code writes on typed prompts (versions to
// 2.1.3xx), less sessionKind: a background session's records carry it, and `claude --bg PROMPT` starts one from any
// program with a first prompt its record does not tell from a typed one.
const TYPED_KEYS = new Set([
  "type", "uuid", "parentUuid", "timestamp", "message", "sessionId", "cwd", "gitBranch", "version", "userType", "entrypoint", "slug",
  "isSidechain", "permissionMode", "origin", "promptSource", "turnOrigin", "promptId", "turnPosition", "turnPromptId", "dataFlowOn",
  "queueSkipSlashCommands", "imagePasteIds",
]);
// A record Keel wrote with the typed marks (claude-format.ts TYPED: the memory store's transcript) is not one either,
// whatever else it holds: a person's typing is only what their own client recorded.
const typedRecord = (r: any): boolean =>
  r?.type === "user" && r.keelTyped === undefined && r.isSidechain !== true && (r.promptSource === "typed" || r.promptSource === "queued") && r.turnOrigin === "human"
  && r.origin?.kind === "human" && Object.keys(r.origin).length === 1 && Object.keys(r).every((k) => TYPED_KEYS.has(k));

// A record's chain parent. A compaction's boundary starts a chain of its own
// (no parent): the record it follows is its logical parent, so the history
// before it is read too.
const parentOf = (r: any): string | undefined =>
  r.parentUuid ?? (r.type === "system" && r.subtype === "compact_boundary" && r.logicalParentUuid ? r.logicalParentUuid : undefined);

// A message record that can end the branch shown (the newest such is its leaf).
const leafLike = (r: any) => !!r.uuid && (r.type === "user" || r.type === "assistant") && !r.isMeta && !r.isSidechain;

// The records of a branch, in order, converted to events one at a time: a
// whole read converts its chain at once, a transcript followed as it grows
// converts each part its new leaf chains onto (ClaudeChain).
export class ClaudeConvert {
  b = new Builder();
  compactions = 0;
  private lastMsg: string | undefined;
  private trigger: string | undefined;
  push(r: any, fallbackTs: number) {
    const b = this.b;
    const ts = Date.parse(r.timestamp) || fallbackTs;
    if (r.type === "system" && r.subtype === "compact_boundary") { this.trigger = r.compactMetadata?.trigger; return; }
    if (r.type === "user") {
      const c = r.message?.content;
      // A meta message is model-visible and not the owner's words: a note the model reads.
      if (r.isMeta) {
        const t = typeof c === "string" ? c : Array.isArray(c) ? c.filter((x: any) => x?.type === "text").map((x: any) => x.text).join("\n") : "";
        if (t.trim()) b.note(t, ts, true);
        else b.counts.skipped++;
        return;
      }
      // Claude Code's marker of a reply the owner stopped.
      if (typeof c === "string" ? INTERRUPTED.test(c) : Array.isArray(c) && c.length === 1 && c[0]?.type === "text" && INTERRUPTED.test(c[0].text ?? "")) { b.interrupted(); return; }
      if (r.isCompactSummary) {
        const text = typeof c === "string" ? c : resultText(c);
        const trigger = this.trigger;
        b.compacted(typeof text === "string" ? text : text.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n"), ts, { trigger: trigger === "auto" ? "threshold" : trigger === "manual" ? "owner" : undefined });
        this.compactions++;
        this.trigger = undefined;
        return;
      }
      if (typeof c === "string") {
        if (/^<(local-command-stdout|command-stdout|bash-stdout)/.test(c.trim())) { b.counts.skipped++; return; }
        b.user(commandText(c), ts, [], typedRecord(r) && typedWords(c));
        return;
      }
      const texts: string[] = [];
      const images: any[] = [];
      let results = false;
      for (const blk of Array.isArray(c) ? c : []) {
        if (blk?.type === "tool_result") { results = true; b.result({ tool_use_id: blk.tool_use_id, content: resultText(blk.content), is_error: blk.is_error }, ts); }
        else if (blk?.type === "text") texts.push(blk.text);
        else if (blk?.type === "image") images.push(blk);
      }
      // (Each text block is read: a reminder Claude Code adds beside the typed words is a block of its own.)
      if (texts.length || images.length) b.user(texts.join("\n"), ts, images, typedRecord(r) && !results && texts.every((t) => typeof t === "string" && typedWords(t)));
    } else if (r.type === "assistant") {
      const m = r.message ?? {};
      const blocks: any[] = [];
      for (const blk of Array.isArray(m.content) ? m.content : []) {
        if (blk?.type === "text" && blk.text) blocks.push({ type: "text", text: blk.text });
        else if (blk?.type === "tool_use") blocks.push({ type: "tool_use", id: blk.id, name: blk.name, input: blk.input ?? {} });
        else if (blk?.type === "thinking" || blk?.type === "redacted_thinking") b.counts.thoughts_dropped++;
      }
      if (!blocks.length) return;
      b.assistant(blocks, ts, m.model, m.id !== this.lastMsg || b.events[b.events.length - 1]?.kind !== "assistant", shortStop(m.stop_reason));
      this.lastMsg = m.id;
    }
  }
}

const blocksOf = (r: any, type: string): any[] => (Array.isArray(r?.message?.content) ? r.message.content.filter((b: any) => b?.type === type) : []);

// The records of one reply that the chain of parents passes by. `join` takes a chain and the records it was
// found in (in file order) and gives the chain with them, each in its place in the file: the reply's other
// assistant records (the same message id, under a record of the reply) and the results of its calls that the
// chain does not hold. It keeps the last reply, so a chain that comes in parts goes on from it.
class Replies {
  private msg: string | undefined;
  private open = new Set<string>(); // its calls with no result yet
  // The records of the last reply and what follows them: a record under any of them goes on from it.
  members = new Set<string>();
  join(chain: any[], all: any[]): any[] {
    const at = new Map<any, number>(all.map((r, i) => [r, i]));
    const chained = new Set<string>(chain.map((r) => r.uuid));
    const answered = new Set<string>(chain.flatMap((r) => blocksOf(r, "tool_result").map((b) => b.tool_use_id)));
    const out: any[] = [];
    const add = (r: any) => {
      out.push(r);
      this.members.add(r.uuid);
      for (const b of blocksOf(r, "tool_use")) this.open.add(b.id);
      for (const b of blocksOf(r, "tool_result")) this.open.delete(b.tool_use_id);
    };
    let i = 0;
    const beside = (to: number) => {
      for (; i < to; i++) {
        const r = all[i];
        if (!r.uuid || chained.has(r.uuid) || !this.members.has(parentOf(r) ?? "")) continue;
        const results = r.type === "user" ? blocksOf(r, "tool_result") : [];
        if (r.type === "assistant" ? this.msg !== undefined && r.message?.id === this.msg : results.length && results.every((b) => this.open.has(b.tool_use_id) && !answered.has(b.tool_use_id))) add(r);
        else if (r.type !== "assistant" && r.type !== "user") this.members.add(r.uuid);
      }
    };
    for (const r of chain) {
      beside(at.get(r) ?? 0);
      const prompt = r.type === "user" && !r.isMeta && !blocksOf(r, "tool_result").length;
      if (prompt || (r.type === "assistant" && (r.message?.id === undefined || r.message.id !== this.msg))) {
        this.msg = prompt ? undefined : r.message?.id;
        this.members.clear();
        this.open.clear();
      }
      add(r);
    }
    beside(all.length);
    return out;
  }
}

// The branch of a transcript followed as the file grows. Records are pushed as
// they are read; `advance` gives the records the newest leaf adds to the
// branch, in order, when that leaf chains back to the branch's last leaf (or
// to a record of the reply it belongs to: another call's result). Only records after that leaf are kept (a child is written after its parent,
// so nothing before it can join the branch). A leaf that does not chain back
// (the owner rewound and went on from an earlier message) says so: the caller
// reads the file again from its start.
export class ClaudeChain {
  private replies = new Replies();
  private after: any[] = [];
  push(records: any[]) {
    for (const r of records) if (r?.uuid) this.after.push(r);
  }
  advance(): any[] | "rewound" {
    const at = this.after.findLastIndex(leafLike);
    if (at < 0) return [];
    const byId = new Map<string, any>();
    for (let i = 0; i <= at; i++) byId.set(this.after[i].uuid, this.after[i]);
    const seg: any[] = [];
    const seen = new Set<string>();
    const { members } = this.replies;
    let reached = !members.size;
    for (let r: any = this.after[at]; r && !seen.has(r.uuid); ) {
      seen.add(r.uuid);
      seg.push(r);
      const up = parentOf(r);
      if (up && members.has(up)) { reached = true; break; }
      r = up ? byId.get(up) : undefined;
    }
    // The branch's start (the first leaf) chains to nothing it holds; a later leaf must reach the last one.
    if (!reached) return "rewound";
    const joined = this.replies.join(seg.reverse(), this.after.slice(0, at + 1));
    this.after = this.after.slice(at + 1);
    return joined;
  }
}

export async function readClaude(path: string): Promise<Read> {
  const st = statSync(path);
  const found = claudeFound(path, st.size, st.mtimeMs);
  if (!found) throw new Error("this transcript holds no conversation");
  const lines = readLines(await Bun.file(path).text());
  const records = lines.records;
  const byId = new Map<string, any>();
  let leaf: any;
  // Every record with a uuid is a link of the chain (attachments and progress
  // records sit between messages); only messages are converted.
  for (const r of records) {
    if (!r.uuid) continue;
    byId.set(r.uuid, r);
    if (leafLike(r)) leaf = r;
  }
  if (!leaf) for (const r of records) if (r.uuid && (r.type === "user" || r.type === "assistant")) leaf = r; // a subagent's file is all sidechain
  const chain: any[] = [];
  const seen = new Set<string>();
  const up = (r: any) => { const p = parentOf(r); return p ? byId.get(p) : undefined; };
  for (let r = leaf; r && !seen.has(r.uuid); r = up(r)) {
    seen.add(r.uuid);
    chain.push(r);
  }
  chain.reverse();
  found.model = chain.map(modelOf).findLast(Boolean) ?? found.model;
  // The fast listing samples the file, not its active branch. Only this
  // branch's recorded mode can set the new session's permissions.
  found.perm_mode = chain.map(permOf).findLast(Boolean);
  const conv = new ClaudeConvert();
  const b = conv.b;
  const notes: string[] = [];
  // The chain alone, as it was read before Replies (Read.older).
  const alone = new ClaudeConvert(), to: NonNullable<Older["to"]> = [];
  const size = () => { const e = alone.b.events.at(-1); return `${alone.b.events.length} ${e && itemsOf(e)}`; };
  const joined = new Replies().join(chain, records);
  for (const r of joined) {
    conv.push(r, st.mtimeMs);
    if (joined.length === chain.length || !seen.has(r.uuid)) continue;
    const was = size();
    alone.push(r, st.mtimeMs);
    if (size() !== was) to[alone.b.events.length - 1] = { items: b.events.length, last: lastHeld(b.events.at(-1)) };
  }
  const compactions = conv.compactions;
  if (compactions) notes.push(`Claude Code compacted this conversation ${compactions === 1 ? "once" : `${compactions} times`}: all of it is here, and the model reads from the last summary on, as it did there.`);
  notes.push(...damageNotes(lines));
  if (b.counts.thoughts_dropped) notes.push(`${b.counts.thoughts_dropped} thinking block${b.counts.thoughts_dropped === 1 ? " is" : "s are"} not carried: signatures belong to the model that wrote them.`);
  return { found, events: b.events, counts: b.counts, notes, ...(joined.length > chain.length ? { older: { events: alone.b.events, to } } : {}) };
}
