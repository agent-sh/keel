// Commands: one registry feeds the palette, the keymap and the shortcut sheet.
// A feature lane adds its own with registerCommand; nothing else needs editing.
import type { ReactNode } from "react";
import { modalOpen } from "./overlay.ts";

export type Command = {
  id: string;
  label: string;
  group?: string; // heading in the palette and the shortcut sheet
  keys?: string; // "mod+k", "mod+shift+o", "alt+m", "escape"; mod is Ctrl, or Cmd on a Mac
  // Where the key does this, for the shortcut sheet: a key that does several things
  // (Esc) is one line there, each case with its place ("while a turn works").
  where?: string;
  icon?: ReactNode;
  words?: string; // extra words the palette matches
  when?: () => boolean; // shown and bound only when true
  run: () => void;
  // The shortcut also fires while typing in a field. One with a modifier does
  // anyway; a function that says no keeps even that one out of a field (a key
  // the platform's text editing owns).
  inInput?: boolean | (() => boolean);
  // Its own dialog is open now. While a dialog or a menu is open no command
  // key acts on the page under it; only the key of that dialog's own command
  // does (the same key closes it).
  over?: () => boolean;
};

const commands = new Map<string, Command>();
const subs = new Set<() => void>();
let version = 0;
export function registerCommand(...list: Command[]) {
  for (const c of list) commands.set(c.id, c);
  version++;
  subs.forEach((f) => f());
}
export const allCommands = () => [...commands.values()].filter((c) => !c.when || c.when());
// Every command, also the ones that do not apply now: the shortcut sheet is a
// reference, and a key that works only while a turn runs (Esc stops it) belongs in it.
export const everyCommand = () => [...commands.values()];
export const commandsVersion = () => version;
export const onCommands = (f: () => void) => (subs.add(f), () => void subs.delete(f));
// Told the id of each command a key runs (what the owner presses is recorded from it: lib/presses.ts).
export const keyRan = new Set<(id: string) => void>();
// Whether a command is registered, shown or not (a feature that opens its own panel names it `panel-<id>`).
export const hasCommand = (id: string) => commands.has(id);
export const runCommand = (id: string) => commands.get(id)?.run();
export const commandBinding = (id: string) => commands.get(id)?.keys;
// The primary binding as the owner reads it, or an empty label for a command with no shortcut.
export const commandKeys = (id: string) => { const k = commandBinding(id); return k ? keyLabel(k).join(" ") : ""; };
export function withCommandKeys(label: string, id: string) {
  const keys = commandKeys(id);
  return keys ? `${label} (${keys})` : label;
}

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

// A key press that belongs to an input method: a word is being composed, and
// the Enter that confirms it is not the field's. Some browsers say so on the
// event; one sends that Enter after the composition ended, with key code 229.
// Every field that acts on Enter asks this first.
export const composing = (e: KeyboardEvent | { nativeEvent: KeyboardEvent }): boolean => {
  const n = "nativeEvent" in e ? e.nativeEvent : e;
  return n.isComposing || n.keyCode === 229;
};

// The message box's own keys, named once for the box and the shortcut sheet.
export const QUEUE_KEYS = "mod+shift+enter";
// In the start box: start the session and stay in the box, without opening it.
export const BACKGROUND_KEYS = "alt+enter";
// What sends and what makes a new line, by the owner's "Send with" setting.
export const SEND_KEYS = (enterSends: boolean) => (enterSends ? { send: "enter", newline: "shift+enter" } : { send: "mod+enter", newline: "enter" });

export function matches(e: KeyboardEvent, spec: string): boolean {
  const parts = spec.toLowerCase().split("+");
  const key = parts.pop()!;
  const mod = parts.includes("mod");
  const want = {
    ctrl: parts.includes("ctrl") || (mod && !isMac),
    meta: parts.includes("meta") || (mod && isMac),
    shift: parts.includes("shift"),
    alt: parts.includes("alt"),
  };
  if (e.ctrlKey !== want.ctrl || e.metaKey !== want.meta || e.altKey !== want.alt) return false;
  // Shifted punctuation reports the shifted character; compare by code for those.
  const k = e.key.toLowerCase();
  const codeKey = e.code.replace(/^Key|^Digit/, "").toLowerCase();
  const named: Record<string, string> = { "[": "bracketleft", "]": "bracketright", "/": "slash", ",": "comma", ".": "period", "\\": "backslash", "=": "equal", "-": "minus" };
  const hit = k === key || codeKey === key || (named[key] && e.code.toLowerCase() === named[key]);
  return !!hit && e.shiftKey === want.shift;
}

export function installKeymap() {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || composing(e)) return;
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    // Whether a dialog covers the page is asked only of a key some command takes: a letter
    // typed in the message box asks the page nothing.
    let covered: boolean | undefined;
    // (Whether a command applies now is asked only of one whose keys these are: the questions
    // read the page, and a letter in the box would ask each of them.)
    for (const c of commands.values()) {
      if (!c.keys) continue;
      const inInput = typeof c.inInput === "function" ? c.inInput() : c.inInput;
      if (typing && typeof c.inInput === "function" && !inInput) continue;
      // Each of a command's keys is judged alone: of "end mod+end" only the second fires
      // in a field, and plain End stays the field's (the caret goes to the line's end).
      if (c.keys.split(" ").some((k) => (!typing || inInput || /mod|ctrl|meta|alt/.test(k)) && matches(e, k))) {
        if (c.when && !c.when()) continue;
        if ((covered ??= modalOpen()) && !c.over?.()) continue;
        e.preventDefault();
        keyRan.forEach((f) => f(c.id));
        c.run();
        return;
      }
    }
  };
  // One Escape press acts once. A held key repeats its keydown (and the first
  // one may already have taken the page to the parent or closed a menu), so
  // every Escape keydown after the first, until the key comes up, is dropped
  // before anything sees it: the body, the controls and the message box alike.
  let escDown = false;
  const onEscDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    if (e.repeat || escDown) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    escDown = true;
  };
  const onEscUp = (e: KeyboardEvent) => { if (e.key === "Escape") escDown = false; };
  const onBlur = () => { escDown = false; };
  addEventListener("keydown", onEscDown, true);
  addEventListener("keyup", onEscUp, true);
  addEventListener("blur", onBlur);
  addEventListener("keydown", onKey);
  return () => {
    removeEventListener("keydown", onEscDown, true);
    removeEventListener("keyup", onEscUp, true);
    removeEventListener("blur", onBlur);
    removeEventListener("keydown", onKey);
  };
}

// "mod+shift+o" -> ["Ctrl", "Shift", "O"] (or the Mac symbols).
export function keyLabel(spec: string): string[] {
  return spec.split(" ")[0]!.split("+").map((p) => {
    const l = p.toLowerCase();
    if (l === "mod") return isMac ? "⌘" : "Ctrl";
    if (l === "shift") return isMac ? "⇧" : "Shift";
    if (l === "alt") return isMac ? "⌥" : "Alt";
    if (l === "ctrl") return isMac ? "⌃" : "Ctrl";
    if (l === "escape") return "Esc";
    if (l === "enter") return "Enter";
    if (l === "end") return "End";
    if (l === "pageup") return "PgUp";
    if (l === "pagedown") return "PgDn";
    if (l === "arrowup") return "↑";
    if (l === "arrowdown") return "↓";
    if (l === "arrowright") return "→";
    if (l === "arrowleft") return "←";
    if (l === "tab") return "Tab";
    return p.length === 1 ? p.toUpperCase() : p[0]!.toUpperCase() + p.slice(1);
  });
}

// Palette and picker matching: every word of the query must appear in the
// text, word starts score higher; a short tight subsequence ("nsess" for
// "new session") is the fallback.
// Case and accents fold as the daemon's search folds them (École = ecole).
const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();

export function fuzzy(query: string, text: string): number {
  const q = fold(query).trim();
  if (!q) return 1;
  const s = fold(text);
  let total = 0;
  for (const w of q.split(/\s+/)) {
    const at = s.indexOf(w);
    if (at < 0) { total = -1; break; }
    const boundary = at === 0 || /[\s/_.:(-]/.test(s[at - 1]!);
    total += 100 + w.length * 10 - Math.min(at, 60) + (boundary ? 80 : 0);
  }
  if (total > 0) return total;
  let j = 0, first = -1, score = 0;
  for (let i = 0; i < s.length && j < q.length; i++) {
    if (s[i] !== q[j]) continue;
    if (first < 0) first = i;
    score += i === 0 || /[\s/_.-]/.test(s[i - 1]!) ? 6 : 1;
    j++;
    if (i - first > q.length * 3) return 0;
  }
  return j === q.length ? score : 0;
}
