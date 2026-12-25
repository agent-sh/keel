// A call's arguments as the model wrote them: JSON text, or text with a fault that is named and never repaired.
// (Bun's parser says what it expected and not where, so the place comes from a scan of Keel's own. It runs only
// over text the strict parser refused.)
import type { ArgsNote } from "./types.ts";

// `at`: where, counting from 0 in UTF-16 units. `kind`: one of `cut`, `quote`, `escape`, `extra` and `other`, or
// `would-` and the slips a repair could undo without a guess (`control`, `escape`, `comma`, joined with `+`) when
// the text has no other fault. The ledger counts the kinds, so that whether to repair is decided on numbers.
export type Fault = { at: number; why: string; kind: string };

const SHOWN: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };
// Control characters as JSON spells them, so a text shows on one line.
export const shownControls = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, (c) => SHOWN[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const NAMED: Record<string, string> = { "\n": "line break", "\r": "carriage return", "\t": "tab" };
const LITERAL = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

// The fault that keeps a text from being JSON, or nothing: the first one no repair could undo, else the first slip.
// One pass with a stack of its own, so neither a long text nor a deep one holds or overflows it.
export function jsonFault(s: string): Fault | undefined {
  const slips = new Set<string>();
  let slip: Fault | undefined, i = 0;
  const slipped = (kind: string, at: number, why: string) => { slips.add(kind); slip ??= { at, why, kind }; };
  const ws = () => { while (i < s.length && " \t\n\r".includes(s[i]!)) i++; };
  const string = (): Fault | undefined => {
    const start = i++;
    let doubled: Fault | undefined, control = false;
    for (; s[i] !== '"'; i++) {
      const c = s[i], n = s[i + 1];
      if (c === undefined || (c === "\\" && n === undefined)) return { at: start, why: "a string starts that never ends", kind: "cut" };
      if (c < " ") { slipped("control", i, `a raw ${NAMED[c] ?? "control character"} inside a string, write it as \`${shownControls(c)}\``); continue; }
      if (c !== "\\") continue;
      if ('"\\/bfnrt'.includes(n!)) { control ||= n === "b" || n === "f"; i++; continue; }
      if (n === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { i += 5; continue; }
      const either = "'`$".includes(n!);
      const why = n === "u" ? "`\\u` needs four hex digits after it, or write a backslash as `\\\\`"
        : `\`\\${shownControls(String.fromCodePoint(s.codePointAt(i + 1)!))}\` is not a JSON escape, ${either ? "drop the backslash, or write it as `\\\\` if the text has one" : "write a backslash as `\\\\`"}`;
      const bad: Fault = { at: i, why, kind: "escape" };
      // What was meant is not clear here: an over-escaped quote, or a backslash of the text's own.
      if (either || (n === "u" && /[0-9a-fA-F]/.test(s[i + 2] ?? ""))) return bad;
      doubled ??= bad;
    }
    i++;
    // Beside a `\b` or a `\f` the string's other escapes are in doubt too.
    if (doubled && control) return doubled;
    if (doubled) slipped("escape", doubled.at, doubled.why);
    return undefined;
  };
  const closers: ("}" | "]")[] = [];
  let want: "value" | "key" | "after" = "value", opened = false, comma = -1, quoted = false;
  for (;;) {
    ws();
    const c = s[i], close = closers.at(-1);
    if (c === undefined) {
      if (want !== "after" || close) return { at: s.length, why: "the text ends before the JSON is closed", kind: "cut" };
      return slip && { ...slip, kind: `would-${[...slips].sort().join("+")}` };
    }
    if (want === "after") {
      if (!close) return { at: i, why: "there is more text after the end of the JSON value", kind: "extra" };
      if (c === close) { closers.pop(); quoted = false; i++; continue; }
      if (c !== ",") return { at: i, why: `expected \`,\` or \`${close}\`${quoted ? ' (is a `"` inside a string not escaped?)' : ""}`, kind: quoted ? "quote" : "other" };
      comma = i++; want = close === "}" ? "key" : "value";
      continue;
    }
    if (c === close && (opened || comma >= 0)) {
      if (!opened) slipped("comma", comma, `a comma with nothing after it before \`${close}\``);
      closers.pop(); i++; want = "after"; opened = quoted = false; comma = -1;
      continue;
    }
    opened = false; comma = -1; quoted = c === '"';
    if (want === "key") {
      if (!quoted) return { at: i, why: "expected a field name in double quotes", kind: "other" };
      const bad = string();
      if (bad) return bad;
      ws();
      if (i >= s.length) continue;
      if (s[i] !== ":") return { at: i, why: "expected `:` after the field name", kind: "other" };
      i++; want = "value";
      continue;
    }
    if (quoted) { const bad = string(); if (bad) return bad; }
    else if (c === "{" || c === "[") { closers.push(c === "{" ? "}" : "]"); i++; want = c === "{" ? "key" : "value"; opened = true; continue; }
    else {
      LITERAL.lastIndex = i;
      const hit = LITERAL.exec(s);
      if (!hit) return { at: i, why: "expected a value", kind: "other" };
      i += hit[0].length;
    }
    want = "after";
  }
}

// What a call's block holds of its arguments' text: the input, or an empty one and the text beside it. A text of
// nothing, or `null`, is an empty input.
export function callInput(text: string): { input: unknown; json?: ArgsNote } {
  if (!text.trim()) return { input: {} };
  try { return { input: JSON.parse(text) ?? {} }; } catch { return { input: {}, json: { raw: text, bad: jsonFault(text)?.kind ?? "other" } }; }
}
