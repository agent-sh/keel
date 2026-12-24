// What a shell line says of a place it does not write out where it sends: a host kept in a variable, an argument of a
// function, a script file the line runs. Read for the send scan (provenance.ts), which asks whether outside content
// named the place: every value the line gives a name counts, whichever of them holds when the command runs. Pure: the
// gate hands in the text of the files.
import { redirectTargets, type Made, type Simple } from "./shell.ts";
import { name as baseName, unwrap } from "./risk-words.ts";

// `values`: what the line writes out for a name (an assignment, export, a loop's items). `loose`: the text of the parts
// that give a name something else (a substitution, `read`, the arguments of a function or a script, under `@`).
export type Given = { values: Map<string, string[]>; loose: Map<string, string> };
const ASSIGNED = /^([A-Za-z_]\w*)\+?=/;
const DECLARES = /^(?:export|declare|typeset|local|readonly)$/;
const READS = /^(?:read|mapfile|readarray|printf|getopts)$/;
// The most values of one name that are tried. Past it the name is loose: its text is looked through whole.
const MOST = 32;
// The longest value written out, and the most text kept of what a name is made from.
const LONGEST = 4096;
const LOOSE = 16_384;

export function givenBy(parts: Simple[], from?: Given): Given {
  const g: Given = { values: new Map(from?.values), loose: new Map(from?.loose) };
  const loose = (n: string, text: string) => { const was = g.loose.get(n) ?? ""; if (was.length < LOOSE) g.loose.set(n, `${was} ${text}`); };
  const value = (n: string, v: string) => {
    const has = g.values.get(n) ?? [];
    if (/[$`]/.test(v) || has.length >= MOST || v.length > LONGEST) loose(n, v.slice(0, LONGEST)); else if (!has.includes(v)) g.values.set(n, [...has, v]);
  };
  const defs = new Set(parts.filter((p) => p.def).map((p) => p.words[0]));
  for (const p of parts) {
    if (p.heredoc || p.unknown) continue;
    for (const item of p.loop?.items ?? []) value(p.loop!.name, item);
    const prog = p.words[0] ?? "";
    const made = madeOf(p);
    for (const [i, w] of p.words.entries()) {
      const n = ASSIGNED.exec(w);
      if (!n) { if (DECLARES.test(prog) || i === 0) continue; break; }
      // (An assignment stands in front of a command, or after export and its kind.)
      if (!made.has(i)) value(n[1]!, w.slice(n[0].length));
      else {
        const all = filled(p.words[i]!, made.get(i), g);
        if (all) for (const m of all) value(n[1]!, m.slice(n[0].length)); else loose(n[1]!, `${p.text} ${sources(p, i, g)}`);
      }
    }
    if (READS.test(prog)) for (const w of p.words.slice(1)) if (/^[A-Za-z_]\w*$/.test(w)) loose(w, `${p.text} ${p.here ?? ""}`);
    if (prog === "set" || (defs.has(prog) && !p.def)) loose("@", p.words.slice(1).join(" "));
  }
  return g;
}

// How each word that is not written out is made, by its place.
const madeOf = (p: Simple) => new Map((p.dyn ?? []).map((i, k) => [i, p.how?.[k]] as const));

// The texts of a word whose variables all have written-out values: one for each value of the name that has most.
function filled(word: string, m: Made | undefined, g: Given): string[] | null {
  if (!m || m.rest || m.subs.length || !m.vars.length) return null;
  const vals = m.vars.map((v) => (g.loose.has(v.name) ? undefined : g.values.get(v.name)));
  if (vals.some((v) => !v)) return null;
  return Array.from({ length: Math.max(...vals.map((v) => v!.length)) }, (_, k) =>
    m.vars.reduceRight((w, v, j) => w.slice(0, v.at) + (vals[j]![k] ?? vals[j]!.at(-1)!) + w.slice(v.at + v.len), word));
}

// What gives a word that is not written out its text: the word itself (`${H:-host}`) and the parts its names come from.
export function sources(p: Simple, i: number, g: Given): string {
  const names = [...p.words[i]!.matchAll(/\$\{?([A-Za-z_]\w*|[\d@*])/g)].map((m) => (/^\w/.test(m[1]!) && !/^\d/.test(m[1]!) ? m[1]! : "@"));
  const subs = p.how?.[p.dyn?.indexOf(i) ?? -1]?.subs.flatMap((s) => s.map((x) => x.text)) ?? [];
  return [p.words[i]!.replace(/\$\{\w+:?[-=+?]/g, " "), ...subs, ...names.flatMap((n) => [g.loose.get(n) ?? "", ...(g.values.get(n) ?? [])])].join(" ");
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
// it can give a name a value that is not read here, and an address its variables write out is read as the plain fetch it is.
const PRINTS = /^(?:curl|wget|echo|printf|head|tail|grep|wc|jq|sleep)$/;
export const onlyReads = (parts: Simple[]): boolean => parts.every((p) => !p.redirects && !p.inputs?.length && (PRINTS.test(p.words[0] ?? "") || p.words.every((w) => ASSIGNED.test(w))));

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
