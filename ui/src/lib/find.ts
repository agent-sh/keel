// The page's own Find in a conversation (components/FindBar.tsx). The browser's
// Find reaches only what is drawn; this one reaches every place the
// conversation holds the text: a folded step, a closed call's input and
// output, rows not drawn yet, and the part of the history the page has not
// read, which the daemon finds in its search index (GET
// /api/sessions/:id/find, src/server/routes/find-read.ts).
//
// A place is a unit of the transcript: a prompt, a reply's prose (with what
// it said between calls), or a call (its input and its output, which its card
// shows). The text of each is the one the index keeps of it, so a place the
// daemon counts and the same place once read count alike. Kept pure: events
// and the daemon's answer go in, the places and their order come out.
import type { StoredEvent } from "../../../src/core/types.ts";

// Case and accents fold the way the daemon's index folds them (é = e = É).
const unaccented = (s: string) => s.normalize("NFKD").replace(/\p{M}+/gu, "");
export const fold = (s: string) => unaccented(s).toLowerCase();

function searchable(s: string, needle: string): { text: string; first: number; at: Uint32Array | null } {
  const plain = /^[\x00-\x7f]*$/.test(s) ? s : unaccented(s);
  // Final sigma depends on the surrounding word. Fold the whole string exactly as the counter does.
  const text = plain.toLowerCase();
  const first = text.indexOf(needle);
  if (first < 0 || (plain === s && text.length === s.length)) return { text, first, at: null };

  // Each folded UTF-16 offset points to the start of its original character.
  const at = new Uint32Array(text.length + 1);
  let original = 0, folded = 0;
  for (const ch of s) {
    const width = ch.charCodeAt(0) < 128 ? 1 : fold(ch).length;
    for (let j = 0; j < width; j++) at[folded++] = original;
    original += ch.length;
  }
  at[folded] = original;
  return { text, first, at };
}

function originalRange(at: Uint32Array | null, start: number, end: number): [number, number] {
  if (!at) return [start, end];
  // A match can end inside a ligature's expansion. Include the entire printed character.
  while (at[end] === at[end - 1]) end++;
  return [at[start]!, at[end]!];
}

export function rangesOf(s: string, needle: string, limit = Infinity): [number, number][] {
  if (!needle || limit <= 0) return [];
  const out: [number, number][] = [];
  const { text, first, at } = searchable(s, needle);
  for (let start = first; start >= 0; start = text.indexOf(needle, start + needle.length)) {
    const end = start + needle.length;
    out.push(originalRange(at, start, end));
    if (out.length >= limit) break;
  }
  return out;
}

// The selected occurrence only. A card may draw a clipped result, so land on its last match if needed.
export function selectedRange(s: string, needle: string, k: number): [number, number] | null {
  if (!needle || k < 0) return null;
  const { text, first, at } = searchable(s, needle);
  let start = first;
  if (start < 0) return null;
  for (let i = 0; i < k; i++) {
    const next = text.indexOf(needle, start + needle.length);
    if (next < 0) break;
    start = next;
  }
  const end = start + needle.length;
  return originalRange(at, start, end);
}

export function count(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) n++;
  return n;
}

// A unit of the transcript Find lands on. `key`: the same for the place the
// daemon names and the place once read (a call by its id, else the event).
export type Unit = { key: string; ev: string; call?: string; seq: number; text: string };

const strings = (v: unknown, out: string[]) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
};
const resultText = (c: unknown) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n") : "";

// The units of a branch's events, in its order. A call's output joins its call
// (the card shows both); an output whose call is not held is a unit of its own.
export function unitsOf(events: readonly StoredEvent[]): Unit[] {
  const out: Unit[] = [];
  const calls = new Map<string, Unit>();
  for (const e of events) {
    const d = e.data ?? {};
    if (e.kind === "user") {
      const text = d.text === "(image)" || d.text === "(attached file)" ? "" : String(d.text ?? "");
      const files = (d.images ?? []).filter((b: any) => b?.type === "attachment").map((b: any) => String(b.name ?? ""));
      const all = [text, ...files].filter(Boolean).join(" ");
      if (all) out.push({ key: e.id, ev: e.id, seq: e.seq, text: all });
    } else if (e.kind === "assistant") {
      if (d.stop === "refusal") continue;
      const blocks: any[] = d.blocks ?? [];
      const prose = blocks.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n");
      if (prose) out.push({ key: e.id, ev: e.id, seq: e.seq, text: prose });
      for (const b of blocks) {
        if (b?.type !== "tool_use" || !b.id) continue;
        const u: Unit = { key: `call:${b.id}`, ev: e.id, call: b.id, seq: e.seq, text: strings(b.input, []).join(" ") };
        calls.set(b.id, u);
        out.push(u);
      }
    } else if (e.kind === "tool_result") {
      for (const r of d.results ?? []) {
        const text = resultText(r?.content);
        if (!text) continue;
        const u = calls.get(r.tool_use_id);
        if (u) u.text = u.text ? `${u.text}\n${text}` : text;
        else out.push({ key: `call:${r.tool_use_id}`, ev: e.id, call: r.tool_use_id, seq: e.seq, text });
      }
    }
  }
  return out;
}

// A place Find stops at: the unit, which of its matches, and whether the page holds it.
export type Place = { key: string; ev: string; call?: string; seq: number; k: number; held: boolean };
// What the daemon found outside the part the page holds.
export type Outside = { event: string; seq: number; call?: string; count: number };
type MatchGroup = Omit<Place, "k"> & { start: number; count: number };
type Places = { groups: MatchGroup[]; total: number; notHeld: number };

// Keep one contiguous range of match numbers per unit, even for thousands of hits in one output.
// The daemon's earlier units come first, then the page's, then the daemon's later units.
export function placesOf(units: readonly Unit[], outside: readonly Outside[], needle: string, first: number): Places {
  if (!needle) return { groups: [], total: 0, notHeld: 0 };
  const held: MatchGroup[] = [];
  const keys = new Set<string>();
  for (const u of units) {
    const n = count(fold(u.text), needle);
    if (!n) continue;
    keys.add(u.key);
    held.push({ key: u.key, ev: u.ev, call: u.call, seq: u.seq, held: true, start: 0, count: n });
  }
  const before: MatchGroup[] = [], after: MatchGroup[] = [];
  const remote = new Map<string, MatchGroup>();
  let notHeld = 0;
  for (const o of outside) {
    const key = o.call ? `call:${o.call}` : o.event;
    if (keys.has(key) || o.count <= 0) continue;
    notHeld += o.count;
    const existing = remote.get(key);
    if (existing) {
      existing.count += o.count; // The daemon found both the input and the return of this call.
      continue;
    }
    const group = { key, ev: o.event, call: o.call, seq: o.seq, held: false, start: 0, count: o.count };
    remote.set(key, group);
    (o.seq < first ? before : after).push(group);
  }
  const groups = [...before, ...held, ...after];
  let total = 0;
  for (const group of groups) {
    group.start = total;
    total += group.count;
  }
  return { groups, total, notHeld };
}

export function placeAt(list: Places, index: number): Place | null {
  if (index < 0 || index >= list.total) return null;
  let lo = 0, hi = list.groups.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (list.groups[mid]!.start <= index) lo = mid;
    else hi = mid - 1;
  }
  const { key, ev, call, seq, held, start } = list.groups[lo]!;
  return { key, ev, call, seq, held, k: index - start };
}

// Where the place that was current stands in a new list (the part grew, the
// text arrived): the same unit and match, else the nearest of the same unit.
export function placeAgain(list: Places, was: Place | null): number {
  if (!was || !list.total) return list.total ? 0 : -1;
  let nearest: MatchGroup | undefined;
  for (const group of list.groups) {
    if (group.key !== was.key) continue;
    if (was.k < group.count) return group.start + was.k;
    if (!nearest || group.count > nearest.count) nearest = group;
  }
  return nearest ? nearest.start + nearest.count - 1 : 0;
}

// What the bar says of the matches: "3 of 12", "No matches", "12+" when the daemon stopped reading.
export function tally(at: number, total: number, more: boolean): string {
  if (!total) return "No matches";
  return `${at + 1} of ${total}${more ? "+" : ""}`;
}

// Whether the find key is the page's: the platform's key (Cmd+F on a Mac,
// Ctrl+F elsewhere), pressed in the conversation's pane or in no field of
// another place. A terminal and an editor keep their own Ctrl+F, and on a Mac
// Ctrl+F stays the text fields' (it moves the caret).
export function findKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }, mac: boolean): boolean {
  if (e.key.toLowerCase() !== "f" || e.altKey || e.shiftKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}
