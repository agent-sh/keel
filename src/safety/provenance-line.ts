// What a shell line says of a place it does not write out where it sends: a host kept in a variable, an argument of a
// function, a script file the line runs. Read for the send scan (provenance.ts), which asks whether outside content
// named the place: every value the line gives a name counts, whichever of them holds when the command runs. Pure: the
// gate hands in the text of the files.
import { literalElements, redirectTargets, type Made, type Simple } from "./shell.ts";
import { name as baseName, unwrap } from "./risk-words.ts";

// `values`: what the line writes out for a name (an assignment, export, a loop's items). `loose`: the text of the parts
// that give a name something else (a substitution, `read`, the arguments of a function or a script, under `@`; what the
// call of a function hands it to read, under `<` and the place of the call among the line's parts). `all`: every word of
// the line, once the budget is spent: one text, which each name that may hold any of it is given in place of its own.
export type Given = { values: Map<string, string[]>; loose: Map<string, string>; all?: string };
// (An element of an array is given by its index or its key: `H[1]=x`.)
const ASSIGNED = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=/;
const DECLARES = /^(?:export|declare|typeset|local|readonly)$/;
const READS = /^(?:read|mapfile|readarray|printf|getopts)$/;
// The name each of them fills when it is given none.
const UNNAMED: Record<string, string> = { read: "REPLY", mapfile: "MAPFILE", readarray: "MAPFILE" };
// The most values of one name that are tried. Past it the name is loose: its text is looked through whole.
const MOST = 32;
// The longest value written out, and the most text kept of what a name is made from.
const LONGEST = 4096;
const LOOSE = 16_384;
// The most text put together for the names of a line. Past it a name made from others holds every word of the line.
const BUDGET = 4_000_000;

// A function's body stands before the call that gives it its arguments and its input: the line is read again with what the
// calls give.
const PASSES = 3;
const opensBody = (p: Simple): string | undefined => (p.def ? p.words.at(-1) : p.words[0] === "function" ? p.words[1] : undefined);
export function givenBy(parts: Simple[], from?: Given): Given {
  const bodies = new Map(parts.flatMap((p, at) => { const n = opensBody(p); return n ? [[at, n] as const] : []; }));
  // (What the line around this one hands its functions has no place among these parts: it counts for each read.)
  const base: Given = { values: from?.values ?? new Map(), loose: new Map([...(from?.loose ?? [])].filter(([k]) => !/^<\d/.test(k))) };
  const outer = new Set([...(from?.loose ?? [])].filter(([k]) => /^<\d/.test(k)).map(([, t]) => t));
  if (outer.size) base.loose.set("<", [base.loose.get("<") ?? "", ...outer].join(" ").slice(0, LOOSE));
  const every = () => {
    const text = [...parts.flatMap((p) => [p.text, ...p.words, p.doc ?? "", p.here ?? "", p.after ?? ""]), ...new Set(base.loose.values()), ...[...base.values.values()].flat()].join(" ");
    return [...new Set(`${text} ${text.replace(DEFAULTED, " ")}`.split(/\s+/))].join(" ");
  };
  let g = pass(parts, bodies, base, every);
  for (let n = 1; n < PASSES && bodies.size; n++) {
    const calls = [...g.loose].filter(([k]) => k === "@" || /^<\d/.test(k));
    if (!calls.length) break;
    g = pass(parts, bodies, { values: base.values, loose: new Map([...base.loose, ...calls]), all: g.all }, every);
  }
  return g;
}

function pass(parts: Simple[], bodies: Map<number, string>, from: Given, every: () => string): Given {
  const g: Given = { values: new Map(from.values), loose: new Map(from.loose), all: from.all };
  const defs = new Set(bodies.values()), opened = [...bodies.keys()];
  const feeds = [...from.loose].flatMap(([k, text]) => (/^<\d/.test(k) ? [{ at: Number(k.slice(1)), text }] : []));
  let spent = 0;
  const whole = () => (g.all ??= every());
  // (What is put together counts, and what holds every word already is not copied.)
  const joined = (texts: string[]) => { if (g.all !== undefined && texts.includes(g.all)) return g.all; const t = texts.join(" "); return (spent += t.length) > BUDGET ? whole() : t; };
  const says = (text: string) => (!/\$\{?!?[\w@*]/.test(text) ? "" : spent > BUDGET ? whole() : joined([named(text, g)]));
  // (A long text keeps each of its words once: names made from one another would double it at each step.)
  const loose = (n: string, ...texts: string[]) => {
    const was = g.loose.get(n) ?? "";
    if (was === g.all || was.length >= LOOSE) return;
    const size = texts.reduce((k, t) => k + t.length, 0);
    const text = size > LOOSE || texts.includes(g.all!) ? joined(texts) : texts.join(" ");
    g.loose.set(n, text === g.all ? text : `${was} ${size > LOOSE ? [...new Set(text.split(/\s+/))].join(" ") : text}`);
  };
  const value = (n: string, v: string) => {
    const has = g.values.get(n) ?? [];
    if (/[$`]/.test(v) || has.length >= MOST || v.length > LONGEST) loose(n, v.slice(0, LONGEST)); else if (!has.includes(v)) g.values.set(n, [...has, v]);
  };
  // What a name is made from, with the text of the names in it.
  const madeFrom = (n: string, text: string) => loose(n, text, says(text));
  let ends: string | undefined;
  const fed = () => { if (ends === undefined) { const t = loopFeeds(parts).slice(0, LOOSE); ends = joined([t, says(t)]); } return ends; };
  // What the calls of the line's functions hand a `read` at a place: a call that stands behind it, or before the body it is in.
  const called = (at: number) => {
    if ((spent += feeds.length) > BUDGET) return whole();
    const body = opened.findLast((b) => b <= at) ?? -1;
    return joined([g.loose.get("<") ?? "", ...feeds.filter((c) => c.at > at || c.at < body).map((c) => c.text)]);
  };
  for (const [at, p] of parts.entries()) {
    // (A part the parser could not account for, as one with `$((n + 1))` in it, still gives its names what it says.)
    if (p.heredoc) continue;
    for (const item of p.loop?.items ?? []) {
      // (A loop over a list the line writes out takes each of its words.)
      const list = WHOLE.exec(item), has = list && !g.loose.has(list[1]!) ? g.values.get(list[1]!) : undefined;
      if (has) for (const v of has.flatMap((x) => x.split(/\s+/)).filter(Boolean)) value(p.loop!.name, v);
      else if (/[$`]/.test(item)) madeFrom(p.loop!.name, /\$\(|`/.test(item) ? `${item} ${printedBefore(parts, at)}` : item);
      else value(p.loop!.name, item);
    }
    // (Behind the assignments in front of it, and the name of the function it opens the body of.)
    const first = unwrap(p.words).at, prog = p.words[first] ?? "";
    const made = madeOf(p);
    for (const [i, w] of p.words.entries()) {
      const n = ASSIGNED.exec(w);
      if (!n) { if (DECLARES.test(prog) || i <= first) continue; break; }
      // (An assignment stands in front of a command, or after export and its kind.)
      const array = p.text.indexOf(`${n[0]}(`);
      if (array >= 0 && !made.has(i)) {
        const open = array + n[0].length + 1, end = p.text.indexOf(")", open);
        const body = p.text.slice(open, end < 0 ? undefined : end);
        const items = literalElements(body);
        if (items) for (const x of items) value(n[1]!, x); else madeFrom(n[1]!, body);
      } else if (n[0].endsWith("+=") && !made.has(i)) for (const v of g.values.get(n[1]!) ?? [""]) value(n[1]!, v + w.slice(n[0].length));
      else if (!made.has(i)) value(n[1]!, w.slice(n[0].length));
      else {
        const all = filled(p.words[i]!, made.get(i), g);
        if (all) for (const m of all) value(n[1]!, m.slice(n[0].length)); else loose(n[1]!, p.text, sources(p, i, g, says(p.words[i]!)), array >= 0 ? says(p.text.slice(array)) : "");
      }
    }
    const piped = /^\|&?$/.test(p.led ?? "");
    const handed = () => `${p.here ?? ""} ${piped || p.inputs?.length ? printedBefore(parts, at, piped) : ""}`;
    if (READS.test(prog)) {
      // (One with a here-string or an echo of its own reads that, not what its loop or its function is handed.)
      const own = p.here !== undefined || (piped && /^\|&?$/.test(parts[at - 1]?.sep ?? "") && ECHO.test(parts[at - 1]!.words[0] ?? ""));
      for (const w of [...p.words.slice(first + 1), UNNAMED[prog] ?? ""]) if (/^[A-Za-z_]\w*$/.test(w)) {
        madeFrom(w, `${p.text} ${handed()}`);
        if (!own && (p.flow || p.nested)) loose(w, fed(), called(at));
      }
    }
    const calls = defs.has(prog) && !p.def;
    if (prog === "set" || calls) madeFrom("@", p.words.slice(first + 1).join(" "));
    if (calls && handed().trim()) madeFrom(`<${at}`, handed());
  }
  return g;
}

// A loop's item that is one variable, or every element of one.
const WHOLE = /^\$(?:\{(?=\w+(?:\[[@*]\])?\}$))?([A-Za-z_]\w*)(?:\[[@*]\])?\}?$/;
// The words of the echo or printf, and the here-documents, that a part is handed: through the pipe before it, or by the
// substitution in front of it. What another program prints there is not known. `piped`: the part stands behind a pipe, so
// one before it with no operator of its own ends a group or a loop, whose start is not known: the parts of the line's
// groups are read back to the last function's name.
const PIPE_BACK = 16;
const ECHO = /^(?:echo|printf)$/;
function printedBefore(parts: Simple[], at: number, piped = false): string {
  const out: string[] = [];
  const last = parts[at - 1], group = piped && !!last && !last.sep && !last.heredoc;
  for (let k = at - 1; k >= 0 && k >= at - PIPE_BACK; k--) {
    const q = parts[k]!;
    if (group ? q.def || !(q.flow || q.nested || q.heredoc) : !q.heredoc && !q.nested && !/^\|&?$/.test(q.sep ?? "")) break;
    if (q.doc !== undefined) out.push(q.doc); else if (ECHO.test(q.words[0] ?? "")) out.push(q.text);
  }
  return out.join(" ");
}
// What stands behind the end of the line's loops and groups, for a `read` inside one: a here-string, a here-document, or
// the echo of a `< <(...)`. Read once for the line, so any of its loops counts for each.
const loopFeeds = (parts: Simple[]): string => parts.flatMap((p, k) => [
  ...(p.after !== undefined ? [p.after] : []), ...(p.doc !== undefined ? [p.doc] : []),
  ...(!p.words.length && p.inputs?.some((f) => f.includes("$(")) ? [printedBefore(parts, k)] : []),
]).join(" ");

// How each word that is not written out is made, by its place.
const madeOf = (p: Simple) => new Map((p.dyn ?? []).map((i, k) => [i, p.how?.[k]] as const));

// The texts of a word whose variables all have written-out values: one for each way to put them in, null past MOST.
function filled(word: string, m: Made | undefined, g: Given): string[] | null {
  if (!m || m.rest || m.subs.length || !m.vars.length) return null;
  const vals = m.vars.map((v) => (g.loose.has(v.name) ? undefined : g.values.get(v.name)));
  if (vals.some((v) => !v)) return null;
  let out = [word];
  for (const [j, v] of [...m.vars.entries()].reverse()) {
    if (out.length * vals[j]!.length > MOST) return null;
    out = vals[j]!.flatMap((x) => out.map((w) => w.slice(0, v.at) + x + w.slice(v.at + v.len)));
  }
  return out;
}

// What the line says of the names a text holds.
const named = (text: string, g: Given): string => {
  const names = [...new Set([...text.matchAll(/\$\{?(!?)([A-Za-z_]\w*|[\d@*])/g)].flatMap((m) => {
    const n = /^[A-Za-z_]/.test(m[2]!) ? m[2]! : "@";
    // (`${!R}`: the variable that R names.)
    return m[1] ? [n, ...(g.values.get(n) ?? [])] : [n];
  }))];
  if (g.all !== undefined && names.some((n) => g.loose.get(n) === g.all)) return g.all;
  return names.flatMap((n) => [g.loose.get(n) ?? "", ...(g.values.get(n) ?? [])]).join(" ");
};

const DEFAULTED = /\$\{\w+:?[-=+?]/g;
// What gives a word that is not written out its text: the word itself (`${H:-host}`) and the parts its names come from.
// `says`: what the line says of the names in it.
export function sources(p: Simple, i: number, g: Given, says = named(p.words[i]!, g)): string {
  if (says === g.all) return says;
  const subs = p.how?.[p.dyn?.indexOf(i) ?? -1]?.subs.flatMap((s) => s.map((x) => x.text)) ?? [];
  return [p.words[i]!.replace(DEFAULTED, " "), ...subs, says].join(" ");
}

// A part with its variables written out, once for each value a name of it has. A word that cannot be written out stays
// as it is. An unquoted value is split at its blanks, as the shell splits it.
export function writtenOut(p: Simple, g: Given): Simple[] {
  if (!p.dyn || !p.how || p.nested) return [p];
  const made0 = madeOf(p);
  const made = new Map(p.dyn.flatMap((i) => { const w = filled(p.words[i]!, made0.get(i), g); return w ? [[i, w] as const] : []; }));
  if (!made.size) return [p];
  const { dyn: _d, how: _h, splits: _s, quotes: _q, ...rest } = p;
  return Array.from({ length: Math.max(...[...made.values()].map((w) => w.length)) }, (_, k) => {
    const words: string[] = [], dyn: number[] = [], how: NonNullable<Simple["how"]> = [];
    for (const [i, w] of p.words.entries()) {
      const m = made0.get(i), all = made.get(i);
      if (all) { const v = all[k] ?? all.at(-1)!; words.push(...(m!.one ? [v] : v.split(/\s+/).filter(Boolean))); continue; }
      if (m) { dyn.push(words.length); how.push(m); }
      words.push(w);
    }
    return { ...rest, words, ...(dyn.length ? { dyn, how } : {}) };
  });
}

// Whether a line only reads pages and prints them: every part is a fetch program, a filter or an assignment, so nothing on
// it can give a name a value that is not read here.
// What gives a value with no word for it fails the test: arithmetic, `${x:=y}`, `printf -v`, a `~`, a text added to a name.
// So does an empty value: a loop over it takes no turn.
// Names whose value is the shell's, whatever a line gives them.
const SHELLS_OWN = /^(?:_|E?UID|PPID|S?RANDOM|SECONDS|LINENO|GROUPS|HISTCMD|DIRSTACK|FUNCNAME|EPOCH\w*|BASH\w*|SHELLOPTS)$/;
const PRINTS = /^(?:curl|wget|echo|printf|head|tail|grep|wc|jq|sleep)$/;
const PLAINLY = (w: string): boolean => { const n = ASSIGNED.exec(w); return !!n && !n[0].endsWith("+=") && !/[:=]~|=\s*$/.test(w) && !new RegExp(`\\$\\{?${n[1]}\\b`).test(w) && !w.startsWith(`${n[1]}[`) && !SHELLS_OWN.test(n[1]!); };
const onlyReads = (parts: Simple[]): boolean => parts.every((p) => p.words.length > 0 && !p.unknown && !p.heredoc && !p.def && p.sep !== "&" && p.led !== "&" && p.here === undefined && p.after === undefined
  && !p.redirects && !p.inputs?.length && !p.how?.some((m) => m.rest) && !p.loop?.items.some((x) => !x || (/[$`*?~{\[]/.test(x) && !WHOLE.test(x)))
  && (PRINTS.test(p.words[0]!) ? !(p.words[0] === "printf" && p.words[1]?.startsWith("-")) : p.words.every(PLAINLY)));

// Whether the variables of a part surely hold what the line gives them where the part runs, so an address they write out is
// read as the plain fetch it is. A name counts when it was given before that point, in the same shell, by a part that runs
// whatever the ones before it did: not in a subshell, a pipe or the background, nor behind `||`, or `&&` after anything
// but assignments. A value made from another variable counts when that one held a written-out value there.
export function surely(parts: Simple[]): (at: number) => boolean {
  if (!onlyReads(parts)) return () => false;
  const sure = new Set<string>(), copied = new Set<string>(), bad = new Set<string>();
  const from = new Map<string, Set<string>>();
  const give = (n: string, sources: string[]) => {
    for (const s of sources) { copied.add(n); if (!sure.has(s)) bad.add(n); from.set(n, (from.get(n) ?? new Set()).add(s)); }
  };
  const held: boolean[] = [];
  let lone = true; // every loop so far runs whatever stands before it, in this shell
  let chained = false; // the part before this one is assignments alone and runs: `&&` after it goes on
  for (const [at, p] of parts.entries()) {
    const straight = !p.flow || (!!p.loops && lone), prev = parts[at - 1];
    const runs = straight && !p.nested && !p.led && (!prev || (!prev.nested && (!prev.sep || (prev.sep === "&&" && chained))));
    const loop = p.nested ? undefined : p.loop;
    if (p.loop && !runs) lone = false;
    if (loop) { give(loop.name, loop.items.flatMap((x) => WHOLE.exec(x)?.[1] ?? [])); if (runs) sure.add(loop.name); }
    held.push((p.how ?? []).every((m) => m.vars.every((v) => v.name === loop?.name || (straight && sure.has(v.name)))));
    chained = false;
    const made = madeOf(p);
    for (const [i, w] of p.words.entries()) {
      const n = ASSIGNED.exec(w)?.[1];
      if (n === undefined) break;
      give(n, made.get(i)?.vars.map((v) => v.name) ?? []);
      if (runs && !/^\|/.test(p.sep ?? "")) { sure.add(n); chained = !made.get(i)?.subs.length; }
    }
  }
  // (A copy of a copy is not followed: a loop may give the first its value after the second took it.)
  const lost = (n: string) => bad.has(n) || [...(from.get(n) ?? [])].some((s) => copied.has(s));
  return (at) => held[at]! && !parts[at]!.how?.some((m) => m.vars.some((v) => lost(v.name)));
}

// ---- a script the line runs ----

// The text the line itself writes to a file (`cat > f <<EOF`, `tee f <<EOF`, `echo ... > f`), by the name it gives it.
export function filesWritten(parts: Simple[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [at, p] of parts.entries()) {
    const words = unwrap(p.words).words;
    const prog = baseName(words[0]);
    const to = [...(p.redirects ? redirectTargets(p.text) : []), ...(prog === "tee" ? words.slice(1).filter((w) => !w.startsWith("-")) : [])];
    if (!to.length) continue;
    const next = parts[at + 1];
    const text = next?.heredoc && next.doc !== undefined ? next.doc : prog === "echo" || prog === "printf" ? words.slice(1).join(" ").replace(/\\n/g, "\n") : undefined;
    if (text !== undefined) for (const f of to) out.set(f, `${out.get(f) ?? ""}${text}\n`);
  }
  return out;
}

// What a script's file is written in, by the program that runs it or its first line. null: not a script (a program's own bytes).
export function scriptOf(text: string, prog?: string): { prog: string; text: string } | null {
  if (text.includes("\0")) return null;
  const by = prog ?? /^#!\s*(?:\S*\/env\s+(?:-S\s+)?)?(\S+)/.exec(text)?.[1] ?? "sh";
  // (A line that is only a comment names no place the script sends to.)
  return { prog: baseName(by), text: text.replace(/sh$/.test(by) ? /^[ \t]*#.*$/gm : /^[ \t]*(?:#|\/\/|\/\*|\*(?=[\s*/])).*$/gm, "") };
}
// Programs a package brought, not the session's or the project's.
export const packaged = (file: string): boolean => /\/(?:node_modules|site-packages|\.venv|venv)\//.test(file);
