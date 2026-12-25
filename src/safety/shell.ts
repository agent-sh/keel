// Shell command analysis for the permission gate: split a command line into
// the simple commands it runs, decide which are read-only, which are high
// risk, and whether a stored rule covers each one. Pure functions.
import { ENDS, KEPT, READERS, SHIMMED, anyArguments, denied, long, xargsCommand } from "./shell-reads.ts";
import { findActions, name, unwrap } from "./risk-words.ts";

// One simple command: its words with quotes removed, and whether it writes
// through a redirection. `nested`: it runs inside a substitution or a
// subshell, so a `cd` in it does not say where the commands after it run.
// `unknown`: the parser could not account for it, so it is never a read.
// `heredoc`: a line of a here-document read as a script, for the risk rules
// alone: it runs only if the command it feeds runs it, and that one is judged.
// `doc`: on the first part of a here-document, its text, number of parts and whether only its prefix could be read.
// `here`: the word of its here-string (`<<< WORD`), its quotes taken off and its expansions left as written.
// `after`: on the last command of a loop or a group, the word of the here-string that stands behind its end.
// `loop`: on the first command after a `for NAME in WORDS` header, the name and the words it takes in turn.
// A redirect is kept wherever it stands: one after a group, a loop or a
// conditional, or with no command at all, is a part with no words.
// `dyn`: the words (by index) an expansion makes ($x, $(...), {a,b}), so what
// they hold, and with `splits` how many words they are, is not known from the
// text; `how` says, for each of them in the same order, what is known of it.
// `inputs`: the files it reads through a redirect. `sep`: the operator that
// ends it when that is not `;` or a newline. `flow`: a loop, a conditional, a
// group or an assigning expansion stands before it in the line, so a variable
// may not hold what the line's first words gave it. `led`: the operator that stands before it when that is `||`, `|`,
// `|&` or `&`, whatever it follows (a command, a group, a subshell): it runs only when that failed, as one side of a
// pipe, or after what stands before it was sent to the background. `def`: its words are a function's name, with the
// `()` of a definition right after them (`cd () ...`, `function cd () ...`): they run nothing. `loops`: all the `flow`
// before it is loops of the form `for NAME in WORDS; do ...; done` that nothing is chained or piped to: their bodies run.
// A find that does several things (-exec a ; -exec b ; -delete) is a part for each (findActions).
export type Simple = { words: string[]; text: string; redirects: boolean; nested?: true; unknown?: true; heredoc?: true; doc?: string; docSpan?: number; docUnread?: true; here?: string; after?: string; loop?: { name: string; items: string[] }; dyn?: number[]; splits?: true; how?: Made[]; inputs?: string[]; targets?: Made["vars"]; quotes?: number[]; sep?: string; led?: string; flow?: true; loops?: true; def?: true };

// What is known of a word an expansion makes. `one`: it stays one word (every
// expansion in it is inside double quotes, and no glob or brace is). `lead`:
// its literal text before the first expansion. `subs`: the commands of each
// $(...) and `...` in it. `vars`: each plain $name and ${name}, with where it
// stands in the word. `rest`: something else makes it too (a glob, braces,
// ${x:-y}, $'..', $"..", arithmetic, a positional or special parameter).
export type Made = { one: boolean; lead: string; subs: Simple[][]; vars: { name: string; at: number; len: number }[]; rest: boolean };

const FIND_MAX = 64; // things one find does; a line with more is not followed
const OPS = ["&&", "||", "|&", ";;", ";", "|", "&", "\n"];
const OPS_START = "&|;\n"; // the characters an operator starts with: most characters start none
// A variable's name that neither the shell nor a program reads for itself: small letters, and not one of KEPT.
const PLAIN = /^[a-z_][a-z0-9_]*$/;
// What stands before the ( of an array assignment: NAME=, NAME+=, or an element's NAME[n]=.
const ARRAY_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=$/;
// The elements of an array assignment's body when each is a plain word (a letter, a digit or one of the characters of a path, in
// quotes or not), else null.
export function literalElements(body: string): string[] | null {
  const items = body.trim().split(/\s+/).filter(Boolean);
  if (!items.length || items.length > 32) return null;
  const out: string[] = [];
  for (const it of items) {
    const w = /^(["'])(.*)\1$/.exec(it)?.[2] ?? it;
    if (!/^[A-Za-z0-9_.\/~@%+,:=-]+$/.test(w)) return null;
    out.push(w);
  }
  return out;
}
// Leading words that are syntax, not commands.
const CONTROL = /^(if|then|else|elif|fi|do|done|while|until|esac|\{|\}|!|time)$/;
// What a redirect may write to without changing anything.
const SINK = /^\/dev\/null$/;
type Redirect = ">" | ">&" | "<" | "<&" | "<<<" | "<<" | "<<-";

// The text of $'...' as bash hands it on: its escapes read (\n, \t, \\, \', \", \NNN, \xHH, \x{H...}, \uHHHH,
// \UHHHHHHHH, \cX), an escape bash does not know left as written, and the text cut at a NUL as bash cuts it (a
// NUL an escape makes: \0, \x{}, \c@, \400). What is no ASCII character is not followed to the byte: a code past
// Unicode's last, or the bytes left of a character \c took the first byte of, stand as U+FFFD.
const ANSI_NAMED: Record<string, string> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
export function ansiC(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\" || i + 1 >= body.length) { out += c; continue; }
    const rest = body.slice(i + 1, i + 10);
    const named = ANSI_NAMED[rest[0]!];
    let ch: string;
    if (named !== undefined) { ch = named; i++; }
    else if (rest.startsWith("x{")) {
      // (\x{H...}: every hex digit to the brace, which may be missing; the character is the last byte, 0 with none.)
      let k = i + 3;
      while (k < body.length && /[0-9a-fA-F]/.test(body[k]!)) k++;
      ch = String.fromCharCode(parseInt(body.slice(Math.max(i + 3, k - 2), k) || "0", 16));
      i = body[k] === "}" ? k : k - 1;
    } else if (rest[0] === "c" && rest.length > 1) {
      // (\cX is control-X, \c? is DEL; of two backslashes after \c bash takes both as the one character. Of a
      // character that is not ASCII bash takes its first byte.)
      const cp = body.codePointAt(i + 2)!;
      const first = cp < 0x80 ? cp : cp < 0x800 ? 0xc0 | (cp >> 6) : cp < 0x10000 ? 0xe0 | (cp >> 12) : 0xf0 | (cp >> 18);
      ch = rest[1] === "?" ? "\x7f" : String.fromCharCode(first & 0x1f) + (cp < 0x80 || !(first & 0x1f) ? "" : "\ufffd");
      i += rest[1] === "\\" && rest[2] === "\\" ? 3 : cp > 0xffff ? 3 : 2;
    } else {
      const m = /^(?:([0-7]{1,3})|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))/.exec(rest);
      if (!m) { out += c; continue; }
      const code = m[1] !== undefined ? parseInt(m[1], 8) & 0xff : parseInt(m[2] ?? m[3] ?? m[4]!, 16);
      ch = code > 0x10ffff ? "\ufffd" : String.fromCodePoint(code);
      i += m[0].length;
    }
    if (ch[0] === "\0") return out;
    out += ch;
  }
  return out;
}

// Split on shell operators outside quotes. Command and process substitutions
// ($(...), `...`, <(...), >(...)) are analysed as commands of their own. Null:
// not a command line a shell would run (an open quote or substitution, a
// redirect with no target). A line with text and no part comes back as one
// unknown part, never as nothing.
export function splitCommand(cmd: string): Simple[] | null {
  return split(cmd);
}

// A shell reading stdin can run complete lines before a syntax error in the rest. A partial result
// is a fact about that prefix only: it never turns a parse failure into an allowed script.
type Prefix = { parts?: Simple[]; count: number };
export function splitDocument(cmd: string): { parts: Simple[]; unread: boolean } {
  const prefix: Prefix = { count: 0 };
  const parts = split(cmd, prefix);
  return parts ? { parts, unread: false } : { parts: prefix.parts?.slice(0, prefix.count) ?? [], unread: true };
}

function split(cmd: string, prefix?: Prefix): Simple[] | null {
  if (level === 0) { read = 0; allowed = 8 * cmd.length + 4096; }
  const r = scan(cmd, 0, false, false, false, prefix);
  if (!r) return null;
  if (!r.parts.length && cmd.trim()) return [{ words: [], text: cmd.trim(), redirects: false, unknown: true }];
  return r.parts;
}

// The commands from `start`: to the end of the text, or (`inner`) to the `)`
// that closes the substitution they are in.
// Nesting deeper than this is not followed: the cost of reading it grows with the square of its depth.
let level = 0;
// Each `((` that does not close is read to the end of the text to find that out: a line of them is quadratic. What
// the arithmetic reads in all is bounded by a multiple of the line's length; past it the line is not followed
// (null, as for a nesting too deep), which no real script reaches.
let read = 0;
let allowed = 0;
// `bare`: the text is the elements of an array assignment, A=( ... ): words, not a command. What the shell
// runs in them (the substitutions) is read as commands; the words themselves are not one.
function scan(cmd: string, start: number, inner: boolean, flow = false, bare = false, prefix?: Prefix): { parts: Simple[]; end: number } | null {
  if (level >= 64) return null;
  level++;
  try { return scanIn(cmd, start, inner, flow, bare, prefix); } finally { level--; }
}
function scanIn(cmd: string, start: number, inner: boolean, flow: boolean, bare: boolean, prefix?: Prefix): { parts: Simple[]; end: number } | null {
  const out: Simple[] = [];
  if (prefix) prefix.parts = out;
  let words: string[] = [];
  let dyn: number[] = [];
  let how: Made[] = [];
  let splits = false;
  // The word being read, when an expansion makes it: see Made. `lead` is how much of it was literal before the first one.
  const fresh = () => ({ lead: 0, open: false, rest: false, subs: [] as Simple[][], vars: [] as Made["vars"] });
  let cur = fresh();
  // An expansion makes the word from `at` on. `open`: its result is split into words, or is several.
  const expands = (at: number, open: boolean) => {
    if (!made) cur.lead = at;
    made = true;
    if (open) splits = cur.open = true;
  };
  let word = "";
  // Whether the word begins with a dash, kept apart: reading a word that was built a character at a time
  // joins it first, and doing that for every character of a long word is quadratic.
  let dashed = false;
  const put = (s: string | undefined) => { if (s === undefined) return; if (word === "") dashed = s.charCodeAt(0) === 45; word += s; };
  let inWord = false;
  let quoted = false; // the word has a quoted or escaped character
  let made = false; // an expansion makes the word, or part of it
  let text = "";
  let redirects = false;
  let unknown = false;
  let depth = 0;
  let inputs: string[] = [];
  let here: string | undefined; // the word of a here-string
  let loop: { name: string; items: string[] } | undefined; // a `for` header read, for the command after it
  let targets: Made["vars"] = []; // the variables the targets of its redirects name
  let quotes: number[] = []; // the words that have a quoted or escaped character
  let param = 0; // ${ ... } still open: what stands in it is its text, whatever it looks like
  let index = 0; // the brackets still open of a $[ ... ] or an assignment's NAME[ ... ]=, which are arithmetic
  // The depth of parentheses outside a (( that is not read as arithmetic here (a quote is in it): what stands in it may be.
  let sums = inner && cmd[start] === "(" && cmd[start - 1] === "(" && cmd[start - 2] === "$" ? 0 : -1;
  let want: Redirect | null = null; // a redirect operator waiting for its target word
  let bad = false;
  let docs: { delim: string; tabs: boolean; quoted: boolean }[] = [];
  let before: string | undefined; // the operator the command before this one ended in
  let odd = flow; // some of the flow is more than plain `for NAME in WORDS` loops
  let closed = false; // a `)` stands since that operator: a newline after it ends a command

  // bash expands the target of `>&` again once its quotes are off: a quoted `$` or backquote there runs what it opens.
  const literal = (s: string) => { if (want === ">&" && /[$`]/.test(s)) bad = true; };
  const target = (kind: Redirect, w: string) => {
    if (kind === ">" || kind === ">&" || kind === "<") targets.push(...cur.vars);
    if (kind === ">") redirects ||= made || !SINK.test(w); // >, >>, >|, &>, &>> and <> (opened for writing too)
    else if (kind === ">&") redirects ||= made || (!/^(\d+-?|-)$/.test(w) && !SINK.test(w)); // >&2 copies a descriptor; >&file writes it
    else if (kind === "<") { inputs.push(w); redirects ||= made || /^\/dev\/(tcp|udp)\//.test(w); } // /dev/tcp opens a connection
    else if (kind === "<<<") here = w;
    else if (kind === "<<" || kind === "<<-") { if (made) bad = true; docs.push({ delim: w, tabs: kind === "<<-", quoted }); } // bash takes the delimiter as written: $(..) in it is text
  };
  const flushWord = () => {
    if (!inWord) return;
    if (want) { target(want, word); want = null; }
    else {
      // A `case` pattern ends in a `)` that closes nothing: inside a substitution, where that one ends is then not known.
      if (inner && !quoted && word === "case" && (!words.length || CONTROL.test(words[0]!) || /^(coproc|function|for|select)$/.test(words[0]!))) unknown = true;
      if (made) { dyn.push(words.length); how.push({ one: !cur.open, lead: word.slice(0, cur.lead), subs: cur.subs, vars: cur.vars, rest: cur.rest }); }
      if (quoted) quotes.push(words.length);
      words.push(word);
    }
    word = "";
    inWord = false;
    quoted = false;
    made = false;
    cur = fresh();
  };
  const flushCmd = (sep?: string, def = false) => {
    flushWord();
    if (want) { bad = true; want = null; }
    // (A blank line after an operator continues it; a parenthesis ends a command with no operator of its own.)
    const led = before;
    if (sep !== undefined) { if (!(sep === "\n" && !closed && !words.length && !redirects && !unknown && !inputs.length)) before = sep; closed = false; }
    // The elements of an array assignment are values: nothing of them is a program word.
    if (bare && !unknown && !redirects && !inputs.length) { words = []; dyn = []; how = []; splits = false; text = ""; here = undefined; return; }
    // The words in front of a command that are the shell's syntax and run nothing: a keyword (if, then, do, {, !, time),
    // the head of a loop and `case WORD in`. With `do` or `{` right after a loop's name (`for i do rm x; done`,
    // `for i { rm x; }`) the body's first command stands in the same part and is read as the command it is; with `in`
    // the rest of the part are the loop's values. `past(at)`: the first word from `at` on that is none of these.
    const past = (at: number): number => {
      for (;;) {
        while (at < words.length && CONTROL.test(words[at]!)) {
          if ((words[at] !== "do" && words[at] !== "done") || (words[at] === "done" && sep !== undefined && /^[&|]/.test(sep))) odd = true;
          // (`time -p`, `time --`: the options of the keyword, before a compound command as before a program.)
          if (words[at++] === "time") { if (words[at] === "-p") at++; if (words[at] === "--") at++; }
        }
        const w = words[at];
        if (w !== "for" && w !== "select" && w !== "case") return at;
        flow = true;
        // (A header right behind another one takes its place in `loop`.)
        if (w !== "for" || words[at + 2] !== "in" || loop) odd = true;
        if (w === "case") return words.length;
        // A loop gives its variable each value in turn, as an assignment would: PATH, HOME or a name a program
        // reads there changes what the body runs (for PATH in .; do ls; done runs ./ls). Only a plain name in small letters.
        const name = words[at + 1], next = words[at + 2];
        if (name !== undefined && (!PLAIN.test(name) || KEPT.test(name) || dyn.includes(at + 1))) unknown = true;
        // (`for NAME in ITEMS`: the values the loop gives its variable, for a rule that reads its body with them.)
        if (w === "for" && next === "in" && name !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) loop = { name, items: words.slice(at + 3) };
        if (next === undefined || next === "in") return words.length;
        // (Anything else there is no loop to bash: a part nothing is known of.)
        if ((next !== "do" && next !== "{") || dyn.includes(at + 2) || quotes.includes(at + 2)) { unknown = true; return words.length; }
        at += 2;
      }
    };
    // `function NAME` and `coproc`, or `coproc NAME`, before a compound command: its keywords are syntax too, and its
    // first command is the function's or the coprocess's (`function f if rm x; then ...`, `coproc { rm x; }`), each
    // inside the other too. The function's words stay in front (`head`), a coprocess's name goes.
    const syntax = (w: string | undefined) => w !== undefined && (CONTROL.test(w) || w === "for" || w === "select" || w === "case");
    const head: number[] = [];
    let at = past(0);
    if (words[at] === "function" || words[at] === "coproc") odd = true;
    for (;;) {
      if (words[at] === "function" && words.length > at + 2) { head.push(at, at + 1); at = past(at + 2); }
      else if (words[at] === "coproc" && syntax(words[at + 1])) { head.push(at); at = past(at + 1); }
      else if (words[at] === "coproc" && syntax(words[at + 2])) { head.push(at); at = past(at + 2); }
      else break;
    }
    if (at > head.length) flow = true;
    const moved = (n: number) => (n >= at ? n - at + head.length : head.indexOf(n));
    words = [...head.map((n) => words[n]!), ...words.slice(at)];
    const quoteds = quotes.map(moved).filter((n) => n >= 0);
    const kept = dyn.map((n, k) => ({ n: moved(n), m: how[k]! })).filter((d) => d.n >= 0);
    dyn = kept.map((d) => d.n);
    how = kept.map((d) => d.m);
    if (words.length || redirects || unknown || inputs.length) {
      const one: Simple = {
        words, text: text.trim(), redirects,
        ...(depth > 0 ? { nested: true as const } : {}), ...(unknown ? { unknown: true as const } : {}),
        ...(dyn.length ? { dyn, how } : {}), ...(dyn.length && splits ? { splits: true as const } : {}), ...(inputs.length ? { inputs } : {}), ...(here !== undefined ? { here } : {}), ...(loop && words.length ? { loop } : {}),
        ...(targets.length ? { targets } : {}), ...(quoteds.length ? { quotes: quoteds } : {}),
        ...(sep && sep !== ";" && sep !== "\n" ? { sep } : {}), ...(led === "||" || led === "|" || led === "|&" || led === "&" ? { led } : {}), ...(flow ? { flow: true as const } : {}), ...(flow && !odd ? { loops: true as const } : {}),
        ...(def && (words.length === 1 || (words.length === 2 && words[0] === "function")) ? { def: true as const } : {}),
      };
      const does = findActions(words, FIND_MAX + 1);
      if (!does) out.push(one);
      else if (does.length > FIND_MAX) bad = true;
      else out.push(...does.map((ks, k) => only(one, ks, k === 0, k === does.length - 1)));
    } else if (here !== undefined && out.length) out[out.length - 1] = { ...out.at(-1)!, after: here };
    if (words.length) loop = undefined;
    words = [];
    dyn = [];
    how = [];
    inputs = [];
    here = undefined;
    targets = [];
    quotes = [];
    splits = false;
    text = "";
    redirects = false;
    unknown = false;
  };
  // $( at j: the commands inside, and where its ) is. $(( is arithmetic: it
  // evaluates the names in it, and a name's value can hold a substitution.
  // Arithmetic on numbers alone names nothing: its result is a number.
  // The text of an arithmetic expansion or command from `from` (just after its `((`) to its `))`: what the shell
  // runs there is its command substitutions, read as commands, and the names it evaluates (unknown, as for a
  // $(( with names). The body is no command: no word of it is a program. Returns where the last `)` is; undefined when
  // the text is not read as arithmetic here (a quote, ${, $[, a backslash, parentheses that do not close as `))`: bash
  // may read it as a command substitution of a subshell then), which is read as it always was; null: not shell text.
  const arithmetic = (from: number): number | null | undefined => {
    if (level >= 64) return null;
    level++;
    try { return arithmeticIn(from); } finally { level--; }
  };
  const arithmeticIn = (from: number): number | null | undefined => {
    let paren = 0;
    for (let k = from; k < cmd.length; k++) {
      if (++read > allowed) return null;
      const c = cmd[k]!;
      if (c === "$" && cmd[k + 1] === "(" && cmd[k + 2] !== "(") {
        const r = scan(cmd, k + 2, true, flow);
        if (!r) return null;
        out.push(...nestedIn(r.parts));
        k = r.end;
      } else if (c === "$" && cmd[k + 1] === "(") {
        const end = arithmetic(k + 3);
        if (end === undefined || end === null) return end;
        k = end;
      } else if (c === "`") {
        const end = backquoted(k, false);
        if (end === null) return null;
        // (backquoted gave its commands to the word: they are the arithmetic's, not what it is made of)
        cur.subs.pop();
        k = end;
      } else if (c === "$" && /[{\[]/.test(cmd[k + 1] ?? "")) return undefined;
      else if (c === "'" || c === '"' || c === "\\" || c === "\n") return undefined;
      else if (c === "(") paren++;
      else if (c === ")") {
        if (paren > 0) { paren--; continue; }
        return cmd[k + 1] === ")" ? k + 1 : undefined;
      }
    }
    return undefined;
  };
  const substitution = (j: number): number | null => {
    if (cmd[j] === "$") {
      const sum = /^\$\(\([0-9+\-*\/% \t]*\)\)/.exec(cmd.slice(j, j + 200));
      if (sum) { cur.rest = true; return j + sum[0].length - 1; }
      if (cmd[j + 2] === "(") {
        const end = arithmetic(j + 3);
        if (end === null) return null;
        if (end !== undefined) { cur.rest = true; unknown = true; return end; }
      }
    }
    const r = scan(cmd, j + 2, true, flow);
    if (!r) return null;
    out.push(...nestedIn(r.parts));
    if (cmd[j] === "$") cur.subs.push(r.parts);
    if (cmd[j] === "$" && cmd[j + 2] === "(") unknown = true;
    return r.end;
  };
  // $ at j outside single quotes: the word it is in is made by an expansion
  // from `at` on. ${name}, ${1}, ${@}, ${#name}, the forms that default, trim or replace,
  // an element or a slice named by a number (${a[0]}, ${a[@]}, ${x:0:5}) are
  // followed; the rest index, slice or evaluate (${a[i]}, ${x:i}, ${!x},
  // ${x@P}, $[...]) and can run what a value holds.
  const dollar = (j: number, inDouble: boolean, at: number) => {
    const n = cmd[j + 1] ?? "";
    if (n === '"' && !inDouble) { expands(at, false); cur.rest = true; } // $"..." is the string with the $ dropped: the word is not what it reads
    else if (n === "[") unknown = true;
    else if (n === "{") {
      const here = cmd.slice(j, j + 200);
      const plain = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(here);
      // "${a[@]}" and "${@}" are one word for each element, quoted or not.
      expands(at, !inDouble || /^\$\{(?:[A-Za-z_][A-Za-z0-9_]*\[)?[@*]/.test(here));
      if (plain) cur.vars.push({ name: plain[1]!, at, len: plain[0].length });
      else cur.rest = true;
      if (!inDouble) param++;
      if (!/^\$\{#?(?:[A-Za-z_][A-Za-z0-9_]*|\d+|[@*])(\}|:?[-=?+]|[#%\/^,]|\[(\d+|[@*])\]\}|:\d+(:\d+)?\})/.test(here)) unknown = true;
      // ${x:=y} and ${x=y} assign: from here on a variable may not hold what it was given.
      const given = /^\$\{([A-Za-z_][A-Za-z0-9_]*):?=/.exec(here)?.[1];
      if (given !== undefined) { flow = odd = true; if (!PLAIN.test(given) || KEPT.test(given)) unknown = true; }
    } else if (/[A-Za-z0-9_@*!=~^+-]/.test(n)) { // $=x, $~x, $^x and $+x are zsh's
      const name = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(cmd.slice(j, j + 200));
      expands(at, !inDouble || n === "@" || n === "*");
      if (name) cur.vars.push({ name: name[1]!, at, len: name[0].length });
      else cur.rest = true;
    }
  };
  // ` at j: the command between the backquotes, its own escapes removed.
  const backquoted = (j: number, inDouble: boolean, inDoc = false): number | null => {
    let k = j + 1;
    let code = "";
    for (; k < cmd.length && cmd[k] !== "`"; k++) {
      if (cmd[k] === "\\" && k + 1 < cmd.length && (/[`\\$]/.test(cmd[k + 1]!) || (inDouble && cmd[k + 1] === '"'))) k++;
      code += cmd[k];
    }
    if (k >= cmd.length) return null;
    const r = scan(code, 0, false, flow);
    if (!r) {
      // Backticks around literal angle-bracket placeholders are common in text. In an unquoted
      // here-document Bash reads them as redirects, but a `>` followed by `<` has no target and no
      // command precedes it. Do not discard a possibly executable prefix or a redirect expansion.
      const words = inDoc ? code.trim().split(/[ \t]+/) : [];
      return words.length > 1 && words.every((w) => /^<[A-Za-z0-9_.-]+>$/.test(w)) ? k : null;
    }
    out.push(...nestedIn(r.parts));
    cur.subs.push(r.parts);
    return k;
  };
  // The here-documents opened on the line that ended before `from`: where the text after them starts.
  const bodies = (from: number): number | null => {
    const source = cmd;
    let p = from;
    for (const d of docs) {
      const lines: string[] = [];
      let joined = "";
      while (p < source.length) {
        const to = source.indexOf("\n", p), end = to < 0 ? source.length : to;
        let at = end;
        if (!d.quoted && to >= 0) while (at > p && source[at - 1] === "\\") at--;
        const continued = (end - at) % 2 !== 0;
        joined += source.slice(p, continued ? end - 1 : end);
        p = to < 0 ? source.length : to + 1;
        if (continued) continue;
        const line = d.tabs ? joined.replace(/^\t+/, "") : joined;
        joined = "";
        if (line === d.delim) break;
        lines.push(line + (to < 0 ? "" : "\n"));
      }
      const body = lines.join("") + joined;
      // An unquoted delimiter: the shell runs the substitutions in the text.
      if (!d.quoted) {
        const word = [made, splits];
        const mine = cur;
        cur = fresh();
        cmd = body;
        try {
          for (let k = 0; k < body.length; k++) {
            if (body[k] === "\\") { k++; continue; }
            if (body[k] === "$" && body[k + 1] !== "(") dollar(k, true, 0);
            const end = body[k] === "$" && body[k + 1] === "(" ? substitution(k) : body[k] === "`" ? backquoted(k, false, true) : k;
            if (end === null) return null;
            k = end;
          }
        } finally { cmd = source; [made, splits] = word as [boolean, boolean]; cur = mine; }
      }
      const { parts: script, unread } = splitDocument(body);
      // (The first line's part keeps the text Bash passes down, for a rule that reads it as code.)
      if (!script.length && !unread) continue;
      const parts = script.length ? script : [{ words: [], text: "", redirects: false }];
      for (let k = 0; k < parts.length; k++) out.push({ ...parts[k]!, nested: true, heredoc: true,
        ...(k === 0 ? { doc: body, docSpan: parts.length, docUnread: unread ? true : undefined } : {}) });
    }
    docs = [];
    return p;
  };

  for (let i = start; i < cmd.length; i++) {
    const c = cmd[i]!;
    // Inside ${ ... } the shell reads these as text; here they would be read as syntax.
    if (param && /[<>(){;|&\n]/.test(c)) unknown = true;
    if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] === "\n") {
        // Bash joins before reading a split operator. Outside here-documents those operators are not followed.
        if (i > 0 && "$<>&(".includes(cmd[i - 1]!)) return null;
        i++; continue;
      }
      literal(cmd[i + 1]!); put(cmd[i + 1]); inWord = true; quoted = true; text += c + cmd[i + 1]; i++;
      continue;
    }
    if (c === "'" || (c === "$" && cmd[i + 1] === "'")) {
      // '...' holds no escapes; $'...' does.
      const ansi = c === "$";
      let j = i + (ansi ? 2 : 1);
      let lit = "";
      let escaped = false;
      for (; j < cmd.length && cmd[j] !== "'"; j++) {
        // An escape there can spell any character (\x2d is a dash): the word is marked as one the line makes, and
        // holds the characters the shell hands on (a script it carries is read as that text).
        if (ansi && cmd[j] === "\\" && j + 1 < cmd.length) { lit += cmd[j++]; if (!escaped) { escaped = true; expands(word.length + lit.length - 1, false); cur.rest = true; } }
        lit += cmd[j];
      }
      if (j >= cmd.length) return null;
      const said = escaped ? ansiC(lit) : lit;
      literal(said); put(said); inWord = true; quoted = true; text += cmd.slice(i, j + 1); i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let lit = "";
      let braces = 0;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === "\\" && j + 1 < cmd.length) {
          // Inside double quotes a backslash escapes only these.
          if (cmd[j + 1] === "\n") {
            if (j > i + 1 && cmd[j - 1] === "$") return null;
            j++;
          }
          else if (/[$`"\\]/.test(cmd[j + 1]!)) { literal(cmd[j + 1]!); lit += cmd[++j]; }
          else lit += cmd[j];
          continue;
        }
        if ((cmd[j] === "$" && cmd[j + 1] === "(") || cmd[j] === "`") {
          expands(word.length + lit.length, false);
          const end = cmd[j] === "$" ? substitution(j) : backquoted(j, true);
          if (end === null) return null;
          lit += cmd[j] === "$" ? "$(...)" : "`...`";
          j = end;
          continue;
        }
        if (cmd[j] === "$") { dollar(j, true, word.length + lit.length); if (cmd[j + 1] === "{") braces++; }
        else if (cmd[j] === "}" && braces) braces--;
        lit += cmd[j];
      }
      if (j >= cmd.length) return null;
      // A quote inside "${...}" opens a string of its own there: where this one ends is not known.
      if (braces) unknown = true;
      put(lit); inWord = true; quoted = true; text += cmd.slice(i, j + 1); i = j;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">") && cmd[i + 1] === "(") {
      // <(...) and >(...) become a file name; $(...) becomes whatever the command prints.
      if (c === "$") expands(word.length, true);
      const end = substitution(i);
      if (end === null) return null;
      put("$(...)"); inWord = true; text += cmd.slice(i, end + 1); i = end;
      continue;
    }
    if (c === "`") {
      expands(word.length, true);
      const end = backquoted(i, false);
      if (end === null) return null;
      put("`...`"); inWord = true; text += cmd.slice(i, end + 1); i = end;
      continue;
    }
    if (c === "$") {
      dollar(i, false, word.length);
      if (cmd[i + 1] === "{") { put("${"); inWord = true; text += "${"; i++; continue; }
      if (cmd[i + 1] === "[") { index++; put("$["); inWord = true; text += "$["; i++; continue; }
    }
    if (c === "#" && !inWord && !param) {
      const nl = cmd.indexOf("\n", i);
      i = nl < 0 ? cmd.length : nl - 1;
      continue;
    }
    if (c === ">" || c === "<" || (c === "&" && cmd[i + 1] === ">")) {
      if (bare) return null; // a syntax error in an array's elements
      // In arithmetic << is a shift: read as a here-document it would hide the lines after it, so the line is not followed.
      if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<" && (param || index || (sums >= 0 && depth > sums))) return null;
      // A redirection: [n]>file, >>, >|, &>, &>>, >&n, >&file, <file, <&n, <>file, <<<word, <<[-]WORD.
      // Digits right before it name the descriptor and are no word.
      if (c !== "&" && inWord && !quoted && /^\d+$/.test(word)) { word = ""; inWord = false; }
      // {name}<file opens the file and gives the variable the descriptor's number (: {PATH}<a makes PATH 10).
      else if (c !== "&" && inWord && !quoted && word.length < 256 && /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(word)) { unknown = true; word = ""; inWord = false; made = false; cur = fresh(); }
      else flushWord();
      if (want) return null;
      let j = i + 1;
      if (c === "&") { j++; if (cmd[j] === ">") j++; want = ">"; }
      else if (c === ">") {
        if (cmd[j] === "&") { j++; want = ">&"; }
        else { if (cmd[j] === ">" || cmd[j] === "|") j++; want = ">"; }
      } else if (cmd[j] === "<" && cmd[j + 1] === "<") { j += 2; want = "<<<"; }
      else if (cmd[j] === "<") { j++; if (cmd[j] === "-") { j++; want = "<<-"; } else want = "<<"; }
      else if (cmd[j] === ">") { j++; want = ">"; }
      else if (cmd[j] === "&") { j++; want = "<&"; }
      else want = "<";
      text += cmd.slice(i, j); i = j - 1;
      continue;
    }
    const op = OPS_START.includes(c) ? OPS.find((o) => cmd.startsWith(o, i)) : undefined;
    if (op) {
      if (bare && op !== "\n") return null; // a syntax error in an array's elements; a newline only separates them
      flushCmd(op);
      i += op.length - 1;
      if (op === "\n" && docs.length) {
        const next = bodies(i + 1);
        if (next === null) return null;
        i = next - 1;
      }
      if (prefix && op === "\n" && depth === 0 && !bad) prefix.count = out.length;
      continue;
    }
    // Parentheses always end a word: a subshell, a function's (), a case pattern's ).
    if (c === "(" || c === ")") {
      if (bare && c === "(") return null; // no group in an array's elements
      // A name and = right before it: an array assignment, A=( ... ). Its elements are words; the commands inside them run.
      if (c === "(" && inWord && !quoted && !made && !want && ARRAY_NAME.test(word)) {
        const r = scan(cmd, i + 1, true, flow, true);
        if (!r) return null;
        out.push(...nestedIn(r.parts));
        if (/[$`]/.test(cmd.slice(i + 1, r.end))) { expands(word.length, true); cur.rest = true; }
        // An array given to a name a program reads (PATH, LD_PRELOAD, GIT_DIR) sets that name: its elements stand where the value does.
        const name = /^([A-Za-z_][A-Za-z0-9_]*)=$/.exec(word)?.[1];
        const elements = name !== undefined && (!PLAIN.test(name) || KEPT.test(name)) ? literalElements(cmd.slice(i + 1, r.end)) : null;
        put(elements ? elements.join(":") : "(...)"); text += cmd.slice(i, r.end + 1); i = r.end;
        continue;
      }
      // (( ... )) where a command starts (or after for, while, if): arithmetic, its substitutions run, its words are no command.
      if (c === "(" && cmd[i + 1] === "(" && !inWord && !bare && words.every((w) => CONTROL.test(w) || w === "for")) {
        const end = arithmetic(i + 2);
        if (end === null) return null;
        if (end !== undefined) { flushCmd(); text = cmd.slice(i, end + 1); unknown = true; i = end; continue; }
        if (sums < 0) sums = depth;
      }
      // (`NAME ()`: the name before an empty pair is a function's, whatever compound command follows as its body.)
      flushCmd(undefined, c === "(" && /^\([ \t]*\)/.test(cmd.slice(i, i + 32)));
      if (c === ")") closed = true;
      if (c === ")" && inner && depth === 0) return bad ? null : { parts: out, end: i };
      depth = Math.max(0, depth + (c === "(" ? 1 : -1));
      if (depth <= sums) sums = -1;
      if (c === "(" && cmd[i + 1] === "(") unknown = true; // (( ... )): arithmetic, as $(( is
      continue;
    }
    if (c === " " || c === "\t") {
      flushWord();
      text += c;
      continue;
    }
    // {a,b} and {1..3} become several words.
    // Once a word is known to expand this way, its later braces say nothing more (and each look ahead costs up to its window).
    if (c === "{" && cmd[i - 1] !== "$" && !(made && cur.open && cur.rest) && braceExpands(cmd, i)) { expands(word.length, true); cur.rest = true; }
    if (c === "}" && param) param--;
    if (c === "[" && (index || (inWord && !quoted && (word.length > 255 || /^[A-Za-z_][A-Za-z0-9_]*$/.test(word))))) index++;
    else if (c === "]" && index) index--;
    // A glob that opens a word can expand to an option (a file named -o): not known from the text.
    // (Asked once for a word: the first test that can say no comes first, as this runs for every such character.)
    if ((c === "*" || c === "?" || c === "[") && !want && !(made && cur.open && cur.rest) && (word === "" || dashed) && !words.every((w) => CONTROL.test(w))) { expands(word.length, true); cur.rest = true; }
    put(c); inWord = true; text += c;
  }
  flushCmd();
  return bad || inner ? null : { parts: out, end: cmd.length };
}

// A part with the words at `ks` alone: one of the things a find does. In a pipeline each is a stage of it: what feeds the
// find feeds them all, and what any of them prints goes into the pipe.
function only(s: Simple, ks: number[], first: boolean, last: boolean): Simple {
  const at = new Map(ks.map((k, n) => [k, n]));
  const { dyn, how, quotes, sep, led, ...rest } = s;
  const pipe = [sep, led].find((o) => o === "|" || o === "|&");
  const before = first ? led : pipe, after = last ? sep : pipe ?? "&&";
  const made = dyn?.map((d, n) => ({ d: at.get(d), m: how![n]! })).filter((x): x is { d: number; m: Made } => x.d !== undefined);
  const quoted = quotes?.map((q) => at.get(q)).filter((q) => q !== undefined);
  return { ...rest, words: ks.map((k) => s.words[k]!), ...(made?.length ? { dyn: made.map((x) => x.d), how: made.map((x) => x.m) } : {}), ...(quoted?.length ? { quotes: quoted } : {}),
    ...(before ? { led: before } : {}), ...(after ? { sep: after } : {}) };
}
const nestedIn = (sub: Simple[]): Simple[] => sub.map((s) => ({ ...s, nested: true as const }));

// Whether the { at i opens a brace expansion: its } in the same word, with a
// comma or a `..` between, or with an expansion between (not known: taken as one).
function braceExpands(cmd: string, i: number): boolean {
  let depth = 0;
  let list = false;
  // A word of more than 512 characters is not followed to its end (that is quadratic over many braces): taken as an expansion.
  for (let j = i; j < cmd.length; j++) {
    if (j - i > 512) return true;
    const c = cmd[j]!;
    if (c === "\\") { j++; continue; }
    if (c === "'") { j = cmd.indexOf("'", j + 1); if (j < 0) return true; continue; }
    if (c === '"') {
      for (j++; j < cmd.length && cmd[j] !== '"'; j++) if (cmd[j] === "\\") j++;
      continue;
    }
    if (c === "$" || c === "`" || ((c === "<" || c === ">") && cmd[j + 1] === "(")) return true;
    if (/[ \t\n;&|<>()]/.test(c)) return false;
    if (c === "{") depth++;
    else if (c === "}") { if (--depth === 0) return list; }
    else if (c === "," || (c === "." && cmd[j + 1] === ".")) list = true;
  }
  return false;
}

// Words after leading VAR=value assignments.
const body = (w: string[]) => {
  let i = 0;
  while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]!)) i++;
  return { env: i > 0, words: w.slice(i) };
};

// Programs that only read, whatever their arguments are.
const READ_PROGRAMS = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "pwd", "echo", "which", "type",
  "stat", "du", "df", "cut", "tr", "diff", "cmp", "jq", "basename", "dirname", "realpath",
  "readlink", "whoami", "id", "uname", "true", "false", "cd", "nl", "column",
  "sha256sum", "md5sum", "free", "uptime", "nproc", "ps", "printenv",
]);
const GIT_READ = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "blame", "grep", "describe", "shortlog",
  "cat-file", "merge-base", "rev-list", "reflog", "whatchanged", "name-rev", "for-each-ref", "check-ignore",
  "show-ref", "show-branch", "diff-index", "diff-tree", "diff-files", "count-objects", "var", "version", "cherry", "check-attr",
]);

// uniq [OPTION]... [INPUT [OUTPUT]]: its operands, past the options that take a value.
function uniqOperands(args: string[]): number {
  let n = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return n + args.length - i - 1;
    if (/^-[fsw]$/.test(a)) { i++; continue; }
    if (a.startsWith("-") && a !== "-") continue;
    n++;
  }
  return n;
}

// date [OPTION]... [+FORMAT]: -s and --set set the clock, and so does an operand that is not a format.
function dateSets(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) { if (a.length > 2 && "set".startsWith(a.slice(2).split("=")[0]!)) return true; continue; }
    if (!a.startsWith("-") || a === "-") { if (!a.startsWith("+")) return true; continue; }
    for (let k = 1; k < a.length; k++) {
      if (a[k] === "s") return true;
      if (a[k] === "I") break; // the rest is its format
      if ("dfr".includes(a[k]!)) { if (k === a.length - 1) i++; break; } // takes a value: the rest, or the next argument
    }
  }
  return false;
}

// Whether a sed script only prints. Its `w` and `W` commands and the `w` flag
// of `s` write a file, the `e` command and flag run a program; a command this
// does not know is not a read. Labels end as early as any sed ends them, so
// what follows one is read as commands.
function sedReads(script: string): boolean {
  const n = script.length;
  let i = 0;
  const at = (set: string) => i < n && set.includes(script[i]!);
  const blanks = () => { while (at(" \t")) i++; };
  // To the closing delimiter. A bracket expression that holds the delimiter
  // or a backslash is read differently from one sed to the next: not known.
  const delimited = (d: string): boolean => {
    for (; i < n; i++) {
      const c = script[i]!;
      if (c === d) { i++; return true; }
      if (c === "\n") return false;
      if (c === "\\") { i++; continue; }
      if (c !== "[") continue;
      i++;
      if (at("^")) i++;
      if (at("]")) i++;
      for (; i < n && script[i] !== "]"; i++) {
        if (script[i] === d || script[i] === "\\" || script[i] === "\n") return false;
        if (script[i] === "[" && ":.=".includes(script[i + 1] ?? " ")) {
          const close = script.indexOf(script[i + 1] + "]", i + 2);
          if (close < 0) return false;
          i = close + 1;
        }
      }
      if (i >= n) return false;
    }
    return false;
  };
  const address = (): boolean => {
    if (at("0123456789")) {
      while (at("0123456789")) i++;
      if (at("~")) { i++; while (at("0123456789")) i++; }
    } else if (at("$")) i++;
    else if (at("/")) { i++; if (!delimited("/")) return false; while (at("IM")) i++; }
    else if (at("\\")) return false; // \cREGEXc: a delimiter of its own
    return true;
  };
  while (i < n) {
    while (at(" \t\n;")) i++;
    if (i >= n) break;
    if (!address()) return false;
    blanks();
    if (at(",")) { i++; blanks(); if (at("+~")) i++; if (!address()) return false; blanks(); }
    while (at("!")) { i++; blanks(); }
    const c = script[i++];
    if (c === undefined) return false;
    if ("pdDgGhHnNPxzF={}".includes(c)) continue;
    if ("qQl".includes(c)) { blanks(); while (at("0123456789")) i++; continue; }
    if (c === "s" || c === "y") {
      const d = script[i++];
      if (d === undefined || "\\\n[".includes(d) || !delimited(d) || !delimited(d)) return false;
      if (c === "s") while (at("gpiImM0123456789")) i++; // not w (a file) nor e (runs the result)
      blanks();
      if (i < n && !at(";\n}")) return false;
      continue;
    }
    if (":btT".includes(c)) { blanks(); while (i < n && /[\w.-]/.test(script[i]!)) i++; continue; }
    // Text to add (a backslash carries it onto the next line), a file to read, a comment: to the end of the line.
    if ("aic".includes(c)) { for (; i < n && script[i] !== "\n"; i++) if (script[i] === "\\") i++; continue; }
    if ("rR#".includes(c)) { while (i < n && script[i] !== "\n") i++; continue; }
    return false;
  }
  return true;
}

// sed [OPTION]... {script} [file]...: no -i and no -f, and every script only prints.
// A word an expansion makes (`made`, by argument) is read only as a file: after the script, never as the script or an option's value.
function sedReadOnly(args: string[], made?: Map<number, Kind>): boolean {
  const scripts: string[] = [];
  let script = -1; // the first operand, which is the script when no -e gave one
  const operand = (i: number) => { if (script < 0) script = i; };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (made?.has(i)) {
      if (made.get(i) !== "operand" && made.get(i) !== "hashes") return false;
      operand(i);
      continue;
    }
    if (a === "--") { if (i + 1 < args.length) operand(i + 1); break; }
    if (a.startsWith("--")) {
      if (a.startsWith("--expression=")) scripts.push(a.slice(13));
      else if (a === "--expression" && i + 1 < args.length && !made?.has(i + 1)) scripts.push(args[++i]!);
      else if (!/^--(quiet|silent|regexp-extended|separate|unbuffered|null-data|posix|debug|sandbox|line-length=\d+)$/.test(a)) return false; // --in-place, --file, a cut-short form
    } else if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        if ("nErsuz".includes(a[k]!)) continue;
        if (a[k] !== "e" && a[k] !== "l") return false; // -i, -f, and what is not known
        const value = a.slice(k + 1) || (made?.has(i + 1) ? undefined : args[++i]);
        if (value === undefined) return false;
        if (a[k] === "e") scripts.push(value);
        break;
      }
    } else operand(i);
  }
  if (!scripts.length && script >= 0 && !made?.has(script)) scripts.push(args[script]!);
  return scripts.length > 0 && scripts.every(sedReads);
}

// awk [-F fs] [-v var=value]... 'program' [file]...: a program that neither
// runs anything (system, a pipe, an extension) nor prints into a file. A `>`
// redirects only inside a print statement, so one before the first print
// compares. Judged on the program's text as written, strings included.
function awkReadOnly(args: string[]): boolean {
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { i++; break; }
    if (!a.startsWith("-") || a === "-") break;
    if (a === "-F" || a === "-v") i++; // its value is the next word
    else if (!/^-[Fv]./.test(a)) return false; // -f, -i, -e, --source, and what is not known
  }
  const program = args[i];
  if (program === undefined || args.slice(i + 1).some((a) => a.startsWith("-") && a !== "-")) return false;
  const print = program.indexOf("print");
  return !/[|@`]|system/.test(program) && (print < 0 || !program.slice(print).includes(">"));
}

// test and [: `-v` and `-R` make bash evaluate a subscript, which runs the
// substitutions written in it. With a word an expansion makes, only the forms
// whose operator is written out: one operand, a unary test, a binary test.
function testReadOnly(prog: string, args: string[], dyn: number[], splits: boolean): boolean {
  // Membership and stripping the leading negations must not rescan the
  // arguments: a bracket pattern can mark every other word dynamic.
  const dynamic = new Set(dyn);
  const end = args.length - (prog === "[" && args.at(-1) === "]" ? 1 : 0);
  let made = false;
  for (let i = 0; i < end; i++) {
    if (dynamic.has(i + 1)) made = true;
    else if (args[i] === "-v" || args[i] === "-R") return false;
  }
  if (!made) return true;
  if (splits) return false;
  let from = 0;
  while (from < end && args[from] === "!" && !dynamic.has(from + 1)) from++;
  const n = end - from;
  if (n === 2) return !dynamic.has(from + 1);
  if (n === 3) return !dynamic.has(from + 2) && /^(=|==|!=|-eq|-ne|-lt|-le|-gt|-ge|-nt|-ot|-ef)$/.test(args[from + 1]!);
  return n < 2;
}

const GIT_VALUE = /^(-C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source)$/; // their value is the next word
const GIT_FLAG = /^(-P|--no-pager|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--no-advice|--bare|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--(git-dir|work-tree|namespace|attr-source)=.*)$/;
// Listing options of git tag and git branch. The ones in GIT_LISTS turn the command into a listing, so a name after them is a pattern, not a tag or branch to make.
const GIT_LISTS = /^(--list|--(contains|no-contains|merged|no-merged|points-at)(=.+)?)$/;
const GIT_TAG_LIST = /^(-l|--list|-n\d*|-i|--ignore-case|--sort=.+|--format=.+|--color(=.+)?|--no-color|--column(=.+)?|--no-column|--(contains|no-contains|merged|no-merged|points-at)(=.+)?)$/;
const GIT_BRANCH_LIST = /^(-a|-r|-v|-vv|-i|--all|--remotes|--verbose|--list|--show-current|--ignore-case|--omit-empty|--no-color|--no-column|--no-abbrev|--(color|column|abbrev|format|sort|contains|no-contains|merged|no-merged|points-at)(=.+)?)$/;
// git config: the options that only choose where to read and how to print. --file, --blob, -e, --add, --unset, --replace-all and the section commands are not among them.
const GIT_CONFIG_FLAG = /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--global|--local|--system|--worktree|--show-origin|--show-scope|--name-only|-z|--null|--bool|--int|--bool-or-int|--path|--expiry-date|--includes|--no-includes|--type=\w+|--default=.*)$/;

// git config reads when it lists, gets by an option, or is given one name (a name has a dot; a second operand is the value to set).
function gitConfigReads(rest: string[]): boolean {
  if (!rest.every((a) => !a.startsWith("-") || GIT_CONFIG_FLAG.test(a))) return false;
  const names = rest.filter((a) => !a.startsWith("-"));
  if (rest.some((a) => a === "--list" || a === "-l")) return names.length === 0;
  if (rest.includes("--get-urlmatch")) return names.length === 2;
  if (rest.some((a) => /^--get(-all|-regexp)?$/.test(a))) return names.length === 1 || names.length === 2;
  if (names[0] === "list") return names.length === 1;
  if (names[0] === "get") return names.length === 2;
  return names.length === 1 && names[0]!.includes(".");
}

// Options of the reading subcommands that take no value: a `--` right after one of them ends the options, and is not a value.
const GIT_PLAIN = /^(-\d+|-[pqswbrtzc]+|--[a-z-]+=.*|--(oneline|stat|shortstat|numstat|name-only|name-status|cached|staged|patch|no-patch|graph|all|no-merges|merges|first-parent|follow|reverse|quiet|abbrev-commit|no-color|color|decorate|summary|raw|full-history|word-diff|cc|porcelain|short|long|tags|branches|remotes|ignore-all-space|ignore-space-change|check|exit-code|verify|heads|left-right|cherry-pick|no-index|text|minimal|patience|histogram|full-index|no-renames|find-renames|others|modified|deleted|stage|unmerged|ignored|exclude-standard|line-number|files-with-matches|ignore-case|word-regexp|fixed-strings|extended-regexp|perl-regexp|untracked))$/;

// `made`: the arguments an expansion makes, with what is known of each.
function gitReadOnly(args: string[], made?: Map<number, Kind>): boolean {
  // git --version, and the usage text of git --help and git help with no topic (a topic opens its manual page in a pager).
  if (/^(--version|-v)$/.test(args[0] ?? "")) return !made && args.slice(1).every((a) => a === "--build-options");
  if (args.length === 1 && /^(--help|-h|help)$/.test(args[0]!)) return !made;
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-") && !made?.has(i)) {
    // The folder of -C may come from an expansion when it stays one word.
    if (GIT_VALUE.test(args[i]!)) { if (made?.has(i + 1) && (args[i] !== "-C" || made.get(i + 1) === null || made.get(i + 1) === "hashes")) return false; i += 2; }
    else if (GIT_FLAG.test(args[i]!)) i++;
    else return false; // -c, --exec-path and --config-env run or set things; the rest is not known
  }
  if (made?.has(i)) return false; // the subcommand itself
  const sub = args[i];
  const rest = args.slice(i + 1);
  // --help after a subcommand opens its manual page (in a pager, or with -w in a browser). -h prints the usage.
  if (rest.some((a) => a.startsWith("--help"))) return false;
  const loose = made ? [...made.keys()].filter((k) => k > i).map((k) => k - i - 1) : [];
  if (loose.length) {
    // Among a reading subcommand's arguments an expansion is a revision, a pattern or a path: after --, or when it cannot be an option.
    // Not after --end-of-options: blame and shortlog read the options behind it all the same (git 2.53), and git before 2.24 does not know it.
    if (!sub || !GIT_READ.has(sub) || sub === "reflog") return false;
    const end = optionsEnd(rest, (k) => made!.has(k + i + 1), GIT_PLAIN);
    if (loose.some((k) => !(end >= 0 && k > end) && !/^(operand|hashes|option)$/.test(made!.get(k + i + 1) ?? ""))) return false;
  }
  if (rest.some((a) => a.startsWith("--output") || a === "--ext-diff")) return false;
  // git grep -O / --open-files-in-pager runs the pager it names on the hits.
  if (sub === "grep" && rest.some((a) => /^-[a-zA-Z0-9]*O/.test(a) || long(a, "open-files-in-pager") || a.startsWith("--open-files-in-pager"))) return false;
  if (sub === "branch") return rest.every((a) => (a.startsWith("-") ? GIT_BRANCH_LIST.test(a) : rest.some((x) => GIT_LISTS.test(x))));
  // remote show, update and prune ask the remote; add, remove, rename and set-url change the configuration.
  if (sub === "remote") return rest.every((a) => /^(-v|-vv|--verbose)$/.test(a)) || rest[0] === "get-url";
  if (sub === "tag") return rest.every((a) => (a.startsWith("-") ? GIT_TAG_LIST.test(a) : rest.some((x) => x === "-l" || GIT_LISTS.test(x))));
  if (sub === "stash") return rest[0] === "list" || rest[0] === "show";
  if (sub === "config") return gitConfigReads(rest);
  // reflog expire, delete, drop and write change it; a bare ref name shows it, and is not told from a later subcommand.
  if (sub === "reflog") return rest[0] === undefined || rest[0].startsWith("-") || /^(show|list|exists)$/.test(rest[0]);
  // symbolic-ref NAME prints it; a second operand, -d and -m change it.
  if (sub === "symbolic-ref") return rest.filter((a) => !a.startsWith("-")).length === 1 && rest.every((a) => !a.startsWith("-") || /^(--short|-q|--quiet|--no-recurse)$/.test(a));
  // worktree add, remove, move, prune, lock and repair change things; submodule update, init, add and sync too; notes add, edit, remove and merge too.
  if (sub === "worktree") return rest[0] === "list" && rest.slice(1).every((a) => /^(--porcelain|-v|--verbose|-z)$/.test(a));
  if (sub === "submodule") return rest.length === 0 || rest[0] === "status";
  if (sub === "notes") return rest.length === 0 || rest[0] === "list" || rest[0] === "show";
  return !!sub && GIT_READ.has(sub);
}

// What is known of a word an expansion makes: "operand": one word that cannot
// be an option (it starts with literal text that is not a dash, or with the
// home or working directory, or holds only what prints a path or commit
// hashes); "hashes": commit hashes, one word or several, none an option;
// "option": one word that starts with a written-out --name=; "word": one word
// of unknown text; null: nothing is known.
export type Kind = "operand" | "hashes" | "option" | "word" | null;

// A revision as it is written: no leading dash, nothing the shell or git reads as more than a name.
const REV = /^[A-Za-z0-9_.\/@^~{}][A-Za-z0-9_.\/@^~{}-]*$/;

// What the one command of a substitution prints, when the rules know its shape: commit hashes (or a
// revision as written, when git cannot resolve it), or an absolute path. null: anything.
function prints(parts: Simple[]): "hashes" | "path" | null {
  const p = parts[0];
  if (parts.length !== 1 || !p || p.unknown || p.redirects || p.dyn || p.inputs || p.heredoc) return null;
  // Its errors are not its output: 2>/dev/null is the one redirect let through (2>&1 would put them in the word).
  if (/[<>]/.test(p.text.replace(/2>\s*\/dev\/null/g, ""))) return null;
  const w = p.words;
  if (w[0] === "pwd") return w.length === 1 || (w.length === 2 && /^-[LP]$/.test(w[1]!)) ? "path" : null;
  if (w[0] !== "git") return null;
  const [sub, ...rest] = w.slice(1);
  if (sub === "rev-parse" && rest.length === 1 && /^--(show-toplevel|absolute-git-dir)$/.test(rest[0]!)) return "path";
  const flags = rest.filter((a) => a.startsWith("-"));
  const all = (re: RegExp) => flags.every((f) => re.test(f));
  if (!rest.every((a) => a.startsWith("-") || REV.test(a))) return null;
  if (sub === "merge-base") return all(/^(--fork-point|--octopus|-a|--all|--independent|--is-ancestor)$/) ? "hashes" : null;
  if (sub === "rev-parse") return rest.length > flags.length && all(/^(--verify|-q|--quiet|--short|--short=\d+)$/) ? "hashes" : null;
  if (sub === "rev-list") return all(/^(-\d+|-n|-n\d+|--max-count=\d+|--first-parent|--no-merges|--merges|--reverse|--all|--branches|--tags|--remotes)$/) ? "hashes" : null;
  return null; // git log --format=%H is not here: with log.showSignature set it prints the signature check too
}

function wordKind(m: Made, word: string, flow: boolean): Kind {
  // A dash right after an expansion would open the word when the expansion is empty.
  const dash = m.lead.startsWith("-") || /(\)|`|\}|\$[A-Za-z0-9_]+)-/.test(word);
  if (!m.rest && !m.vars.length && m.subs.length && !dash) {
    const out = m.subs.map(prints);
    if (out.every((o) => o === "hashes")) return m.one ? "operand" : "hashes";
    if (m.one && out.every((o) => o)) return "operand";
  }
  if (!m.one) return null;
  if (m.lead && !m.lead.startsWith("-")) return "operand";
  // "$HOME/x" and "$PWD/x": the home and the working directory are absolute paths, unless the line gave them another value.
  const v = m.vars[0];
  if (v && v.at === 0 && !flow && (v.name === "HOME" || v.name === "PWD") && (word.length === v.len || word[v.len] === "/")) return "operand";
  if (/^--[a-z][a-z0-9-]*=/.test(m.lead)) return "option";
  return "word";
}

// Where the options end among `args`: the first written-out `--` that stands first, after an operand or after an
// option that takes no value (`plain`). After any other option it may be that option's value: -1, as when there is none.
function optionsEnd(args: string[], made: (i: number) => boolean, plain: RegExp): number {
  const i = args.findIndex((a, k) => a === "--" && !made(k));
  if (i <= 0) return i;
  const before = args[i - 1]!;
  return !made(i - 1) && (!before.startsWith("-") || plain.test(before)) ? i : -1;
}

// Programs that are files on disk and read whatever their arguments are: what xargs and find -exec may run.
const runsAsReader = (prog: string | undefined) => !!prog && ((READ_PROGRAMS.has(prog) && prog !== "cd" && prog !== "type") || anyArguments(prog));

// find: -delete removes, -fprint, -fprint0, -fprintf and -fls write a file, -ok and -okdir ask on the terminal and then run.
// -exec and -execdir run a program on what was found: a read only when that program reads whatever its arguments are.
function findReadOnly(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^-(ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a)) return false;
    if (a !== "-exec" && a !== "-execdir") continue;
    if (!runsAsReader(args[i + 1])) return false;
    // The command ends at `;`, or at a `+` right after `{}`.
    let end = i + 2;
    while (end < args.length && args[end] !== ";" && !(args[end] === "+" && args[end - 1] === "{}")) end++;
    if (end >= args.length) return false;
    i = end;
  }
  return true;
}

// [[ ... ]]: no word is split and no expansion is read as an operator there, so its operands may be anything.
// -v and -R evaluate a subscript, and the arithmetic comparisons evaluate both sides: either runs a substitution a value holds.
function condReadOnly(args: string[], dyn: number[]): boolean {
  const dynamic = new Set(dyn);
  if (args.at(-1) !== "]]" || dynamic.has(args.length)) return false;
  return !args.some((w, k) => !dynamic.has(k + 1) && /^-(v|R|eq|ne|lt|le|gt|ge)$/.test(w));
}

// A command that cannot change anything (files, processes, the network state).
export function isReadOnly(s: Simple): boolean {
  if (s.heredoc) return true;
  if (s.unknown || s.redirects) return false;
  const { env, words } = body(s.words);
  // `name=value` alone gives a shell variable a value. A name in capitals may be one the shell or a program reads (PATH, IFS, GIT_DIR).
  if (!words.length) return s.words.every((w) => /^[a-z_][a-z0-9_]*=/.test(w) && !KEPT.test(w.slice(0, w.indexOf("="))));
  const [prog, ...args] = words;
  const lead = s.words.length - words.length;
  // An assignment before a command changes what that command runs with. `IFS= read` only says how read splits its line.
  if (env && !(prog === "read" && s.words.slice(0, lead).every((w) => w.startsWith("IFS=")))) return false;
  const dyn = (s.dyn ?? []).filter((n) => n >= lead).map((n) => n - lead);
  if (dyn.includes(0)) return false; // the program's name is made by an expansion
  const reader = READERS.get(prog!);
  if (READ_PROGRAMS.has(prog!) || reader === true) return true;
  // Builtins that evaluate one of their words.
  if (prog === "test" || prog === "[") return testReadOnly(prog, args, dyn, !!s.splits);
  if (prog === "[[") return condReadOnly(args, dyn);
  // printf -v NAME (or -vNAME) assigns, and a subscript in the name is evaluated. Its first word is an option or the format.
  if (prog === "printf") return !dyn.includes(1) && (!args[0]?.startsWith("-") || args[0] === "--");
  // command -v and -V say what a name is; without them command runs it. Nothing after takes that back.
  if (prog === "command") return !dyn.includes(1) && /^-[pvV]*[vV][pvV]*$/.test(args[0] ?? "");
  if (!dyn.length) return byArguments(prog!, args);
  // The rest read or write by their arguments, and one an expansion makes ($(echo -delete), {-delete,x}) is not known from the text.
  // It is let through where it cannot be an option that writes: see wordKind.
  const made = new Map<number, Kind>();
  (s.dyn ?? []).forEach((n, k) => { if (n > lead) made.set(n - lead - 1, s.how?.[k] ? wordKind(s.how[k]!, s.words[n]!, !!s.flow) : null); });
  if (prog === "git") return gitReadOnly(args, made);
  if (prog === "sed") return sedReadOnly(args, made);
  // Programs whose operands are only read. The ones in ENDS take `--` as the end of their options.
  const plain = ENDS.get(prog!);
  if (!plain && prog !== "find" && prog !== "tree" && typeof reader !== "object") return false;
  const end = plain ? optionsEnd(args, (i) => made.has(i), plain) : -1;
  for (const [i, kind] of made) if (!(end >= 0 && i > end) && kind !== "operand" && kind !== "hashes" && (kind !== "option" || prog === "find")) return false;
  // What find -exec runs ends at a `;` or a `+`, which an expansion could be.
  if (prog === "find" && args.some((a) => a === "-exec" || a === "-execdir")) return false;
  return byArguments(prog!, args);
}

// A program that reads or writes by its arguments, all of them as written.
function byArguments(prog: string, args: string[]): boolean {
  const reader = READERS.get(prog);
  if (reader) return typeof reader === "function" ? reader(args) : !denied(reader as { short?: string; long?: string[] }, args);
  if (prog === "env" || prog === "hostname") return args.length === 0; // `env CMD` runs CMD; `hostname X` sets it
  if (prog === "date") return !dateSets(args);
  if (prog === "find") return findReadOnly(args);
  // xargs runs a program on words it reads: a read when that program reads whatever its arguments are (echo when none is named).
  if (prog === "xargs") { const run = xargsCommand(args); return !!run && (run.length === 0 || runsAsReader(run[0])); }
  // Flags that write a file or run another program.
  if (prog === "sort") return !args.some((a) => /^-[a-zA-Z0-9]*o/.test(a) || long(a, "output", "compress-program"));
  if (prog === "rg") return !args.some((a) => /^--(pre|hostname-bin)(=|$)/.test(a));
  if (prog === "fd") return !args.some((a) => /^-[a-zA-Z0-9]*[xX]/.test(a) || /^--exec(-batch)?(=|$)/.test(a));
  if (prog === "tree") return !args.some((a) => /^-[a-zA-Z0-9]*[oR]/.test(a) || a.startsWith("--output")); // -R writes 00Tree.html in each folder
  if (prog === "uniq") return uniqOperands(args) <= 1 && !args.some((a) => /[*?[]/.test(a)); // a second operand is the file it writes
  if (prog === "file") return !args.some((a) => /^-[a-zA-Z0-9]*[Cp]/.test(a) || long(a, "compile", "preserve-date")); // -p sets the file's times back after reading it
  if (prog === "sed") return sedReadOnly(args);
  if (prog === "awk" || prog === "gawk" || prog === "mawk" || prog === "nawk") return awkReadOnly(args);
  if (prog === "git") return gitReadOnly(args);
  return false;
}

// A reading form of a program a version manager may stand in for (node --version, pip show x): the program's
// name, for the gate to say whether it is the program itself on this machine. null: not such a form.
export function shimmedRead(s: Simple): string | null {
  if (s.heredoc || s.unknown || s.redirects || s.dyn) return null;
  const { env, words } = body(s.words);
  const reads = words[0] === undefined ? undefined : SHIMMED.get(words[0]);
  return !env && reads?.(words.slice(1)) ? words[0]! : null;
}

// The programs of a line whose reading forms depend on what stands under their name, for the gate to look up
// before it decides. The line is read only when it holds one of the names.
const SHIM_NAMES = new RegExp(`(^|[^A-Za-z0-9_+-])(${[...SHIMMED.keys()].map((k) => k.replace(/[+]/g, "\\$&")).join("|")})([^A-Za-z0-9_+.-]|$)`);
export function shimmedPrograms(command: string): string[] {
  if (!SHIM_NAMES.test(command)) return [];
  return [...new Set((splitCommand(command) ?? []).map(shimmedRead).filter((p): p is string => p !== null))];
}

// What the line's first commands give its variables, used where a later word reads them. A line that opens with
// `name=value` assignments (ended by `;`, a newline or `&&`) runs them before anything else, so `$name` after them
// is that value: a written-out one is put in its place, and the output of a substitution stands where the variable
// does. Not when a loop, a conditional or a group stands before the use, nor when anything else on the line could
// give the name another value.
export const ASSIGNS = /^(read|declare|typeset|local|export|readonly|unset|printf|mapfile|readarray|getopts|let|wait|coproc|builtin|command|eval|source|\.)$/;
const WRITTEN = /^[A-Za-z0-9_.\/@:+,=%^-]+$/; // no blank, quote, glob or tilde: the same word quoted or not
// A line that opens with more assignments than this is left as it is (its variables then ask): the work stays in step with the line's length.
const MOST = 64;
export function resolveVariables(parts: Simple[]): Simple[] {
  // `at`: where the assignment stands among the parts. Only what runs after it reads its value.
  const known = new Map<string, { text?: string; sub?: Simple[]; at: number }>();
  const dead = new Set<string>();
  let seen = 0;
  for (let at = 0; at < parts.length; at++) {
    const p = parts[at]!;
    if (p.nested) continue; // the commands of a substitution in a value
    if (p.flow || p.unknown || p.redirects || p.heredoc || !p.words.length || !p.words.every((w) => /^[a-z_][a-z0-9_]*=/.test(w))) break;
    if (parts[at - 1]?.nested && !p.how?.some((m) => m.subs.length)) break; // behind a subshell, whose failure may skip it
    if (p.sep && p.sep !== "&&" && p.sep !== "||") break; // in a pipeline or the background it runs in a shell of its own
    if ((seen += p.words.length) > MOST) return parts;
    let certain = true; // a substitution's failure is the assignment's: what follows `&&` may not run
    p.words.forEach((w, k) => {
      const name = w.slice(0, w.indexOf("="));
      const value = w.slice(name.length + 1);
      const m = p.how?.[p.dyn?.indexOf(k) ?? -1];
      if (known.has(name) || dead.has(name)) { known.delete(name); dead.add(name); }
      else if (!m) { if (WRITTEN.test(value)) known.set(name, { text: value, at }); else dead.add(name); }
      else {
        certain = false;
        if ((value === "$(...)" || value === "`...`") && m.subs.length === 1 && !m.rest && !m.vars.length && prints(m.subs[0]!) === "hashes") known.set(name, { sub: m.subs[0]!, at });
        else dead.add(name);
      }
    });
    if (p.sep === "||" || (p.sep === "&&" && !certain)) break;
  }
  // Anything else on the line that could give a name a value takes the knowledge away: one pass over its words.
  for (let at = 0; at < parts.length && known.size; at++) {
    const p = parts[at]!;
    const prog = body(p.words).words[0] ?? "";
    const names = ASSIGNS.test(prog);
    if (names && (p.dyn || /^(eval|source|\.)$/.test(prog))) { known.clear(); break; }
    // Arithmetic gives a name a value with no word of its own: (( x = y )), $(( x++ )).
    const sum = p.unknown ? 0 : p.text.indexOf("$((");
    if (sum >= 0 && p.text.includes("((") && /[^=!<>]=(?!=)|\+\+|--/.test(p.text.slice(sum))) { known.clear(); break; }
    for (const w of p.words) {
      const given = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=|\[)/.exec(w)?.[1];
      if (given !== undefined && known.get(given)?.at !== at) known.delete(given);
      if (names) known.delete(w);
    }
  }
  if (!known.size) return parts;
  return parts.map((p, at) => {
    if (!p.dyn || !p.how || p.flow) return p;
    const words = [...p.words];
    const dyn: number[] = [];
    const how: Made[] = [];
    // A substitution in the assignment's own value runs before the assignment.
    const value = (name: string) => { const k = known.get(name); return k && k.at < at ? k : undefined; };
    p.dyn.forEach((n, k) => {
      const m = p.how![k]!;
      const mine = m.vars.map((v) => value(v.name));
      if (m.vars.length && !m.rest && !m.subs.length && mine.every((v) => v?.text !== undefined)) {
        // Every expansion in the word is a variable with a written-out value: the word is that text.
        let w = words[n]!;
        for (let v = m.vars.length - 1; v >= 0; v--) w = w.slice(0, m.vars[v]!.at) + mine[v]!.text + w.slice(m.vars[v]!.at + m.vars[v]!.len);
        words[n] = w;
        return;
      }
      // A variable that holds a substitution's output is that substitution, where it stands.
      const subs = mine.flatMap((v) => (v?.sub ? [v.sub] : []));
      dyn.push(n);
      how.push(subs.length ? { ...m, subs: [...m.subs, ...subs], vars: m.vars.filter((_, v) => !mine[v]?.sub) } : m);
    });
    const { dyn: _d, how: _h, splits, ...rest } = p;
    return { ...rest, words, ...(dyn.length ? { dyn, how, ...(splits ? { splits } : {}) } : {}) };
  });
}

// The form of a command that would be read as a read, when an expansion among its arguments is all that keeps it from being one.
export function readForm(s: Simple): string | null {
  if (!s.dyn || isReadOnly(s) || !isReadOnly({ ...s, dyn: undefined, how: undefined, splits: undefined })) return null;
  const prog = body(s.words).words[0] ?? "";
  if (prog === "git") return "put -- before it when it names files, write the value out, or quote it after written-out text (\"refs/tags/$tag\")";
  if (ENDS.has(prog) || prog === "sed") return "put -- before it, or write the value out";
  return "write the value out, or quote it after written-out text (\"./$x\")";
}

// Whether a whole command line only reads. Not one the parser cannot split, and not an empty one.
export function readOnlyCommand(command: string): boolean {
  const parts = splitCommand(command);
  return !!parts && parts.length > 0 && resolveVariables(parts).every(isReadOnly);
}

// git push's -f or -d, alone or among its other short options (-uf, -qd), and not in the value -o takes.
export const PUSH_REWRITES = /^-[^-o]*[fd]/;

// Why a command is dangerous enough that no standing answer may cover it,
// in every mode. null when it is not.
export function highRisk(s: Simple): string | null {
  const { words } = body(s.words);
  const [prog, ...args] = words;
  if (!prog) return null;
  if (prog === "sudo" || prog === "doas" || prog === "pkexec") return "runs as root";
  if (prog === "rm") {
    const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive");
    const targets = args.filter((a) => !a.startsWith("-"));
    const wide = targets.find((t) => /^(\/|~|~\/|\$HOME\/?|\.\.?\/?|\*|\/\*|~\/\*|\$HOME\/\*)$/.test(t) || /^\/(home|etc|usr|var|bin|lib|boot|opt|root)\/?$/.test(t));
    if (recursive && wide) return `deletes ${wide} recursively`;
    if (args.includes("--no-preserve-root")) return "deletes the root directory";
  }
  if (prog === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "push" && args.some((a) => a.startsWith("--force") || a === "--mirror" || /^\+/.test(a) || a === "--delete" || PUSH_REWRITES.test(a) || /^:./.test(a)))
      return "rewrites or deletes history on a remote";
    if (sub === "reset" && args.includes("--hard")) return "discards uncommitted work";
    if (sub === "clean" && args.some((a) => /^-[a-zA-Z]*f/.test(a))) return "deletes untracked files";
    if (sub === "checkout" && args.includes("--") && args.includes(".")) return "discards uncommitted work";
    if (sub === "restore" && args.includes(".") && !args.includes("--staged")) return "discards uncommitted work";
  }
  if (/^mkfs/.test(prog) || prog === "wipefs" || prog === "fdisk" || prog === "parted") return "formats or repartitions a disk";
  if (prog === "dd" && args.some((a) => /^of=\/dev\/(?!(null|stdout|stderr)$)/.test(a))) return "writes a raw device";
  if ((prog === "chmod" || prog === "chown") && args.some((a) => /^-[a-zA-Z]*R/.test(a)) && args.some((a) => /^(\/|~|\$HOME)\/?$/.test(a))) return "changes ownership or modes of a whole tree";
  if (prog === "shutdown" || prog === "reboot" || prog === "poweroff" || prog === "halt") return "stops the machine";
  return null;
}

const FETCHERS = new Set(["curl", "wget", "aria2c", "http", "xh"]);
const RUNNERS = /^(sh|bash|zsh|dash|ksh|fish|python3?|perl|ruby|node|bun|deno)$/;

// What makes the whole line high risk beyond its parts: a script fetched from
// the network and run by a shell or interpreter that reads it from a pipe or
// a substitution (curl URL | sh, bash <(curl URL), sh -c "$(curl URL)").
// A runner that reads its program from its input reads the fetch when that
// input can carry it: a pipe, a redirect, a here-string, or a group, loop or
// subshell whose input the rules do not follow. A here-document it owns is
// text in the command (`curl -o f URL; python3 - <<'EOF'`), unless the
// document is unquoted and a substitution in it fetches: that text is what
// runs. An input nothing feeds is the tool's own, which no fetch reaches.
// The lines of a here-document are read as commands when a shell on the line
// reads its program from its input (`bash <<EOF`, `cat <<EOF | sh`); given to
// cat, tee or an interpreter they are a file's text or code of another
// language. A document that holds a fetch and a run, on a line that runs a
// script or a file, is taken as the script that line runs.
const SHELL_PROGRAMS = /^(sh|bash|zsh|dash|ksh|fish)$/;
// A part's own text with what is not syntax taken out: its quoted strings (a delimiter's quotes kept apart) and a comment.
const syntaxOf = (text: string) => text.replace(/(<<-?\s*)(['"])([^'"\s]+)\2/g, "$1\u0000$3").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/(^|\s)#.*$/s, "$1");
// The here-document a part owns: none, a quoted one (its text is literal) or an unquoted one (its substitutions run).
export function docOf(p: Simple): "none" | "quoted" | "unquoted" {
  const t = syntaxOf(p.text);
  const m = /(?:^|[^<])<<-?\s*(\u0000|\\)?[A-Za-z_]/.exec(t);
  return !m ? "none" : m[1] ? "quoted" : "unquoted";
}
// Whether a program reads its program from its input: no script operand, `-`, or -s.
function readsInput(args: string[]): boolean {
  const operands = args.filter((a) => !a.startsWith("-") || a === "-");
  return !operands.length || operands.includes("-") || args.includes("-s");
}
// The program a part runs and its arguments: past what is set in front of it and the wrappers that start it
// (env, sudo, nohup), by its name without the folder (/bin/bash is bash).
function commandOf(p: Simple): string[] {
  const w = unwrap(p.words).words;
  return w.length ? [name(w[0]), ...w.slice(1)] : w;
}
// Whether the line's here-documents are read as commands by a shell on the line.
export function docsRun(all: Simple[]): boolean {
  if (!all.some((p) => p.heredoc)) return false;
  return all.some((p) => { if (p.heredoc) return false; const [prog, ...args] = commandOf(p); return !!prog && SHELL_PROGRAMS.test(prog) && readsInput(args); });
}
const isFetch = (p: Simple) => FETCHERS.has(commandOf(p)[0] ?? "");
// Whether the here-document a part owns holds a fetch (its lines come after the part, with the substitutions of the line).
function fetchInDoc(all: Simple[], owner: Simple): boolean {
  for (let k = all.indexOf(owner) + 1; k < all.length && k < all.indexOf(owner) + 4_096; k++) {
    const q = all[k]!;
    if (!q.heredoc && !q.nested) break;
    if (isFetch(q)) return true;
  }
  return false;
}
export function lineRisk(all: Simple[]): string | null {
  const docs = all.filter((p) => p.heredoc);
  const shellDoc = docsRun(all);
  if (docs.length && !shellDoc) {
    // A document holding a fetch and its run, written to a file by a line that also runs one: that may be the file it wrote.
    const held = lineRisk(docs.map(({ heredoc: _, nested: __, ...p }) => p));
    if (held && all.some((p) => !p.heredoc && (RUNNERS.test(commandOf(p)[0] ?? "") || /^(source|\.)$/.test(commandOf(p)[0] ?? "")))) return held;
  }
  const parts = shellDoc ? all : all.filter((p) => !p.heredoc);
  if (!parts.some(isFetch)) return null;
  // A fetch in a substitution of the line (an unquoted document's among them): its output is text the line runs with.
  const subFetch = parts.some((p) => p.nested && !p.heredoc && isFetch(p));
  const runs = parts.some((p, i) => {
    const [prog, ...args] = commandOf(p);
    if (!prog || !RUNNERS.test(prog)) return false;
    // The program it runs comes from a substitution: the text after -c or -e, or its first operand (bash <(curl URL)).
    // A substitution among the arguments of a script it names is only an argument (python3 x.py $(cat pid)).
    const c = args.findIndex((a) => /^(-[a-zA-Z]*[ce]|--eval)$/.test(a));
    const program = c >= 0 ? args[c + 1] : args.find((a) => !a.startsWith("-"));
    if (program !== undefined && (program.includes("$(...)") || program.includes("`...`"))) return true;
    // Handed what a fetch printed as an argument: what the script does with it is not in the command.
    if (subFetch && args.some((a) => a.includes("$(...)") || a.includes("`...`"))) return true;
    if (!readsInput(args)) return false;
    // A here-document it owns is its input, whatever a pipe or a group would give it.
    const doc = docOf(p);
    if (doc !== "none") return doc === "unquoted" && fetchInDoc(all, p);
    const before = parts[i - 1];
    const piped = !!before && (before.sep === "|" || before.sep === "|&");
    return piped || !!p.inputs?.length || syntaxOf(p.text).includes("<<<") || !!p.nested || !!p.flow;
  });
  return runs ? "runs a downloaded script" : null;
}

// A rule pattern in Claude Code's form: `git log *` matches `git log` and
// anything after it; a pattern without `*` matches exactly. `*` elsewhere
// stands for any text.
export function matchRule(pattern: string, s: Simple): boolean {
  const { words } = body(s.words);
  const cmd = words.join(" ");
  const p = pattern.trim().replace(/:\*$/, " *");
  if (!p.includes("*")) return cmd === p;
  if (p.endsWith(" *") && p.indexOf("*") === p.length - 1) {
    const pre = p.slice(0, -2);
    return cmd === pre || cmd.startsWith(pre + " ");
  }
  // Each `*` stands for any text on one line. The pieces between them are found left to right, each at its first
  // place: no pattern is built from the rule, so a long command costs one pass.
  const pieces = p.split("*");
  const last = pieces.pop()!;
  if (!cmd.startsWith(pieces[0]!)) return false;
  let at = pieces[0]!.length;
  for (const piece of pieces.slice(1)) {
    const found = cmd.indexOf(piece, at);
    if (found < 0 || cmd.slice(at, found).includes("\n")) return false;
    at = found + piece.length;
  }
  const end = cmd.length - last.length;
  return end >= at && cmd.endsWith(last) && !cmd.slice(at, end).includes("\n");
}

// A glob in the form a hook's `if` and a skill's disallowed tools use: `*` stands for any text (a line break too),
// everything else is literal, the whole of `s` must match. The pieces between the stars are found left to right, each at
// its first place, which is enough for a glob: one pass, however long `s` is and however many stars the rule has.
export function globMatch(pattern: string, s: string): boolean {
  const pieces = pattern.split("*");
  if (pieces.length === 1) return s === pattern;
  const first = pieces[0]!;
  const last = pieces[pieces.length - 1]!;
  if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false;
  const end = s.length - last.length;
  let at = first.length;
  for (let i = 1; i < pieces.length - 1; i++) {
    const found = s.indexOf(pieces[i]!, at);
    if (found < 0 || found + pieces[i]!.length > end) return false;
    at = found + pieces[i]!.length;
  }
  return true;
}

const MULTI = new Set(["git", "npm", "pnpm", "yarn", "bun", "bunx", "npx", "cargo", "go", "docker", "podman", "kubectl", "gh", "uv", "pip", "python", "python3", "make", "systemctl", "brew", "apt", "deno", "rustup", "terraform", "aws"]);

// ---- launchers: programs that fetch a package from a registry and run it ----
// A rule that stops at the launcher (`pnpm dlx *`) runs whatever package a line names, code nobody read. Such a rule
// is a grant for the package it names, so a line that runs a package is covered only by a rule that names the package.

// The program word as a launcher is run by: its folder and a `@version` taken off (/usr/bin/pnpm, pnpm@9).
const launcherName = (w: string | undefined) => name(w).replace(/@[^@/]*$/, "");
const DIRECT = new Set(["npx", "pnpx", "bunx", "uvx"]);
const SUBCOMMAND: Record<string, RegExp> = Object.assign(Object.create(null), { pnpm: /^dlx$/, yarn: /^dlx$/, bun: /^x$/, npm: /^(exec|x)$/, pipx: /^run$/ });
// Options in front of the subcommand that take a value in the next word.
const BEFORE_VALUED = /^(-C|--dir|--cwd|--filter|-F|--prefix|--workspace|-w|--registry|--cache|--userconfig|--config)$/;
// Options after it that name a package (the value is part of what runs), and ones that take a value that is none.
const PACKAGE_OPTION = /^(-p|--package|--from|--with)(=.*)?$/;
const AFTER_VALUED = /^(--python|-P|--registry|--cache|--prefix|--workspace|-w|--node-arg|--config|--userconfig)$/;

// The index of the last word that names what a launcher runs (the package, with the options that add one), or -1 when
// the words are no launcher or name no package (`npx --help`).
function launched(words: string[]): number {
  let i = 0;
  if (launcherName(words[i]) === "corepack") i++;
  const prog = launcherName(words[i]);
  if (!prog) return -1;
  i++;
  if (!DIRECT.has(prog)) {
    const sub = prog === "uv" ? null : SUBCOMMAND[prog];
    const next = () => { while (i < words.length && words[i]!.startsWith("-")) i += BEFORE_VALUED.test(words[i]!) ? 2 : 1; };
    if (!sub && prog !== "uv") return -1;
    next();
    if (prog === "uv") { if (words[i] !== "tool") return -1; i++; next(); if (words[i] !== "run") return -1; i++; }
    else if (!sub!.test(words[i] ?? "")) return -1;
    else i++;
  }
  let end = -1;
  for (; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") continue;
    if (PACKAGE_OPTION.test(w)) { if (!w.includes("=")) i++; if (i < words.length) end = i; continue; }
    if (w.startsWith("-")) { if (AFTER_VALUED.test(w)) i++; continue; }
    return i;
  }
  return end;
}

// Whether a rule that matches the part covers any package its launcher runs: the rule's fixed text, before its first `*`,
// stops short of the package.
export function runsAnyPackage(pattern: string, s: Simple): boolean {
  const { words } = body(s.words);
  const at = launched(words);
  if (at < 0) return false;
  const star = pattern.trim().replace(/:\*$/, " *").indexOf("*");
  return star >= 0 && star < words.slice(0, at + 1).join(" ").length;
}

// The rule a part would be granted by `pattern`, made to name the package: `pnpm dlx cowsay *`.
export function packageRule(s: Simple): string | null {
  const { words } = body(s.words);
  const at = launched(words);
  if (at < 0 || !/^[\w@./:^~+=-]+$/.test(words[at]!)) return null;
  return `${words.slice(0, at + 1).join(" ")} *`;
}

// The rule "allow always" suggests for a command: the program and its
// subcommand, then `*`. A launcher's names the package it runs.
export function suggestRule(s: Simple): string {
  const { words } = body(s.words);
  const [prog, second] = words;
  if (!prog) return s.text;
  const named = packageRule(s);
  if (named) return named;
  if (second && MULTI.has(prog) && /^[a-z][\w:.-]*$/i.test(second) && !second.includes("/")) return `${prog} ${second} *`;
  return `${prog} *`;
}

// The files a command part's redirects write, read from its text outside quotes: `>`, `>>`, `>|`, `&>`, `&>>`,
// `<>` and `>&` to a file (not to a descriptor). A `>` inside a quoted argument is text (printf 'a > b'), and a
// quoted target loses its quotes. A target that expands is kept as written (the caller leaves it out).
export function redirectTargets(text: string): string[] {
  const out: string[] = [];
  let i = 0, q: "'" | '"' | null = null;
  const end = /[\s;|&<>()]/;
  while (i < text.length) {
    const c = text[i]!;
    if (q) { if (c === "\\" && q === '"') i++; else if (c === q) q = null; i++; continue; }
    if (c === "\\") { i += 2; continue; }
    if (c === "'" || c === '"') { q = c; i++; continue; }
    const amp = c === "&" && text[i + 1] === ">";
    if (!(c === ">" || amp || (c === "<" && text[i + 1] === ">"))) { i++; continue; }
    let j = i + (amp || c === "<" ? 2 : 1);
    let dup = false;
    if (!amp && c === ">") { if (text[j] === ">" || text[j] === "|") j++; else if (text[j] === "&") { j++; dup = true; } }
    else if (amp && text[j] === ">") j++;
    while (text[j] === " " || text[j] === "\t") j++;
    let w = "", wq: "'" | '"' | null = null;
    for (; j < text.length; j++) {
      const d = text[j]!;
      if (wq) { if (d === wq) wq = null; else if (d === "\\" && wq === '"' && j + 1 < text.length) w += text[++j]; else w += d; continue; }
      if (d === "'" || d === '"') { wq = d; continue; }
      if (d === "\\" && j + 1 < text.length) { w += text[++j]; continue; }
      if (end.test(d)) break;
      w += d;
    }
    if (w && !(dup && /^(\d+-?|-)$/.test(w))) out.push(w);
    i = Math.max(j, i + 1);
  }
  return out;
}
