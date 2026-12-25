// Text that leaves under the owner's name for a public place is read for private words first (private-words.ts):
// the commits a `git push` sends (their messages, authors, file names and the lines they add, and what a commit made in
// the same command line will hold), and the text of the `gh` writes that publish (pr, issue, release, gist, repo edit,
// api). Public is asked of the remote itself, never guessed from its name: `gh repo view` says it, else an anonymous
// `git ls-remote` (a repository anyone can read is public), and a repository found private is not read at all. The
// answer that it is public is kept for a few minutes (a private repository, or one that is not there, may be public by the
// next push). What could not be read (a failed log, a cut read, a missing body file) holds the
// call too, with what was not read.
//
// What is private is learned, not listed here: the owner's own sentences of the session, his machines and ssh hosts,
// the folders he works in, his home folder, the secrets the vault holds, and the words he adds under Settings > private.
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { settings } from "../admin/settings.ts";
import { timed } from "../admin/stall.ts";
import { git, gitEach, gitEnv, locate, realDir } from "../core/git.ts";
import { outputOf } from "../core/proc.ts";
import { homeDir } from "../core/paths.ts";
import type { Store } from "../core/store.ts";
import type { StoredEvent } from "../core/types.ts";
import { sshHosts } from "../fleet/sshconfig.ts";
import { accountNames } from "./account-settings.ts";
import { ghBase, pushRemote, repoOf, type Remotes } from "./accounts.ts";
import { gitCall } from "./autonomy.ts";
import { ownerWords } from "./judge.ts";
import { realAt, remotesIn, rewritesOwn } from "./looked.ts";
import { matcher, say, sentencesOf, type Finding, type Unit, type Words } from "./private-words.ts";
import { registerPrivateSettings } from "./private-settings.ts";
import { reboundBy } from "./policy.ts";
import { laid } from "./risk.ts";
import { follow, makerOf, type Over } from "./line-makes.ts";
import { scriptsOf, shellGiven, type Run } from "./risk-words.ts";
import { narrow, untilde } from "./line-vars.ts";
import { resolvedLine } from "./resolved-line.ts";
import { splitCommand, type Simple } from "./shell.ts";
import { vault } from "./secrets.ts";

registerPrivateSettings();

export type Repo = { host: string; path: string[] };
export type Visibility = "public" | "private" | "unknown";
// What a check asks of the world: whether a repository is public, and what is private. Replaced in tests.
export type Deps = {
  visibility(repo: Repo): Promise<Visibility>;
  words(session: string): Promise<Learned>;
};
// `mine`: names that are the owner's own and public by being his (his login, his accounts' owners): never private words.
export type Learned = { words: Words; folders: ReadonlyMap<string, string[]>; mine?: readonly string[] };
// `to`: the repositories it goes to, when every send of it names one. `again`: findings left out because the owner
// allowed the same words to the same place earlier in the session (public-allowed.ts).
export type Held = { found: Finding[]; acts: string[]; unread: string[]; to?: string[]; again?: number };

// Text read per call, in characters: past it the rest of a very large push is not read (and the hold says so).
const READ_MAX = 8_000_000;
const LOG_MS = 20_000;
// One piece of text is read in slices of this size with a turn of the loop between, and no more than UNIT_MAX of it.
const SLICE = 200_000;
const UNIT_MAX = 4_000_000;
// Files git shows no lines for are read this much at a time.
const BLOBS = 16_000_000;
const FILE_MAX = 1_000_000;
const TREE_FILES = 2_000;

// ---- what a command sends ----

// A file word as a path: `~` and `$HOME` are the home folder, a relative one is in `dir` ("" when that is not known).
const place = (dir: string | null, f: string): string => { const w = untilde(f, homeDir()); return isAbsolute(w) ? resolve(w) : dir ? resolve(dir, w) : ""; };
type Maybe = string | null; // null: its text cannot be known from the command line
type Msg = { where: string; text: Maybe; why?: string; of?: string }; // `of`: the word of the line it makes a part of
// `adds`: what each `git add` of the line may take that is not tracked yet, as the words `git ls-files --others` lists it by.
// `wrote`: the files the line writes before an `add` or a `commit` of its own that takes them (`tracked`: only when git
// has the file already; `forced`: an ignored one too), with their text where it can be known.
// `had`: how much of that text, from its start, the file held before the line.
type Wrote = { path: string; text: Maybe; had: number; tracked?: true; forced?: true };
// `moved`: the line moves HEAD before it, so what the disk shows of HEAD is not what it adds to.
type Tree = { dir: string | null; adds: string[][]; wrote: Wrote[]; moved?: true; loose?: true; over?: Over };
// A git command that moves what a later push of the line sends (merge, checkout, rebase, a pull...), in the repository of `dir`.
// `revs`: the revisions it brings (`path`: the word may name a file instead). `pick`: the commits it copies, alone.
// `maybe`: revisions it goes on with, where the repository is in the middle of one. `from`: the remote it fetches from
// ("" the branch's own). `says`: commits whose message it takes. `names`: the names it makes, in the repository only once it ran. `on`: the branch it leaves HEAD on.
type Move = { dir: string | null; said: string; revs?: string[]; path?: true; pick?: string[]; says?: string[]; maybe?: string[]; from?: string; fetches?: true; names?: string[]; on?: string };
type Same = { messages: Msg[]; trees: Tree[]; moves: Move[] };
// What an earlier part of the same command line writes to a file: its text, or null when it cannot be known.
type Written = Map<string, Maybe>;
// The part of the line that first writes each, how much of its text was there before, the part that wrote it last, and the
// first `mv`, `cp` or `rm` it went through since, as its source or its target. `gone`: those that took it away, for sure or if they ran.
// `said`: what is known of its text, where that is not known whole. `loose`: the shell makes its name, so where it is is not known.
type When = Map<string, { at: number; had: number; last: number; said: string; loose?: true; moved?: number; gone?: { at: number; sure: boolean }[] }>;
// `loose`: the line makes a repository the folder a push or a commit runs in would be in, before it; `over`: where
// (line-makes.ts). Such a repository is not on the disk when the line is read.
// `added`: the remotes the line gave an address before the push, in the folder the push runs in. `rewired`: the line
// changes where remotes lead in a way that is not followed, so where the push goes is not read.
// `fills`: the push is of `gh repo create --public --push`: HEAD goes to the repository it makes, which has nothing yet.
// What a line gives a remote: `how` it does (`git remote add`, `set-url`, `set-url --push`). `sure`: the push runs only
// when that command worked, with nothing but git's own plain commands between (a remote it added is then new, and one
// it gave another address has it). `again`: the line gave the name an address before this one too.
type Given = { url: string; how: "add" | "url" | "push"; sure?: true; again?: true };
// `conf`: the settings the push is given on its own line (`git -c push.default=matching push`) that say what it sends.
type Act =
  | { is: "push"; dir: string | null; args: string[]; conf?: string[]; moves: Move[]; fills?: { repo: Repo | null }; loose?: true; over?: Over; added?: ReadonlyMap<string, Given>; rewired?: true }
  // `repo`: GH_REPO as gh finds it; `host`: the host of a repository named without one (GH_HOST).
  | { is: "gh"; dir: string | null; repo?: string; host: string; send: GhSend; part: Simple; made: Msg[]; doc?: string; feed: () => Promise<Maybe>; written: Written };

type Spec = { valued: string[]; title: string[]; body: string[]; file: string[]; tag?: true; files?: true; repo?: true; open?: string[] };
const BASE = ["-R", "--repo", "--hostname"];
const PR: Spec = {
  valued: [...BASE, "-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-H", "--head", "-a", "--assignee", "-l", "--label", "-m", "--milestone", "-p", "--project", "-r", "--reviewer", "-T", "--template"],
  title: ["-t", "--title"], body: ["-b", "--body"], file: ["-F", "--body-file"],
};
const RELEASE: Spec = { valued: [...BASE, "-t", "--title", "-n", "--notes", "-F", "--notes-file", "--target", "--discussion-category", "--notes-start-tag"], title: ["-t", "--title"], body: ["-n", "--notes"], file: ["-F", "--notes-file"], tag: true };
// (A review's -a and -r, and a merge's -m and -r, say how, and take no value.)
const REVIEW: Spec = { ...PR, valued: [...BASE, "-b", "--body", "-F", "--body-file"], title: [] };
const CLOSE: Spec = { valued: [...BASE, "-c", "--comment", "-r", "--reason", "--duplicate-of"], title: [], body: ["-c", "--comment"], file: [] };
const GH: Record<string, Record<string, Spec>> = {
  pr: { create: PR, comment: PR, edit: PR, review: REVIEW, close: CLOSE, reopen: CLOSE, merge: { ...REVIEW, valued: [...REVIEW.valued, "-t", "--subject", "-A", "--author-email", "--match-head-commit"], title: ["-t", "--subject"] } },
  issue: { create: PR, comment: PR, edit: PR, close: CLOSE, reopen: CLOSE },
  release: { create: RELEASE, edit: RELEASE },
  gist: { create: { valued: [...BASE, "-d", "--description", "-f", "--filename"], title: ["-d", "--description", "-f", "--filename"], body: [], file: [], files: true, open: ["-p", "--public"] } },
  repo: {
    create: { valued: [...BASE, "-d", "--description", "-h", "--homepage", "-s", "--source", "-r", "--remote", "-t", "--team", "-g", "--gitignore", "-l", "--license", "-p", "--template"], title: ["-d", "--description", "-h", "--homepage"], body: [], file: [], repo: true, open: ["--public"] },
    edit: { valued: [...BASE, "-d", "--description", "-h", "--homepage", "--default-branch", "--add-topic", "--remove-topic", "--visibility", "--template"], title: ["-d", "--description", "-h", "--homepage", "--add-topic"], body: [], file: [], repo: true },
  },
};
const FIELDS = ["-f", "--raw-field", "-F", "--field"];
const API_VALUED = [...BASE, "-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview"];

type Opt = { flag: string; value: string };
type GhSend = { group: string; verb: string; spec: Spec | null; opts: Opt[]; pos: string[] };
const valuesOf = (opts: readonly Opt[], names: readonly string[]) => opts.filter((o) => names.includes(o.flag)).map((o) => o.value);

// A gh command line's words after `gh`: its group and verb, its flags with their values and its plain words.
function ghParse(words: string[]): GhSend | null {
  const plain = (valued: ReadonlySet<string>, opts?: Opt[]) => {
    const pos: string[] = [];
    for (let k = 1; k < words.length; k++) {
      const a = words[k]!;
      if (!a.startsWith("-") || a === "-") { pos.push(a); continue; }
      const eq = a.startsWith("--") ? a.indexOf("=") : -1;
      if (eq > 0) { opts?.push({ flag: a.slice(0, eq), value: a.slice(eq + 1) }); continue; }
      // (Short flags stand together too, the last with its value attached or after it: `-dt T`, `-b"text"`, `-fbody=x`.)
      const flags = a.startsWith("--") ? [a] : [...a.slice(1)].map((c) => `-${c}`);
      const n = flags.findIndex((f) => valued.has(f));
      for (const f of n < 0 ? flags : flags.slice(0, n)) opts?.push({ flag: f, value: "" });
      if (n < 0) continue;
      const rest = a.startsWith("--") ? "" : a.slice(n + 2).replace(/^=/, "");
      opts?.push({ flag: flags[n]!, value: rest || (words[++k] ?? "") });
    }
    return pos;
  };
  const [group, said] = plain(new Set(BASE)), verb = said === "new" ? "create" : said;
  if (!group) return null;
  if (group === "api") {
    const opts: Opt[] = [];
    const pos = plain(new Set(API_VALUED), opts);
    return { group, verb: "", spec: null, opts, pos: pos.slice(1) };
  }
  const spec = verb ? GH[group]?.[verb] : undefined;
  if (!spec || !verb) return null;
  const opts: Opt[] = [];
  const pos = plain(new Set(spec.valued), opts);
  return { group, verb, spec, opts, pos: pos.slice(2) };
}

// What `git commit` or `git tag` is given to say: -m / --message (also in a cluster: -am, -qm, -m"text"), -F / --file,
// --author, --trailer. A file named with -F is read where it is, or from what the line wrote to it. `reuse`: the commits
// a new one takes its message from (-C, -c, --fixup, --squash).
function messagesOf(args: readonly string[], what: string): { texts: Msg[]; files: string[]; reuse: string[] } {
  const texts: Msg[] = [], files: string[] = [], reuse: string[] = [];
  // (A commit's -S and -u take only a value attached to them; a tag's -u takes the next word.)
  const takes = new Set(["m", "F", "c", "C", "u"]), attached = what === "git tag" ? "" : "Su";
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      const val = eq > 0 ? a.slice(eq + 1) : args[i + 1];
      const used = () => { if (eq < 0) i++; };
      if (name === "--message") { used(); if (val !== undefined) texts.push({ where: `${what} message`, text: val }); }
      else if (name === "--file") { used(); if (val !== undefined) files.push(val); }
      else if (name === "--author") { used(); if (val !== undefined) texts.push({ where: `${what} author`, text: val }); }
      else if (name === "--trailer") { used(); if (val !== undefined) texts.push({ where: `${what} message`, text: val }); }
      else if (what === "git commit" && /^--(reuse-message|reedit-message|fixup|squash)$/.test(name)) { used(); if (val !== undefined) reuse.push(val.replace(/^(amend|reword):/, "")); }
      continue;
    }
    if (!a.startsWith("-") || a === "-") continue;
    for (let c = 1; c < a.length; c++) {
      const ch = a[c]!;
      if (attached.includes(ch)) break;
      if (!takes.has(ch)) continue;
      const rest = a.slice(c + 1);
      const val = rest || args[i + 1];
      if (!rest) i++;
      if (val !== undefined) {
        if (ch === "m") texts.push({ where: `${what} message`, text: val });
        else if (ch === "F") files.push(val);
        else if (ch !== "u") reuse.push(val);
      }
      break;
    }
  }
  return { texts, files, reuse };
}

// What commits and tags a line makes before it pushes: what each will hold is the tree against HEAD.
const TREE_SUBS = new Set(["add", "commit", "tag", "rm", "mv", "apply", "cherry-pick"]);

// The options of the commands that move a branch whose value is the next word: the short ones (also at the end of a
// cluster) and the long ones.
const MOVES: Record<string, [string, string[]]> = {
  merge: ["mFsX", ["--message", "--file", "--strategy", "--strategy-option", "--into-name", "--cleanup"]],
  pull: ["sXjo", ["--strategy", "--strategy-option", "--depth", "--deepen", "--jobs", "--upload-pack", "--server-option", "--shallow-since", "--shallow-exclude", "--refmap", "--negotiation-tip", "--cleanup"]],
  rebase: ["sXx", ["--strategy", "--strategy-option", "--exec", "--onto"]],
  checkout: ["bB", ["--orphan", "--conflict", "--pathspec-from-file"]],
  switch: ["cC", ["--create", "--force-create", "--orphan", "--conflict"]],
  "cherry-pick": ["mX", ["--mainline", "--strategy", "--strategy-option", "--cleanup"]],
  reset: ["", ["--pathspec-from-file"]],
  branch: ["u", ["--set-upstream-to", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format"]],
  tag: ["mFu", ["--message", "--file", "--local-user", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format", "--cleanup"]],
  "update-ref": ["m", []],
};
MOVES.fetch = MOVES.pull!;
function moveOf(sub: string, args: readonly string[], dir: string | null): Move | null {
  if (sub === "commit") return { dir, said: "git commit", says: messagesOf(args, "git commit").reuse, maybe: ["MERGE_HEAD", "CHERRY_PICK_HEAD"] };
  const how = MOVES[sub];
  if (!how) return null;
  const pos: string[] = [], made: string[] = [], opts: string[] = [];
  let onto: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") { pos.push(a); continue; }
    opts.push(a);
    if (a.startsWith("--onto=")) onto = a.slice(7);
    const at = a.startsWith("--") ? -1 : [...a].findIndex((c, n) => n > 0 && how[0].includes(c));
    const takes = a.startsWith("--") ? how[1].includes(a) : at === a.length - 1;
    const val = takes ? args[++i] : at > 0 ? a.slice(at + 1) : undefined;
    if (val === undefined) continue;
    if (a === "--onto") onto = val;
    else if ((sub === "checkout" && (a === "--orphan" || !a.startsWith("--"))) || (sub === "switch" && a !== "--conflict")) made.push(val);
  }
  const has = (short: string, long: string) => opts.some((o) => o === long || (/^-[a-zA-Z]+$/.test(o) && o.includes(short)));
  const said = `git ${sub}${pos.length ? ` ${pos.join(" ")}` : ""}`;
  const goesOn = opts.some((o) => o === "--continue" || o === "--skip");
  if (opts.some((o) => o === "--abort" || o === "--quit")) return null;
  switch (sub) {
    case "merge": return goesOn ? { dir, said, maybe: ["MERGE_HEAD"] } : pos.length ? { dir, said, revs: pos } : { dir, said, maybe: ["@{upstream}"] };
    case "rebase": return { dir, said, revs: [...(onto ? [onto] : []), ...pos], maybe: goesOn ? ["ORIG_HEAD"] : ["@{upstream}"], ...(pos[1] ? { on: pos[1] } : {}) };
    case "checkout": case "switch": {
      const on = made[0] ?? (args.includes("--") || pos.length > 1 ? undefined : pos[0]);
      return { dir, said, revs: pos.slice(0, 1), path: true, names: made, ...(on ? { on } : {}) };
    }
    case "reset": return { dir, said, revs: pos.slice(0, 1), path: true };
    case "cherry-pick": return goesOn ? { dir, said, maybe: ["CHERRY_PICK_HEAD"] } : { dir, said, pick: pos };
    case "branch": case "tag": {
      if (!pos.length || has("d", "--delete") || (sub === "branch" && has("D", "--delete"))) return null;
      const renames = sub === "branch" && (has("m", "--move") || has("M", "--move") || has("c", "--copy") || has("C", "--copy"));
      return renames ? { dir, said, revs: pos.slice(0, -1), names: pos.slice(-1), on: pos.at(-1) } : { dir, said, revs: pos.slice(1, 2), names: pos.slice(0, 1) };
    }
    case "update-ref": return has("d", "") ? null : { dir, said, revs: pos.slice(1, 2), names: pos.slice(0, 1) };
    // (What a fetch from `.`, this repository itself, brings is on the disk.)
    default: {
      const refs = pos.slice(1).map((r) => r.replace(/^\+/, "").split(":"));
      const names = refs.flatMap((r) => (r[1] ? [r[1]] : []));
      return pos[0] === "." ? { dir, said, revs: refs.map((r) => r[0]!), names } : { dir, said, from: opts.includes("--all") ? "--all" : pos[0] ?? "", names, ...(sub === "fetch" ? { fetches: true as const } : {}) };
    }
  }
}
// A patch as text for `git am` or `git apply`: its messages and the lines it adds (not those it removes or stands by).
function patchText(text: string): string {
  let hunk = false;
  return text.split("\n").map((l) => {
    if (/^(diff --git |From [0-9a-f]{40} )/.test(l)) hunk = false;
    else if (l.startsWith("@@ ")) hunk = true;
    return hunk && /^[- ]/.test(l) ? "" : l;
  }).join("\n");
}

// What a `git add` may take that is not tracked yet: the new files of its folder (of the whole tree for -A with no path,
// and for a path that leads out of the folder), and with -f the ignored ones among the paths it names.
function addsOf(args: readonly string[]): string[][] {
  const end = args.indexOf("--"), opts = args.filter((a, i) => a.startsWith("-") && (end < 0 || i < end)), paths = args.filter((a, i) => !a.startsWith("-") || (end >= 0 && i > end));
  const has = (short: string, long: string) => opts.some((o) => o === long || (/^-[a-zA-Z]+$/.test(o) && o.includes(short)));
  const all = has("A", "--all") && !paths.length;
  const out = [["--exclude-standard", "--", ...(all || paths.some((p) => /^(:|\/|~|\.\.)|[$`]/.test(p)) ? [":/"] : [])]];
  if (has("f", "--force") && (all || paths.length)) out.push(["--", ...(all || paths.some((p) => /[$`]/.test(p)) ? [":/"] : paths.map((p) => untilde(p, homeDir())))]);
  return out;
}

// Which of the files the line wrote before a `git add` or a `git commit` that one takes, by the paths it names: a word
// that cannot be known takes any.
function wroteFor(sub: "add" | "commit", args: readonly string[], dir: string, files: Wrote[]): Wrote[] {
  const opts: string[] = [], paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { paths.push(...args.slice(i + 1)); break; }
    if (!a.startsWith("-")) { paths.push(a); continue; }
    opts.push(a);
    // (A commit's message, and what else its options take, is no path.)
    if (sub === "commit" && /^(-[^-mFcCtSu]*[mFcCt]|--(message|file|author|date|template|reuse-message|reedit-message|fixup|squash|trailer|cleanup))$/.test(a)) i++;
  }
  const has = (short: string, long: string) => opts.some((o) => o === long || new RegExp(`^-[^-mFcCtSu]*${short}`).test(o));
  const update = sub === "add" && opts.some((o) => o === "--update" || /^-[a-zA-Z]*u/.test(o));
  const how = { ...(sub === "commit" || update ? { tracked: true as const } : {}), ...(sub === "add" && has("f", "--force") ? { forced: true as const } : {}) };
  if (sub === "commit" ? has("a", "--all") : !paths.length && (has("A", "--all") || update)) return files.map((f) => ({ ...f, ...how }));
  const takes = paths.map((p) => {
    if (/^:|[$`[\]{}]/.test(p)) return () => true;
    const at = resolve(dir, untilde(p, homeDir()));
    if (!/[*?]/.test(p)) return (f: string) => f === at || f.startsWith(at === "/" ? at : `${at}/`);
    const like = new RegExp(`^${at.replace(/[.+^()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}(/|$)`);
    return (f: string) => like.test(f);
  });
  return files.filter((f) => takes.some((t) => t(f.path))).map((f) => ({ ...f, ...how }));
}

// The here-documents of a command line, in the order they open, found in the text itself: the splitter drops a
// document it cannot read as a script (prose with an apostrophe in it), and its text is what is sent.
const OPENER = /(?<!<)<<(-?)\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_]\w*))/g;
function heredocs(cmd: string): string[] {
  const out: string[] = [];
  let prevEnd = -1;
  for (const m of cmd.matchAll(OPENER)) {
    const delim = m[2] ?? m[3] ?? m[4]!;
    const nl = cmd.indexOf("\n", m.index);
    if (nl < 0) { out.push(""); continue; }
    let at = Math.max(nl + 1, prevEnd);
    const body: string[] = [];
    let end = cmd.length;
    while (at <= cmd.length) {
      let e = cmd.indexOf("\n", at);
      if (e < 0) e = cmd.length;
      const line = cmd.slice(at, e);
      if ((m[1] ? line.replace(/^\t+/, "") : line) === delim) { end = Math.min(cmd.length, e + 1); break; }
      body.push(line);
      if (e >= cmd.length) { end = cmd.length; break; }
      at = e + 1;
    }
    out.push(body.length ? body.join("\n") + "\n" : "");
    prevEnd = end;
  }
  return out;
}
// What each part of a line is given as a here-document, by the order the documents open.
function docsAt(parts: Simple[], cmd: string): (string | undefined)[] {
  const docs = heredocs(cmd);
  let n = 0;
  return parts.map((p) => {
    if (p.heredoc) return undefined;
    const opens = (p.text.match(OPENER) ?? []).length;
    const mine = opens ? docs[n] : undefined;
    n += opens;
    return mine;
  });
}

// The text a part of a command line prints or feeds to what follows it: `echo`, `printf`, `cat <<EOF`, `cat - FILE`.
// `some`: given what is known of it, where a command of a group prints what is not.
async function produced(parts: Simple[], k: number, dir: string | null, docAt: (string | undefined)[], written: Written, some?: { said: string }): Promise<Maybe> {
  const p = parts[k];
  if (!p || p.heredoc) return null;
  // (`{ echo ...; cat FILE; } > f`: what its commands print, one after the other, where each is known as it stands.)
  if (!p.words.length && p.text.startsWith("}")) {
    let text = "", lost = false;
    for (let j = k - 1; j >= 0; j--) {
      const q = parts[j]!;
      if (q.heredoc) continue;
      const t = q.nested || (q.sep ?? "&&") !== "&&" || />/.test(q.redirects ? q.text : "") || !/^(\{\s+)?(echo|printf|cat)(\s[^$`]*)?$/.test(q.text) ? null : await produced(parts, j, dir, docAt, written);
      if (t === null) lost = true;
      text = (t ?? "") + text;
      if (!q.text.startsWith("{")) continue;
      if (lost && some) some.said = text;
      return lost ? null : text;
    }
    return null;
  }
  const prog = basename(p.words[0] ?? "");
  const rest = p.words.slice(1);
  const doc = docAt[k] ?? (parts[k + 1]?.heredoc ? parts[k + 1]!.doc ?? null : undefined);
  if (prog === "echo") return rest.filter((w, n) => !(n === 0 && /^-[neE]+$/.test(w))).join(" ") + "\n";
  // (Its format, then its values: a line the format ends is ended after them too.)
  if (prog === "printf") return rest.join(" ").replace(/\\n/g, "\n") + (rest[0]?.endsWith("\\n") ? "\n" : "");
  if (prog !== "cat" && prog !== "tee") return null;
  const file = async (f: string) => { const path = place(dir, f); return written.has(path) ? written.get(path)! : await textOf(path); };
  const files = prog === "cat" ? rest.filter((w) => w === "-" || !w.startsWith("-")) : [];
  let text = "";
  for (const f of files.length ? files : ["-"]) {
    const t = f !== "-" ? await file(f) : doc !== undefined ? doc : p.inputs?.length ? await file(p.inputs.at(-1)!) : await fedBy(parts, k, dir, docAt, written);
    if (t === null) return null;
    text += t;
  }
  return text;
}
// What is piped into part k, when its stage before it is known.
async function fedBy(parts: Simple[], k: number, dir: string | null, docAt: (string | undefined)[], written: Written): Promise<Maybe> {
  let b = k - 1;
  while (b >= 0 && parts[b]!.heredoc) b--;
  if (b < 0 || (parts[b]!.sep !== "|" && parts[b]!.sep !== "|&")) return null;
  return await produced(parts, b, dir, docAt, written);
}

// The files the line writes before it sends: `> f`, `>> f` and `tee f`, with their text where it can be known, where
// `mv` and `cp` put one of them, and the ones `rm` takes away.
async function writtenIn(parts: Simple[], runs: Run[], dirs: (string | null)[], cwd: string, docAt: (string | undefined)[], when: When): Promise<Written> {
  const out: Written = new Map(), folders: string[] = [];
  let prev = -1;
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k]!, before = prev;
    if (p.heredoc) continue;
    prev = k;
    const dir = dirs[k] ?? cwd;
    const at = (f: string) => resolve(dir, untilde(f.replace(/^["']|["']$/g, ""), homeDir()));
    const targets: { path: string; append: boolean; loose: boolean }[] = [];
    // (A name in single quotes is as it stands, and `$HOME` is known.)
    const loose = (f: string) => !f.startsWith("'") && /[$`]/.test(untilde(f.replace(/^"|"$/g, ""), homeDir()));
    if (p.redirects) for (const m of p.text.matchAll(/(?:^|[\s;&|])\d?(>>?)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g)) if (!/^\/dev\//.test(m[2]!.replace(/^["']|["']$/g, ""))) targets.push({ path: at(m[2]!), append: m[1] === ">>", loose: loose(m[2]!) });
    if (basename(p.words[0] ?? "") === "tee") for (const [n, w] of p.words.entries()) if (n && !w.startsWith("-")) targets.push({ path: at(w), append: p.words.includes("-a"), loose: !!p.dyn?.includes(n) && loose(w) });
    if (p.words[0] === "mkdir") folders.push(...p.words.slice(1).filter((w) => !w.startsWith("-")).map(at));
    // (One that may not run leaves the file where it is, but for what runs only after it.)
    const leaves = (was: { last: number; moved?: number; gone?: { at: number; sure: boolean }[] }) => {
      was.moved ??= k;
      if (p.led === undefined) (was.gone ??= []).push({ at: k, sure: !p.flow && (parts[before]?.sep !== "&&" || was.last === before) });
    };
    // (A name the shell makes is the same file where it is spelled the same.)
    const words = runs[k]!.words, prog = basename(words[0] ?? "");
    const mv = prog === "mv" || prog === "cp" ? words.slice(1).filter((w) => !/^(-[abdfinpruvLPRT]+|--(force|verbose|interactive|no-clobber|recursive|archive)?)$/.test(w)) : [];
    if (mv.length > 1 && !mv.some((w) => w.startsWith("-"))) {
      const last = mv.pop()!, to = at(last);
      const folder = mv.length > 1 || last.endsWith("/") || folders.some((f) => f === to || f.startsWith(`${to}/`)) || await stat(to).then((s) => s.isDirectory(), () => false);
      for (const from of mv.map(at)) {
        const was = when.get(from), path = folder ? resolve(to, basename(from)) : to;
        if (!was || path === from) continue;
        const there = when.get(path), text = out.get(from)!, other = there?.moved === undefined || there.gone?.some((g) => g.sure) ? null : out.get(path)!;
        when.set(path, { at: there?.at ?? k, had: 0, last: k, said: was.said, moved: k });
        // (Two moved to one name may be two files of a folder that is not known: both are read.)
        out.set(path, text === null || other === null ? text ?? other : `${other}\n${text}`);
        if (prog === "mv") leaves(was);
      }
    }
    // (One that asks first may leave them.)
    if (prog === "rm" && !words.some((w) => /^(-[a-zA-Z]*[iI]|--interactive)/.test(w))) for (const f of words.slice(1).filter((w) => !w.startsWith("-")).map(at)) for (const [path, was] of when) if (path === f || path.startsWith(`${f}/`)) leaves(was);
    if (!targets.length) continue;
    const some = { said: "" }, text = await produced(parts, k, dir, docAt, out, some);
    for (const t of targets) {
      const old = t.append ? (out.has(t.path) ? out.get(t.path)! : await textOf(t.path)) : "", was = when.get(t.path);
      when.set(t.path, { at: was?.at ?? k, had: !t.append ? 0 : was ? was.had : old?.length ?? 0, last: k, said: (t.append ? old ?? was?.said ?? "" : "") + (text ?? some.said), ...(t.loose ? { loose: true as const } : {}), ...(t.append && was?.moved !== undefined ? { moved: was.moved } : {}) });
      out.set(t.path, text === null || old === null ? null : old + text);
    }
  }
  return out;
}

// Programs that print nothing but what their own words say.
const SAYS = new Set(["echo", "printf", "date", "true", ":"]);
// What the substitutions and variables of a text put into it (`-m "$(cat <<EOF ...)"`, `-m "$(cat notes.md)"`, `-m "$M"`),
// as texts of their own: `text` is a value part k of the line is given, as the splitter shows it. What a program
// prints, and a variable the line gives no value, cannot be known.
async function madeInto(text: string, where: string, parts: Simple[], k: number, dir: string | null, written: Written, seen = new Set<string>()): Promise<Msg[]> {
  const out: Msg[] = [], part = parts[k]!;
  const lost = (what: string) => out.push({ where, text: null, why: `${what} makes a part of it, which could not be read` });
  const file = async (f: string) => {
    const path = place(dir, f);
    out.push({ where: f, text: written.has(path) ? written.get(path)! : await textOf(path), why: `${f} could not be read` });
  };
  const vars = async (names: string[]) => {
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (name === "HOME") { out.push({ where, text: homeDir() }); continue; }
      // (A loop's values, one the command itself stands first in among them, are known where no expansion makes one.)
      const items = parts.slice(0, k + 1).flatMap((p) => (p.loop?.name === name ? p.loop.items : []));
      let found = items.length > 0 && !/[$`]/.test(items.join(""));
      if (found) out.push({ where, text: items.join("\n") });
      for (let j = 0; j < k; j++) {
        const p = parts[j]!;
        for (const w of p.words) if (w.startsWith(`${name}=`) || w.startsWith(`${name}+=`)) { found = true; const v = w.slice(w.indexOf("=") + 1); out.push({ where, text: v }, ...await madeInto(v, where, parts, j, dir, written, seen)); }
      }
      if (!found) lost(`$${name}`);
    }
  };
  for (const [i, n] of (part.dyn ?? []).entries()) {
    const m = part.how![i]!;
    if (!part.words[n]!.endsWith(text)) continue;
    await vars(m.vars.map((v) => v.name));
    if (m.rest && /[$`]/.test(text)) lost("an expansion");
    for (const p of m.subs.flat()) {
      if (p.heredoc) continue;
      const prog = basename(p.words[0] ?? "");
      await vars((p.how ?? []).flatMap((h) => h.vars.map((v) => v.name)));
      if (p.here !== undefined) out.push({ where, text: p.here });
      if (SAYS.has(prog)) out.push({ where, text: p.words.slice(1).join(" ") });
      else if (prog !== "cat") lost(p.words[0] ? `\`${p.text.split("\n")[0]!.slice(0, 80)}\`` : "a substitution");
      else {
        // (The documents stand in the text of the part the substitution is in.)
        if (p.text.match(OPENER)) for (const doc of heredocs(part.text)) out.push({ where, text: doc });
        for (const f of [...p.words.slice(1).filter((w) => !w.startsWith("-")), ...(p.inputs ?? [])]) await file(f);
      }
    }
  }
  return out;
}

// The revisions a word of part k is, where a variable or a substitution alone makes it and what gives it is
// `git rev-parse REV` or `git log -1 --format=%h [REV]` in the same folder; null when that is not known. `word`: which of
// the part's words it stands in, else the only one that ends so.
function revsIn(text: string, parts: Simple[], k: number, dirs: (string | null)[], word?: number): string[] | null {
  if (!/[$`]/.test(text)) return [text];
  const p = parts[k]!, name = /^\$(?:(\w+)|\{(\w+)\})$/.exec(text);
  if (name) {
    const n = name[1] ?? name[2]!, all: (string[] | null)[] = [];
    for (let j = 0; j <= k; j++) {
      if (parts[j]!.loop?.name === n) all.push(...parts[j]!.loop!.items.map((v) => (/[$`]/.test(v) ? null : [v])));
      if (j < k) for (const [x, w] of parts[j]!.words.entries()) if (w.startsWith(`${n}=`)) all.push(dirs[j] === dirs[k] ? revsIn(w.slice(n.length + 1), parts, j, dirs, x) : null); else if (w.startsWith(`${n}+=`)) all.push(null);
    }
    return all.length && all.every((x) => x) ? all.flat() as string[] : null;
  }
  const mine = (p.dyn ?? []).filter((n) => (word === undefined ? p.words[n]!.endsWith(text) : n === word));
  const m = mine.length === 1 ? p.how?.[p.dyn!.indexOf(mine[0]!)] : undefined;
  if (text !== "$(...)" || !m || m.rest || m.vars.length || m.subs.length !== 1 || m.subs[0]!.length !== 1) return null;
  const [git, sub, ...given] = m.subs[0]![0]!.words, n = given.indexOf("-n"), rest = n >= 0 && given[n + 1] === "1" ? given.toSpliced(n, 2, "-n1") : given, opts = rest.filter((w) => w.startsWith("-")), pos = rest.filter((w) => !w.startsWith("-"));
  if (git !== "git" || pos.length > 1 || /[$`]/.test(pos[0] ?? "")) return null;
  if (sub === "rev-parse") return pos.length && opts.every((o) => /^(--short(=\d+)?|--verify|-q|--quiet)$/.test(o)) ? pos : null;
  // (A word that is a file there is no revision: the last commit that touched it, which is not known.)
  if (pos[0] && (!dirs[k] || existsSync(resolve(dirs[k]!, pos[0])))) return null;
  return sub === "log" && opts.length === 2 && opts.some((o) => /^-(n?1)$/.test(o)) && opts.some((o) => /^--(format|pretty)=(format:)?%[hH]$/.test(o)) ? [pos[0] ?? "HEAD"] : null;
}

// The sends of a command line: each `git push` and `gh` write, what a commit made on the same line will hold, found
// through `sh -c` and in the folder each runs in.
// A line that sets HOME: `~` and `$HOME` in it are not the folder Keel knows, so a file word that uses them is not read.
const HOME_SET = /(?:^|[\s;&|(])(?:(?:export|declare|typeset|readonly)\s+(?:-\w+\s+)?)?HOME\+?=/;
const NOT_HOME = "/HOME-is-set-on-this-line";
const homeKnown = (command: string) => (HOME_SET.test(command) ? command.replace(/(^|[\s='"(;&|])(?:~|\$\{HOME\}|\$HOME)(?=\/|[\s'";&|)]|$)/g, `$1${NOT_HOME}`) : command);

// The git commands between a `git remote add` and a push that leave the remote as it was added and the repository in place.
const CALM_GIT = new Set(["add", "commit", "status", "branch", "checkout", "switch", "tag", "log", "diff", "show"]);
// `from`: what the line a script is part of did before it: `rewired`, and `makes`, whether it makes a repository a
// folder would be in. `env`: the names of GH_NAMES it exported, or set for the script.
const GH_NAMES = /^(GH_REPO|GH_HOST)(?:=([^]*))?$/;
async function actsOf(command: string, cwd: string, home: string, depth = 0, from?: { rewired: boolean; makes: (dir: string) => boolean; env: ReadonlyMap<string, string> }): Promise<{ acts: Act[]; same: Same; rewired: boolean }> {
  const same: Same = { messages: [], trees: [], moves: [] };
  const moved = () => (same.moves.some((m) => m.said !== "git commit") ? { moved: true as const } : {});
  const line = homeKnown(command);
  const written0 = resolvedLine(line, home) ?? line;
  const parts = splitCommand(narrow(written0, home) ?? written0);
  if (!parts) return { acts: [], same, rewired: !!from?.rewired };
  const pre = laid(parts, cwd, home);
  const docAt = docsAt(parts, command);
  const when: When = new Map(), written = await writtenIn(parts, pre.runs, pre.dirs, cwd, docAt, when);
  // The files the line has written when part i runs.
  const wroteBy = (i: number) => [...written].flatMap(([path, text]) => {
    const w = when.get(path)!, moved = w.moved !== undefined && w.moved < i;
    const left = w.gone?.some((g) => g.at < i && (g.sure || parts.slice(g.at, i).every((p) => p.heredoc || p.sep === "&&")));
    // (One a program wrote through a temporary file is not said to be unread: what is known of it is read. Nor is one
    // whose name the shell makes, which is most often outside the repository.)
    return w.at < i && !left && !(w.loose && text === null) ? [{ path, text: text ?? (moved ? w.said : null), had: w.had }] : [];
  });
  const out: Act[] = [];
  // The folders the line's own git makes as it goes: one of them is not on the disk yet.
  // (A folder git is given with a `..` in it is where the disk walks it: each is asked first, off the loop and within
  // a time limit, and one the disk did not answer for is a folder that is not read.)
  const walks = new Map<string, string | null>();
  for (let i = 0; i < parts.length; i++) if (!parts[i]!.heredoc) makerOf(pre.runs[i]!.words, pre.dirs[i] ?? null, (p) => { walks.set(p, null); return null; });
  await Promise.all([...walks.keys()].map(async (p) => { const r = await realAt(p); walks.set(p, r === "late" ? null : r); }));
  const makes = follow(from?.makes, (p) => walks.get(p) ?? null);
  // The remotes the line gives an address before a push (`git remote add NAME URL`, `set-url NAME URL`), by the folder
  // each is given in; `rewired`: the line changes where remotes lead some other way (a rename, a removal, a second
  // address, a setting, a config of its own: what the account rules do not place a push by, policy.ts), so where a
  // remote's name leads is not known. (Anywhere on the line: a setting given for the push itself is one.)
  const added = new Map<string, Map<string, Given & { at: number }>>();
  let rewired = !!from?.rewired || !!reboundBy(parts);
  // What the line gives gh's own variables: `vars` as the shell has them, `env` those a program gets.
  const vars = new Map<string, string>(), env = new Map<string, string>(from?.env ?? [...["GH_REPO", "GH_HOST"].flatMap((n) => (process.env[n] ? [[n, process.env[n]!] as const] : []))]);
  // `cut`: the last part that is not one of git's own plain commands joined to the next by `&&`.
  let last = -1, cut = -1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.heredoc) continue;
    if (last >= 0) makes.step(parts[last]!, pre.runs[last]!, pre.dirs[last] ?? null);
    last = i;
    const words = pre.runs[i]!.words;
    const dir = pre.dirs[i] ?? null;
    const prog = basename(words[0] ?? "");
    const mine = new Map(env);
    for (const w of pre.runs[i]!.set) { const m = GH_NAMES.exec(w); if (m) { mine.set(m[1]!, m[2] ?? ""); if (!prog) (env.has(m[1]!) ? env : vars).set(m[1]!, m[2] ?? ""); } }
    if (prog === "export" || prog === "declare" || prog === "typeset") for (const w of words.slice(1)) {
      const m = GH_NAMES.exec(w);
      if (m) (prog === "export" || words.some((x) => /^-\w*x/.test(x)) ? env : vars).set(m[1]!, m[2] ?? vars.get(m[1]!) ?? env.get(m[1]!) ?? "");
    }
    if (prog === "unset") for (const w of words.slice(1)) { env.delete(w); vars.delete(w); }
    const madeAt = (d: string | null) => ({ ...(d && makes.mayHold(d) ? { loose: true as const, over: makes.over(d) } : {}) });
    // (Until the part shows as one of git's own plain commands, run where the line is, that the next runs only after.)
    const was = cut;
    cut = i;
    const joined = !part.nested && !part.flow && !part.unknown && !part.redirects && part.led === undefined && part.sep === "&&" && !pre.runs[i]!.set.length && part.words[0] === "git";
    if (/^(sh|bash|zsh|dash|ksh)$/.test(prog) && depth < 2) {
      for (const { script } of scriptsOf(shellGiven(words.slice(1)))) {
        const inner = await actsOf(script, dir ?? cwd, home, depth + 1, { rewired: rewired || added.size > 0, makes: makes.mayHold, env: mine });
        // (What a script does to the remotes is not carried out of it: after one that changes them, they are not read.)
        if (inner.rewired) rewired = true;
        out.push(...inner.acts.map((a) => (a.is === "push" ? { ...a, moves: [...same.moves, ...a.moves] } : a)));
        same.messages.push(...inner.same.messages);
        same.trees.push(...inner.same.trees.map((t) => ({ ...t, ...moved() })));
        same.moves.push(...inner.same.moves);
      }
    } else if (prog === "git") {
      const g = gitCall(words, dir, home);
      const at = g?.sub ?? (["push", "commit", "tag", "add", "am", ...Object.keys(MOVES)].find((w) => words.includes(w)) ?? "");
      const args = g?.args ?? words.slice(words.indexOf(at) + 1);
      const where = g ? g.dir : dir;
      const here = added.get(where ?? "");
      if (joined && !!g && where === dir && CALM_GIT.has(at)) cut = was;
      if (at === "push") {
        // (A remote given an address in another folder may be this repository's too: not followed.)
        const given = here ? new Map([...here].map(([n, v]) => [n, { url: v.url, how: v.how, ...(v.at > was ? { sure: true as const } : {}), ...(v.again ? { again: true as const } : {}) }] as [string, Given])) : undefined;
        const conf = words.slice(0, words.indexOf(at)).filter((w, n, l) => l[n - 1] === "-c" && SENDS.test(w)).flatMap((w) => ["-c", w]);
        out.push({ is: "push", dir: where, args, ...(conf.length ? { conf } : {}), moves: [...same.moves], ...madeAt(where), ...(given ? { added: given } : {}), ...(rewired || added.size > (here ? 1 : 0) ? { rewired: true as const } : {}) });
      }
      else if (at === "remote" || (!g && words.includes("remote"))) {
        const rest = g?.sub === "remote" ? args : words.slice(words.indexOf("remote") + 1);
        const verb = rest.find((x) => !x.startsWith("-"));
        const ops: string[] = [], opts: string[] = [];
        for (let n = 0; n < rest.length; n++) { const x = rest[n]!; if (x === "-t" || x === "-m") n++; else if (x.startsWith("-")) opts.push(x); else if (n > rest.indexOf(verb ?? "")) ops.push(x); }
        // (git remote add NAME URL, set-url [--push] NAME URL, with no option that says more of where it leads:
        // --mirror=push sends every ref, --add and --delete keep or drop other addresses. A second add of a name fails.)
        const how = verb === "add" ? "add" as const : verb === "set-url" ? (opts.includes("--push") ? "push" as const : "url" as const) : undefined;
        const plain = how !== undefined && !!g && !/[$`*?{}]/.test(ops.join("")) && ops.length === 2 && opts.every((x) => (how === "push" ? x === "--push" : how === "add" && /^(-f|--fetch|--tags|--no-tags)$/.test(x))) && !(how === "add" && here?.has(ops[0]!));
        if (plain) {
          if (!here) added.set(where ?? "", new Map());
          added.get(where ?? "")!.set(ops[0]!, { url: ops[1]!, how, at: i, ...(here?.has(ops[0]!) ? { again: true as const } : {}) });
          if (joined && where === dir) cut = was;
        }
        else if (verb !== undefined && !/^(show|get-url|prune|update)$/.test(verb)) rewired = true;
      }
      else if (at === "am" || at === "apply") {
        const files = args.filter((a) => !a.startsWith("-") || a === "-");
        for (const f of files.length ? files : ["-"]) {
          const path = place(where ?? cwd, f) || resolve(cwd, f);
          const text = f === "-" ? docAt[i] ?? (parts[i + 1]?.heredoc ? parts[i + 1]!.doc ?? null : await fedBy(parts, i, dir ?? cwd, docAt, written)) : written.has(path) ? written.get(path)! : await textOf(path);
          same.messages.push({ where: f === "-" ? `git ${at} patch` : f, text: text === null ? null : patchText(text), why: f === "-" ? "the patch is read from the standard input" : `${f} could not be read` });
        }
      }
      else if (at === "commit" || at === "tag" || at === "merge") {
        const m = messagesOf(args, `git ${at}`);
        same.messages.push(...m.texts);
        for (const t of m.texts) same.messages.push(...await madeInto(t.text!, t.where, parts, i, dir, written));
        for (const f of m.files) {
          if (f === "-") { same.messages.push({ where: `git ${at} message`, text: docAt[i] ?? (parts[i + 1]?.heredoc ? parts[i + 1]!.doc ?? null : await fedBy(parts, i, dir ?? cwd, docAt, written)), why: "its message is read from the standard input" }); continue; }
          const path = place(where ?? cwd, f) || resolve(cwd, f);
          same.messages.push({ where: f, text: written.has(path) ? written.get(path)! : await textOf(path), why: `${f} could not be read` });
        }
        for (const v of words.filter((w) => /^user\.(name|email)=|^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)=/.test(w))) same.messages.push({ where: `git ${at} author`, text: v.slice(v.indexOf("=") + 1) });
      }
      const move = moveOf(at, args, where);
      if (move?.says && where === dir) move.says = move.says.flatMap((r) => revsIn(r, parts, i, pre.dirs) ?? [r]);
      if (move) same.moves.push(move);
      if (TREE_SUBS.has(at)) {
        const has = same.trees.find((t) => t.dir === where);
        const adds = at === "add" ? addsOf(args) : [];
        const wrote = where && (at === "add" || at === "commit") ? wroteFor(at, args, where, wroteBy(i)) : [];
        if (has) { has.adds.push(...adds); has.wrote.push(...wrote); Object.assign(has, moved()); } else same.trees.push({ dir: where, adds, wrote, ...moved(), ...madeAt(where) });
      }
    } else if (prog === "gh") {
      const send = ghParse(words);
      if (!send) continue;
      const next = parts[i + 1], repo = mine.get("GH_REPO"), host = mine.get("GH_HOST")?.toLowerCase() || "github.com";
      const made: Msg[] = [];
      for (const v of valuesOf(send.opts, send.spec ? [...send.spec.title, ...send.spec.body] : FIELDS)) for (const m of await madeInto(v, `gh ${send.group}${send.verb ? ` ${send.verb}` : ""}`, parts, i, dir, written)) made.push({ ...m, of: v });
      if (send.group === "repo" && send.verb === "create" && send.opts.some((o) => o.flag === "--public") && send.opts.some((o) => o.flag === "--push")) {
        const from = place(dir, valuesOf(send.opts, ["-s", "--source"])[0] ?? ".") || null;
        out.push({ is: "push", dir: from, args: [], moves: [...same.moves], fills: { repo: slug(send.pos[0] ?? "", host) }, ...madeAt(from) });
      }
      out.push({ is: "gh", dir, ...(repo ? { repo } : {}), host, send, part, made, doc: docAt[i] ?? (next?.heredoc ? next.doc : undefined), feed: () => fedBy(parts, i, dir ?? cwd, docAt, written), written });
    }
  }
  return { acts: out, same, rewired: rewired || added.size > 0 };
}

// ---- where it goes ----

// `[HOST/]OWNER/REPO` or an address, as gh's -R says it.
// (One an expansion is in is not known: another name must not be asked in its place.)
function slug(s: string, host = "github.com"): Repo | null {
  if (/[$`]/.test(s)) return null;
  const r = repoOf(s);
  if (r && r.path.length >= 2 && /^[a-z][a-z0-9+.-]*:\/\/|@/.test(s)) return { host: r.host, path: r.path };
  const p = s.replace(/^https?:\/\//i, "").replace(/\.git$/, "").split("/").filter(Boolean).map((x) => x.toLowerCase());
  if (p.length === 2) return { host, path: p };
  if (p.length >= 3 && p[0]!.includes(".")) return { host: p[0]!, path: p.slice(1) };
  return null;
}

type Target = { repo: Repo | null; remote?: string; remotes: Remotes | null };
async function remotesAt(dir: string | null): Promise<Remotes | null> {
  if (!dir) return null;
  const r = await remotesIn(dir);
  // (A config that includes another file may send a push elsewhere than its remotes say: not read as known.)
  return r === "late" || r?.includes ? null : r;
}

// The words of a push past its options: the remote or address and the revisions, how wide it sends, whether it deletes.
function pushWords(args: string[]): { pos: string[]; wide: string[]; del: boolean; follow?: boolean } {
  const pos: string[] = [], wide: string[] = [];
  let del = false, follow: boolean | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") { pos.push(...args.slice(i + 1)); break; }
    if (a === "--repo") { pos.unshift(args[++i] ?? ""); continue; }
    if (a.startsWith("--repo=")) { pos.unshift(a.slice(7)); continue; }
    if (a === "-o" || a === "--push-option" || a === "--receive-pack" || a === "--exec") { i++; continue; }
    if (a === "--delete" || a === "-d") del = true;
    else if (a === "--all" || a === "--branches") wide.push("--branches");
    else if (a === "--tags") wide.push("--tags");
    else if (a === "--mirror") wide.push("--all");
    else if (a === "--follow-tags" || a === "--no-follow-tags") follow = a === "--follow-tags";
    else if (!a.startsWith("-") || a === "-") pos.push(a);
  }
  return { pos, wide, del, ...(follow === undefined ? {} : { follow }) };
}
// A word that names a folder of this machine, as a push reads it.
const LOCAL_PLACE = /^(\.{1,2}|~.*|\/.*|file:.*|\.{1,2}\/.*)$/;
// What a repository's settings pick for a push, written as a folder of this machine.
const PICKED_FOLDER = /^(\.{1,2}|\/.*|\.{1,2}\/.*)$/;
// Where a `git push` sends: the remote it names (or the one git picks) and the repository that remote is.
// `added`: the remotes the same line gave an address before the push, in the folder it runs in. `rewired`: the line
// changes where remotes lead in a way that is not followed: the place is not read (no repository, and not a folder).
// `fresh`: the place is not the one the clone's remote-tracking refs are of (an address the line gave, or one not
// read): what it already has is not known, and every commit of the revisions counts.
// `also`: the other places it goes, or may go (null: one that is not read): git pushes to every push address a remote
// has, and a command of the line that gives a remote another address may not have run before the push.
// `follow`: the annotated tags on what it sends go with it.
// `apart`: the remote's push address on the disk is of another repository than the one it is fetched from, which the
// tracking refs are of.
// An address written on the line (one it gave a remote, or one the push names) is where the push goes only while no
// url rewrite is in force there: with one (url.<base>.insteadOf or .pushInsteadOf in the repository's config or the
// owner's, or a config that includes a file, which may hold one) git may send it elsewhere, and the place is not read.
// (The remotes the disk holds are listed as git rewrites them.)
// `given`: the remotes the line gave an address; `rewired` as above.
type Sent = Target & { given?: ReadonlyMap<string, Given>; rewired?: boolean; also: (Repo | null)[]; refs: string[]; wide: string[]; local?: true; del?: true; fresh?: true; apart?: true; follow?: boolean };
const ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/|@/i;
const sameRepo = (a: Repo | null, b: Repo | null) => !!a && !!b && a.host === b.host && a.path.join("/") === b.path.join("/");
// The settings that say what a push sends.
const SENDS = /^(push\.(default|followtags)|remote\..+\.(push|mirror))(=|$)/i;
// What a push to `remote` that names no refspec sends by the settings: every ref to a mirror, else the remote's own
// refspecs, else each branch the other side has too (`:`, for push.default `matching`), else nothing said here: HEAD.
// (Settings git could not say are taken as sending every branch.)
async function bySettings(dir: string, remote: string | undefined, conf: string[]): Promise<{ refs: string[]; wide: string[]; follow: boolean }> {
  const r = await git(dir, [...conf, "config", "-z", "--get-regexp", "^(push\\.(default|followtags)|remote\\..+\\.(push|mirror))$"], { mode: "plain", read: true, timeout: 10_000 });
  if (r.code !== 0 && r.code !== 1) return { refs: [], wide: ["--branches"], follow: true };
  const all = r.out.split("\0").map((e) => { const nl = e.indexOf("\n"); return nl < 0 ? [e, "true"] : [e.slice(0, nl), e.slice(nl + 1)]; });
  const of = (key: string) => all.filter(([k]) => k === key).map(([, v]) => v!);
  const on = (key: string) => /^(true|yes|on|1)$/i.test(of(key).at(-1) ?? ""), follow = on("push.followtags");
  if (on(`remote.${remote}.mirror`)) return { refs: [], wide: ["--all"], follow };
  const refs = of(`remote.${remote}.push`);
  return { refs: refs.length ? refs : of("push.default").at(-1) === "matching" ? [":"] : [], wide: [], follow };
}
async function pushTarget(dir: string, args: string[], added?: ReadonlyMap<string, Given>, rewired = false, conf: string[] = []): Promise<Sent> {
  const said = pushWords(args), { pos, del } = said;
  let { wide } = said;
  const listed = await remotesIn(dir);
  const remotes = listed === "late" || listed?.includes ? null : listed;
  const rewrites = listed === "late" || !!listed?.includes || !!listed?.rewrites;
  const named = pos[0];
  const there: Sent = { repo: null, also: [], remotes, refs: [], wide: [], local: true };
  // A push to a folder of this machine (`git push . x:y`, a path, file://) goes to no public place.
  const known = (n: string) => !!added?.has(n) || (!!remotes && (n in remotes.push || n in remotes.fetch));
  if (!rewired && named !== undefined && !known(named) && LOCAL_PLACE.test(named)) return there;
  let remote: string | undefined, url: string | undefined, refs = pos.slice(1), fresh = rewired;
  if (named !== undefined && known(named)) remote = named;
  else if (named !== undefined && slug(named)) {
    // (What the place has is known by the tracking refs of a remote that is the same repository, or not at all.)
    url = named;
    remote = Object.keys(remotes?.fetch ?? {}).find((n) => sameRepo(slug(remotes!.fetch[n]!), slug(named)));
    if (!remote) fresh = true;
  }
  else if (named !== undefined) { refs = pos; remote = remotes ? pushRemote(remotes) : undefined; }
  else remote = remotes ? pushRemote(remotes) : undefined;
  const set = await bySettings(dir, url === undefined ? remote : undefined, conf), follow = said.follow ?? set.follow;
  if (!refs.length && !wide.length) ({ refs, wide } = set);
  // A remote the line gave an address. Where its name leads by then depends on what the repository holds for it:
  // `git remote add` fails for a name that is there (the push goes where the disk says), `set-url` leaves a push address
  // of its own in place, `set-url --push` leaves the others of several. Where the disk does not settle it (no
  // repository read here among them), the place is not read.
  // A `set-url` the push may run without (not joined to it by `&&`) may not have run: the remote then leads where the
  // disk says, which counts too (`also`); where the line gave the name an address before as well, the place is not read.
  const given = remote !== undefined && url === undefined ? added?.get(remote) : undefined;
  let lost = rewired, folder = false, apart = false;
  const also: string[] = [];
  if (url !== undefined && rewrites) lost = true;
  if (given && !lost) {
    const push = remotes?.push[remote!] ?? [], fetch = remotes?.fetch[remote!];
    const has = push.length > 0 || fetch !== undefined;
    const leads = !remotes ? null
      : given.how === "add" ? (has ? undefined : given.url)
      : given.how === "url" ? (!has || (push.length === 1 && push[0] === fetch) ? given.url : null)
      : push.length <= 1 ? given.url : null;
    const unsure = given.how !== "add" && !given.sure, was = push[0] ?? fetch;
    if (leads === null || (unsure && given.again) || (leads !== undefined && rewrites)) lost = true;
    else if (leads !== undefined) {
      if (unsure && was !== undefined && was !== leads && !LOCAL_PLACE.test(was)) also.push(was);
      if (LOCAL_PLACE.test(leads)) { if (!also.length) return there; folder = true; }
      url = leads;
      // (The remote-tracking refs under the name are of the address it is fetched from: of the same repository, or of another.)
      if (folder || !sameRepo(slug(leads), slug(fetch ?? was ?? ""))) fresh = true;
    }
  }
  // (A remote the repository's settings picked that is no remote's name is an address to git.)
  if (url === undefined && remote && remotes) {
    url = remotes.push[remote]?.[0] ?? remotes.fetch[remote] ?? (ADDRESS.test(remote) ? remote : undefined);
    also.push(...(remotes.push[remote] ?? []).slice(1).filter((u) => !LOCAL_PLACE.test(u)));
    const from = remotes.fetch[remote];
    apart = (remotes.push[remote] ?? []).some((u) => u !== from && !sameRepo(slug(u), slug(from ?? "")));
  }
  // (One they picked that is neither is a folder of this machine only when it is written as one: `.`, as a branch that
  // follows a local one has it, `..`, or a path that starts with `/`, `./` or `../`. Any other is a place the rules do
  // not read: a name a url rewrite makes an address of, or one of a file under .git/remotes or .git/branches, which
  // holds an address. It is taken as public.)
  if (!lost && remote && remotes && url === undefined && named === undefined && PICKED_FOLDER.test(remote) && remote === (remotes.branchPushRemote || remotes.pushDefault || remotes.branchRemote)) return there;
  if (lost) return { repo: null, also: [], remotes, refs, wide, follow, fresh: true, ...(del ? { del: true as const } : {}) };
  return { repo: url && !folder ? slug(url) : null, ...(folder ? { local: true as const } : {}), also: also.map((u) => (ADDRESS.test(u) ? slug(u) : null)), ...(fresh ? {} : { remote }), remotes, refs, wide, follow, ...(del ? { del: true as const } : {}), ...(fresh ? { fresh: true as const } : {}), ...(apart ? { apart: true as const } : {}) };
}
// ---- what is in it ----

type Budget = { left: number; cut: boolean };
type Read = { units: Unit[]; unread: string[] };

// The file a diff's `diff --git a/F b/F` line names: both sides are one name, as renames are off. (The one place that names
// a file with no lines to show: an empty one, a binary one, a change of mode.)
// (`diff --cc F` is a merge's. A name with a quote, a backslash or a control character in it stands quoted, as in C.)
const ESCAPED: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
const headed = (line: string) => { const cc = line.startsWith("diff --cc "), n = line.slice(cc ? 10 : 11 + (line.length - 10) / 2), f = n.startsWith('"') ? n.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, c: string) => (c.length > 1 ? String.fromCharCode(parseInt(c, 8)) : ESCAPED[c] ?? c)) : n; return cc ? f : f.replace(/^b\//, ""); };
// The added lines of a diff, each run with the line it starts at, and the names of the files it touches.
// A merge's diff has a column of marks for each parent: a line it adds is one none of them has.
// `unshown`: the files it says differ and shows no lines of.
type Unshown = { file: string; where: string; was: string[]; now: string };
function diffUnits(d: string, label: string, units: Unit[], unshown: Unshown[], base?: Base) {
  let file = "", ids = ["", ""], at = 0, plus = "", buf: string[] = [], first = 0;
  const names: string[] = [];
  const flush = () => { if (buf.length && file) units.push({ where: `${label}:${file}`, first, text: buf.join("\n") }); buf = []; };
  for (const line of d.split("\n")) {
    if (/^diff --(git|cc) /.test(line)) { flush(); names.push((file = headed(line))); plus = ""; continue; }
    if (!plus && line.startsWith("index ")) { ids = line.slice(6).split(" ")[0]!.split(".."); continue; }
    if (!plus && line.startsWith("Binary files ")) { unshown.push({ file, where: `${label}:${file}`, was: ids[0]!.split(","), now: ids[1]! }); continue; }
    if (line.startsWith("@@")) { flush(); const m = /^@(@+) .*?\+(\d+)/.exec(line); at = m ? Number(m[2]) : 1; plus = "+".repeat(m ? m[1]!.length : 1); continue; }
    if (!plus || !line || line.startsWith("\\") || line.slice(0, plus.length).includes("-")) continue;
    if (line.startsWith(plus)) { if (!buf.length) first = at; buf.push(line.slice(plus.length)); } else flush();
    at++;
  }
  flush();
  if (names.length) units.push({ where: `${label} file names`, first: 1, text: [...new Set(names)].join("\n"), known: base?.file });
}

// The text of a file git calls binary: one a .gitattributes marks so (`-diff`, `binary`), or UTF-16, by its mark or by the
// zero that is every second byte of plain words in it. Null for what is no text (a picture, a program).
function textIn(b: Uint8Array): Maybe {
  if (!b.subarray(0, 8_000).includes(0)) return new TextDecoder().decode(b);
  const head = b.subarray(0, 1_000), zeros = [0, 0];
  head.forEach((x, i) => { if (!x) zeros[i % 2]!++; });
  const most = head.length * 0.35, few = head.length * 0.02;
  if ((b[0] === 0xff && b[1] === 0xfe) || (zeros[1]! > most && zeros[0]! <= few)) return new TextDecoder("utf-16le").decode(b);
  if ((b[0] === 0xfe && b[1] === 0xff) || (zeros[0]! > most && zeros[1]! <= few)) return new TextDecoder("utf-16be").decode(b);
  return null;
}
// What the files a diff shows no lines of say that they did not say before. One that is no text has its name read only.
// `disk`: the folder their new text is in, where it is no commit's yet.
async function unshownUnits(dir: string, all: Unshown[], budget: Budget, disk?: string): Promise<Read> {
  const units: Unit[] = [], unread: string[] = [];
  const files = all.filter((f) => /[1-9a-f]/.test(f.now)); // (all zeros: it is deleted)
  if (!files.length) return { units, unread };
  const missed = (what: string, r: { code: number; err: string }) => { if (!notRepo(r)) unread.push(`git push: ${why(what, r)}`); };
  const sizes = new Map<string, number>();
  const ids = [...new Set(files.flatMap((f) => [...f.was, ...(disk === undefined ? [f.now] : [])]))].filter((x) => /[1-9a-f]/.test(x));
  if (ids.length) {
    const r = await git(dir, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], { input: ids.join("\n") + "\n", read: true, timeout: LOG_MS });
    if (r.code !== 0) missed("reading the files a diff does not show", r);
    for (const l of r.out.split("\n")) { const [id, n] = l.split(" "); if (id && /^\d+$/.test(n ?? "")) sizes.set(id, Number(n)); }
  }
  const large: string[] = [];
  let set: Unshown[] = [], sum = 0;
  const flush = async () => {
    const texts = new Map<string, Maybe>(), ids = [...new Set(set.flatMap((f) => [...f.was, f.now]))].filter((x) => (sizes.get(x) ?? Infinity) <= UNIT_MAX);
    if (ids.length) {
      const r = await git(dir, ["cat-file", "--batch"], { input: ids.join("\n") + "\n", raw: true, read: true, timeout: LOG_MS }), b = r.bytes ?? new Uint8Array();
      if (r.code !== 0) missed("reading the files a diff does not show", r);
      // (Each is a line with its id, kind and size, then its bytes and a line end.)
      for (let at = 0; at < b.length; ) {
        const nl = b.indexOf(10, at);
        if (nl < 0) break;
        const [id, , n] = new TextDecoder().decode(b.subarray(at, nl)).split(" ");
        const end = nl + 1 + Number(n);
        if (!(end <= b.length)) break;
        texts.set(id!, textIn(b.subarray(nl + 1, end)));
        at = end + 1;
      }
    }
    for (const f of set) {
      const now = disk !== undefined ? await readFile(resolve(disk, f.file)).then(textIn, () => undefined) : texts.get(f.now);
      if (now === undefined) unread.push(`${f.where} could not be read`);
      if (!now) continue;
      const old = new Set(f.was.flatMap((x) => texts.get(x)?.split("\n") ?? []));
      const text = now.split("\n").map((l) => (old.has(l) ? "" : l)).join("\n");
      if (text.trim()) units.push({ where: f.where, first: 1, text });
      budget.left -= now.length;
      if (budget.left <= 0) { budget.cut = true; break; }
    }
    set = []; sum = 0;
  };
  for (const f of files) {
    if (budget.cut) break;
    const size = disk !== undefined ? await stat(resolve(disk, f.file)).then((s) => s.size, () => 0) : sizes.get(f.now) ?? 0;
    if (size > UNIT_MAX) { large.push(f.file); continue; }
    if (sum + size > BLOBS) await flush();
    set.push(f); sum += size + f.was.reduce((n, x) => n + Math.min(UNIT_MAX, sizes.get(x) ?? 0), 0);
  }
  if (set.length && !budget.cut) await flush();
  // (A large one is not read. It is text by all that is known when an attribute hides its lines, not its content.)
  if (large.length) {
    const r = await git(dir, ["check-attr", "--stdin", "-z", "diff"], { input: large.join("\0") + "\0", read: true, timeout: 10_000 }), l = r.out.split("\0");
    for (let i = 0; i + 2 < l.length; i += 3) if (l[i + 2] === "unset") unread.push(`${l[i]} is over ${UNIT_MAX / 1_000_000} MB, its lines are not shown by git (.gitattributes), and it was not read`);
  }
  return { units, unread };
}

// A folder that is no repository sends nothing (the push itself fails there): no read of it is missing.
const notRepo = (r: { err: string }) => /not a git repository/i.test(r.err);
// What a failed or cut read of git says.
const why = (what: string, r: { code: number; err: string }) => (r.code === -1 ? `${what} was cut off (timed out)` : `${what} failed${r.err.trim() ? `: ${r.err.trim().split("\n")[0]!.slice(0, 160)}` : ""}`);

// What the line's own commands put on the branches before a push from `dir`: the revisions to read with those the push
// names, the commits copied alone, those whose message is taken (`--branches`: one that is not known), the branch HEAD is
// left on, the refs it makes, what each of them is read by (`starts`, by its bare name: HEAD, or nothing more than
// `revs`), and what is not on the disk to read.
// `open`: whether a repository is known to be public: what comes from one says nothing new.
async function movedInto(dir: string, moves: readonly Move[], t: Sent, open: (repo: Repo | null) => Promise<boolean>): Promise<{ revs: string[]; pick: string[]; says: string[]; on?: string; names: string[]; starts: Map<string, string[]>; unread: string[] }> {
  const revs: string[] = [], pick: string[] = [], took: string[] = [], names: string[] = [], unread: string[] = [], made = new Set<string>(), starts = new Map<string, string[]>(), away: string[] = [], shown: string[] = [];
  let on: string | undefined;
  const common = (d: string) => { try { return locate(d)?.common; } catch { return undefined; } }; // (not there, or not ours to read)
  const here = common(dir);
  const sha = async (r: string) => { const g = await git(dir, ["rev-parse", "--verify", "-q", "--end-of-options", r.startsWith(":/") ? r : `${r}^{commit}`], { mode: "plain", read: true, timeout: 10_000 }); return g.code === 0 ? g.out.trim() : ""; };
  const bare = (n: string) => n.replace(/^refs\/(heads|tags)\//, "");
  for (const m of moves) {
    if (m.dir && m.dir !== dir && common(m.dir) !== here) continue;
    const lost = () => unread.push(`${m.said}: ${m.says ? "a commit it takes the message of" : "the commits it brings"} could not be read`);
    if (m.from !== undefined) {
      // What comes from the place the push goes to is there already.
      const from = m.from || t.remotes?.branchRemote || "origin";
      const theirs = from !== "--all" && !t.fresh && (from === t.remote || (!!t.repo && sameRepo(slug(t.remotes?.fetch[from] ?? from), t.repo)));
      if (from === ".") { const up = await sha("@{upstream}"); if (up) revs.push(up); }
      else if (!theirs) {
        // (An address the line gives a remote, or one a url rewrite may turn, is not where the disk says.)
        const all = from === "--all" ? Object.keys(t.remotes?.fetch ?? {}).filter((n) => n !== t.remote) : [from];
        const at = (n: string) => { const u = t.given?.has(n) ? undefined : t.remotes?.fetch[n] ?? (t.remotes && !t.remotes.rewrites ? n : undefined); return u && ADDRESS.test(u) ? slug(u) : null; };
        const known = !t.rewired && (m.from !== "" || !on) && all.length > 0 && (await Promise.all(all.map((n) => open(at(n))))).every(Boolean);
        if (known || m.fetches) (known ? shown : away).push(...all.map((n) => `${n}/`), "FETCH_HEAD", ...(m.names ?? []).map(bare));
        else lost();
      }
    }
    for (const r of [...(m.revs ?? []), ...(m.pick ?? []), ...(m.says ?? [])]) {
      const says = !!m.says?.includes(r);
      if (says ? /[$`]/.test(r) : /[$`*\s(]/.test(r)) { (says ? took : revs).push("--branches"); continue; }
      const name = r === "-" ? "@{-1}" : r;
      const of = (l: string[]) => l.some((a) => (a.endsWith("/") ? name.replace(/^refs\/remotes\//, "").startsWith(a) : bare(name) === a));
      if (of(away)) { lost(); continue; }
      if (of(shown)) continue;
      if (m.pick?.includes(r)) {
        // (A range of what the disk has: git names its two ends.)
        const g = await git(dir, ["rev-parse", "-q", "--revs-only", "--end-of-options", name], { mode: "plain", read: true, timeout: 10_000 });
        if (g.code === 0 && g.out.trim()) pick.push(name); else if (!made.has(bare(name))) lost();
        continue;
      }
      // (`:/text` is the newest commit that says so: one a fetch may have brought, or one the line made and that is read.)
      const newest = says && name.startsWith(":/");
      if (newest && away.length) { lost(); continue; }
      const at = await sha(name);
      if (!at && newest && moves.slice(0, moves.indexOf(m)).some((x) => x.says)) continue;
      if (at) { (says ? took : revs).push(at); continue; }
      if (made.has(bare(name))) continue; // (made by the line, from a revision read here)
      if (m.path) {
        // A file's name, or a branch only a remote has, which git makes here.
        const l = existsSync(resolve(m.dir ?? dir, name)) ? null : await git(dir, ["for-each-ref", "--format=%(objectname)", `refs/remotes/*/${name}`], { mode: "plain", read: true, timeout: 10_000 });
        const tips = l?.out.split("\n").filter(Boolean) ?? [];
        revs.push(...tips);
        if (tips.length) starts.set(bare(name), []);
        if (!l || tips.length) continue;
        if ((await git(dir, ["ls-files", "--", name], { mode: "plain", read: true, timeout: 10_000 })).out.trim()) continue;
      }
      lost();
    }
    for (const r of m.maybe ?? []) { const at = await sha(r); if (at) revs.push(at); }
    for (const n of m.names ?? []) { made.add(bare(n)); names.push(n.startsWith("refs/") ? n : `refs/${m.said.startsWith("git tag") ? "tags" : "heads"}/${n}`); }
    // (One a fetch makes from a place not known to be public is not read.)
    for (const n of (m.names ?? []).map(bare)) {
      if (m.from !== undefined && away.includes(n)) starts.delete(n);
      else starts.set(n, [...starts.get(n) ?? [], ...(m.from === undefined && !m.revs?.length ? ["HEAD"] : [])]);
    }
    if (m.on && m.on !== "-") on = m.on;
  }
  return { revs, pick, says: took, ...(on ? { on } : {}), names, starts, unread };
}

// The commits a push would send: those the remote's tracking refs lack, from the revisions it names.
async function pushUnits(dir: string, t: Sent, budget: Budget, base: Base, moves: readonly Move[], open: (repo: Repo | null) => Promise<boolean>): Promise<Read> {
  // A delete sends no commit and no text: the name goes away.
  if (t.del) return { units: [], unread: [] };
  const revs: string[] = [...t.wide];
  // Where the refs of a wide push are, up to its first wildcard.
  const under: string[] = t.wide.map((w) => (w === "--tags" ? "refs/tags/" : w === "--branches" ? "refs/heads/" : "refs/"));
  const names: string[] = [];
  let deletes = 0;
  for (const r of t.refs) {
    const [from, to] = r.replace(/^\+/, "").split(":") as [string, string | undefined];
    if (!from && to) { deletes++; continue; }
    if (!from) { revs.push("--branches"); continue; } // (`:`, each branch the other side has too: which, is not known here)
    if (from.startsWith("^")) continue; // (what a wildcard leaves out: read all the same)
    if (/^refs\/[^$`{}\s(]*\*/.test(from)) { revs.push(`--glob=${from}`); under.push(from.slice(0, from.indexOf("*"))); continue; }
    // A name the line cannot know (a variable or a substitution as the source) is every branch.
    const unknown = (n: string | undefined) => !!n && /[$`{}*\s(]/.test(n);
    // (A name goes out as the destination's: `HEAD:x` sends x, not the branch HEAD is.)
    for (const n of [to || from]) if (n && !n.startsWith("-") && !unknown(n)) names.push(n.replace(/^refs\/(heads|tags)\//, ""));
    if (unknown(from)) { if (!revs.includes("--branches")) revs.push("--branches"); }
    else if (!from.startsWith("-")) revs.push(from);
  }
  if (!revs.length && deletes && deletes === t.refs.length) return { units: [], unread: [] };
  if (!revs.length) revs.push("HEAD");
  const moved = await movedInto(dir, moves, t, open);
  // (A branch or a tag the line makes is not there to read yet: it is read by what it starts from.)
  for (const r of [...revs]) {
    const from = moved.starts.get(r.replace(/^refs\/(heads|tags)\//, ""));
    if (from && (await git(dir, ["rev-parse", "--verify", "-q", "--end-of-options", r], { mode: "plain", read: true, timeout: 10_000 })).code === 1) revs.splice(revs.indexOf(r), 1);
    if (from) revs.push(...from);
  }
  revs.push(...moved.revs);
  const units: Unit[] = [], unread: string[] = [...moved.unread];
  // The branch and tag names it sends (HEAD is the branch it is on).
  if (moved.on && ((!names.length && !under.length) || names.includes("HEAD"))) names.push(moved.on);
  else if ((!names.length && !under.length) || names.includes("HEAD")) {
    const b = await git(dir, ["branch", "--show-current"], { mode: "plain", read: true, timeout: 10_000 });
    if (b.code === 0 && b.out.trim()) names.push(b.out.trim());
  }
  // The refs of a wide push, and the tags that go with a push: their names, but for a branch the other side has, and what
  // an annotated tag says of its own.
  const tags: Unit[] = [], bare = (n: string) => n.replace(/^refs\/(heads|tags)\//, "");
  const refs = async (pats: string[], takes: (ref: string) => boolean, named: boolean) => {
    const g = await git(dir, ["for-each-ref", "--format=%(refname)%00%(if:equals=tag)%(objecttype)%(then)%(contents)%(end)%00", ...pats], { mode: "plain", read: true, timeout: 10_000 });
    if (g.code !== 0) { if (!notRepo(g)) unread.push(`git push: ${why("reading the branches and tags", g)}`); return; }
    const l = g.out.split("\0");
    for (let i = 0; i + 1 < l.length; i += 2) {
      const ref = l[i]!.trim(), text = l[i + 1]!;
      if (!takes(ref) || (!named && !text)) continue;
      if (named && !ref.startsWith("refs/remotes/") && !(ref.startsWith("refs/heads/") && (await base.branch(bare(ref))))) names.push(bare(ref));
      if (text.trim()) { tags.push({ where: `tag ${bare(ref)} message`, first: 1, text }); budget.left -= text.length; }
    }
  };
  const own = names.filter((n) => n !== "HEAD").map((n) => `refs/tags/${n}`);
  if (own.length) await refs(own, () => true, false);
  if (under.length) await refs([...new Set(under.map((u) => u.slice(0, u.lastIndexOf("/") + 1)))], (ref) => under.some((u) => ref.startsWith(u)), true);
  if (t.follow) await refs([...(revs.some((r) => r.startsWith("-")) ? [] : revs.map((r) => `--merged=${r}`)), "refs/tags/"], () => true, false);
  for (const n of moved.names) if (under.some((u) => n.startsWith(u)) || (t.follow && n.startsWith("refs/tags/"))) names.push(bare(n));
  if (t.follow) names.push(...tags.map((u) => u.where.slice(4, -8)));
  const shown = [...new Set(names.filter((n) => n !== "HEAD"))];
  if (shown.length) units.push({ where: "git push branch names", first: 1, text: shown.join("\n"), known: base.branch });
  const unshown: Unshown[] = [];
  const log = ["-c", "core.quotePath=false", "log", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", "--full-index", "-p", "-U0", "--format=%x00H%h%x00%B%x00P%an <%ae>%n%cn <%ce>%x00D"];
  let hash = "", stage: "head" | "message" | "people" | "diff" = "head";
  // (A merge is read for what its parents do not hold: a conflict's resolution. A commit that is copied is sent alone, not
  // with those before it, and a merge copied is what it changes against its first parent.)
  const has = t.fresh ? [] : ["--not", t.remote ? `--remotes=${t.remote}` : "--remotes"];
  // (A commit whose message a new one takes says only that: the message, and who wrote it.)
  for (const c of moved.says) {
    const r = await git(dir, ["log", ...(c === "--branches" ? [] : ["-1"]), "--no-color", "--format=%h%x00%B%n%an <%ae>%x00", c, ...has, "--"], { read: true, timeout: 10_000 });
    if (r.code !== 0) { unread.push(`git commit: ${why("reading the message it takes", r)}`); continue; }
    const l = r.out.split("\0");
    for (let i = 0; i + 1 < l.length; i += 2) { units.push({ where: `commit ${l[i]!.trim()} message`, first: 1, text: l[i + 1]! }); budget.left -= l[i + 1]!.length; }
  }
  for (const args of [...(revs.length ? [["--cc", ...revs, ...has]] : []), ...(moved.pick.length ? [["--no-walk", "--diff-merges=first-parent", ...moved.pick]] : [])]) {
    if (budget.cut) break;
    stage = "head";
    const r = await gitEach(dir, [...log, ...args, "--"], { read: true, timeout: LOG_MS }, (entries) => {
      for (const e of entries) {
        if (stage === "head") { if (e.startsWith("H")) { hash = e.slice(1); stage = "message"; } continue; }
        if (stage === "message") { units.push({ where: `commit ${hash} message`, first: 1, text: e }); budget.left -= e.length; stage = "people"; continue; }
        if (stage === "people") { units.push({ where: `commit ${hash} author and committer`, first: 1, text: e.slice(1) }); stage = "diff"; continue; }
        // (The diff of a commit runs to the next commit's header.)
        if (e.startsWith("D")) { diffUnits(e.slice(1), `commit ${hash}`, units, unshown, base); budget.left -= e.length; stage = "head"; }
        if (budget.left <= 0) { budget.cut = true; return false; }
      }
      return true;
    });
    if (r.code !== 0 && !r.stopped && !notRepo(r)) unread.push(`git push: ${why("reading the commits", r)}`);
  }
  if (!budget.cut) { const r = await unshownUnits(dir, unshown, budget); units.push(...r.units); unread.push(...r.unread); }
  if (budget.cut) unread.push(`git push: the commits past the first ${Math.round(READ_MAX / 1_000_000)} MB of text were not read`);
  units.push(...tags);
  return { units, unread };
}

// What the repository a push goes to already has, by the remote-tracking refs the clone holds: its branch names and the
// files of the branches this push goes to (or the remote's default). A name it has says nothing new.
type Base = { branch(name: string): Promise<boolean>; file(path: string): Promise<boolean> };
function baseOf(dir: string, t: Sent): Base {
  const remote = t.remote;
  let heads: Promise<Set<string>> | undefined, tree: Promise<Set<string>> | undefined;
  const branches = () => (heads ??= (async () => {
    if (!remote) return new Set<string>();
    const r = await git(dir, ["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/`], { mode: "plain", read: true, timeout: 10_000 });
    return new Set(r.code === 0 ? r.out.split("\n").filter(Boolean).map((x) => x.slice(`refs/remotes/${remote}/`.length)) : []);
  })());
  const files = () => (tree ??= (async () => {
    const all = new Set<string>();
    const have = await branches();
    const pushed = t.refs.flatMap((r) => { const [from, to] = r.replace(/^\+/, "").split(":"); return [to ?? from ?? ""].map((x) => x.replace(/^refs\/heads\//, "")); });
    const base = [...new Set([...pushed, "HEAD", "main", "master"])].filter((n) => n && have.has(n)).slice(0, 3);
    for (const n of base) {
      const r = await git(dir, ["ls-tree", "-r", "--name-only", "--full-tree", `refs/remotes/${remote}/${n}`], { mode: "plain", read: true, timeout: 20_000 });
      if (r.code === 0) for (const f of r.out.split("\n")) if (f) all.add(f);
    }
    return all;
  })());
  return { branch: async (n) => (await branches()).has(n.trim()), file: async (n) => (await files()).has(n.trim()) };
}

// What the commit a line makes will hold: the index and the working tree against HEAD (and the files not yet tracked
// when the line adds).
async function treeUnits(dir: string, { adds, wrote, moved }: Tree, budget: Budget, there?: Base): Promise<Read> {
  const units: Unit[] = [], unread: string[] = [];
  const unshown: Unshown[] = [];
  const base = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-textconv", "--no-ext-diff", "--no-renames", "--full-index", "-U0"];
  let text = "";
  const take = (e: string[]) => { text += e.join("\0"); return text.length < budget.left; };
  let r = await gitEach(dir, [...base, "HEAD", "--"], { read: true, timeout: LOG_MS }, take);
  if (r.code === 128) { text = ""; r = await gitEach(dir, [...base, "--cached", "--"], { read: true, timeout: LOG_MS }, take); }
  if (r.code !== 0 && !r.stopped && !notRepo(r)) unread.push(`the commit made on this line: ${why("reading its changes", r)}`);
  if (r.stopped) { budget.cut = true; unread.push("the commit made on this line: its changes past the limit were not read"); }
  budget.left -= text.length;
  diffUnits(text, "working tree", units, unshown, there);
  if (unshown.length && !budget.cut) { const r = await unshownUnits(dir, unshown, budget, locate(dir)?.top ?? dir); units.push(...r.units); unread.push(...r.unread); }
  // A file the line writes is not on the disk as it will be: it is read from what writes it.
  const made: string[] = [], taken = new Set<string>();
  for (const f of wrote) {
    if (taken.has(f.path)) continue;
    const name = relative(dir, f.path), ask = (...a: string[]) => git(dir, a, { read: true, timeout: 10_000 });
    if (/(^|\/)\.git(\/|$)/.test(name)) continue;
    const l = await ask("--literal-pathspecs", "ls-files", "-z", "--", name);
    if (l.code !== 0) continue; // (outside the repository)
    if (!l.out && (f.tracked || (!f.forced && (await ask("check-ignore", "-q", "--", name)).code === 0))) continue;
    taken.add(f.path);
    if (!l.out) made.push(name);
    // (What a program writes is not known here, and is no reason to hold: a log beside the work is the usual case.)
    if (f.text !== null) {
      // (A line the file has in HEAD is not added. Where the line moves HEAD first, only what it left of the file counts so.)
      const old = new Set(l.out ? (await ask("cat-file", "-p", `HEAD:./${name}`)).out.split("\n") : []);
      let at = 0;
      const text = f.text.split("\n").map((x) => ((at += x.length + 1), old.has(x) && (!moved || at <= f.had) ? "" : x)).join("\n");
      units.push({ where: `working tree:${name}`, first: 1, text }); budget.left -= f.text.length;
    }
  }
  if (made.length) units.push({ where: "working tree new file names", first: 1, text: made.join("\n"), known: there?.file });
  if (adds.length) {
    const listed = new Set<string>();
    for (const what of new Map(adds.map((a) => [a.join("\0"), a])).values()) {
      const l = await git(dir, ["ls-files", "--others", "-z", ...what], { mode: "plain", read: true, timeout: 10_000 });
      if (l.code === 0) for (const f of l.out.split("\0")) { if (f) listed.add(f); }
      else if (!notRepo(l)) unread.push(`the commit made on this line: ${why("listing the new files", l)}`);
    }
    if (listed.size) {
      const files = [...listed];
      if (files.length > TREE_FILES) unread.push(`the commit made on this line: ${files.length - TREE_FILES} new files past the first ${TREE_FILES} were not read`);
      const names: string[] = [];
      for (const f of files.slice(0, TREE_FILES)) {
        names.push(f);
        const raw = await readFile(resolve(dir, f)).catch(() => null);
        if (!raw || raw.length > FILE_MAX) { unread.push(`new file ${f} could not be read`); continue; }
        const body = textIn(raw);
        if (body === null) continue;
        units.push({ where: `working tree:${f}`, first: 1, text: body });
        budget.left -= body.length;
      }
      if (names.length) units.push({ where: "working tree new file names", first: 1, text: names.join("\n"), known: there?.file });
    }
  }
  return { units, unread };
}

async function textOf(path: string): Promise<Maybe> {
  if (!path) return null;
  try { const t = await readFile(path, "utf8"); return t.length <= FILE_MAX ? t : null; } catch { return null; }
}

// The repository a gh write goes to, as gh picks it: the address of a pull request or an issue, -R, GH_REPO, then the
// remotes of the folder. Null where it is not known, and for a gist.
async function ghRepo(a: Extract<Act, { is: "gh" }>): Promise<Repo | null> {
  const { send } = a;
  const base = async () => { if (a.repo) return slug(a.repo, a.host); const r = await remotesAt(a.dir); return r ? ghBase(r, a.host) : null; };
  if (send.group === "gist") return null;
  if (send.group === "repo" && send.verb === "create") return slug(send.pos[0] ?? "", a.host);
  const at = send.group === "pr" || send.group === "issue" ? send.pos.map((p) => /^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/(?:pull|issues)\/\d+/i.exec(p)?.[1]).find(Boolean) : undefined;
  const named = at ?? valuesOf(send.opts, ["-R", "--repo"])[0];
  if (named) return slug(named, a.host);
  if (send.spec?.repo && send.pos[0] && slug(send.pos[0])) return slug(send.pos[0], a.host);
  if (send.group === "api") {
    const m = /^\/?repos\/([^/{]+)\/([^/{]+)/.exec(send.pos[0] ?? "");
    if (m) return slug(`${m[1]}/${m[2]}`, valuesOf(send.opts, ["--hostname"])[0]?.toLowerCase() ?? a.host);
    return /^\/?repos\/\{owner\}/.test(send.pos[0] ?? "") ? base() : null;
  }
  return base();
}
// Whether a gh write makes a repository public: a new one, or one that is there.
const opens = (s: GhSend): boolean =>
  s.group === "repo" ? (s.verb === "create" ? s.opts.some((o) => o.flag === "--public") : valuesOf(s.opts, ["--visibility"]).some((v) => v.toLowerCase() === "public"))
  : s.group === "api" && /^\/?repos\//.test(s.pos[0] ?? "") && valuesOf(s.opts, FIELDS).some((v) => /^(visibility=public|private=false)$/i.test(v));

// What a gh write publishes, as text with its place.
async function ghUnits(a: Extract<Act, { is: "gh" }>): Promise<Read> {
  const { send } = a;
  const where = `gh ${send.group}${send.verb ? ` ${send.verb}` : ""}`;
  const units: Unit[] = [], unread: string[] = [];
  const add = (w: string, text: string) => units.push({ where: w, first: 1, text });
  const given = async (f: string) => { const path = place(a.dir, f), made = a.written.get(path); return f === "-" ? (a.doc ?? await a.feed()) : made !== undefined ? made : await textOf(path); };
  const file = async (f: string, w: string) => {
    const text = await given(f);
    if (text !== null) add(f === "-" ? `${w} body` : f, text);
    else unread.push(`${w}: ${f === "-" ? "the text it is given on the standard input" : f} could not be read${a.written.get(place(a.dir, f)) === null ? " (an earlier command of the line writes it)" : ""}`);
  };
  if (a.part.dyn?.length) add(where, a.part.text);
  const made = () => { for (const m of a.made) if (m.text !== null) add(m.where, m.text); else unread.push(`${m.where}: ${m.why}`); };
  if (send.group === "api") {
    const method = valuesOf(send.opts, ["-X", "--method"])[0]?.toUpperCase();
    const fields = send.opts.filter((o) => FIELDS.includes(o.flag));
    const input = valuesOf(send.opts, ["--input"])[0];
    if ((method ?? (fields.length || input ? "POST" : "GET")) === "GET") return { units: [], unread: [] };
    // (A GraphQL call whose whole query is known and changes nothing is a read, whatever its other fields hold.)
    if (send.pos.join(" ") === "graphql" && !input && fields.every((f) => /^[\w[\]]+=/.test(f.value))) {
      const query = fields.filter((f) => f.value.startsWith("query="));
      const texts = (await Promise.all(query.map(async (f) => [f.flag !== "-f" && f.flag !== "--raw-field" && f.value[6] === "@" ? await given(f.value.slice(7)) : f.value, ...a.made.filter((m) => m.of === f.value).map((m) => m.text)]))).flat();
      if (query.length && texts.every((x) => x !== null && !/\bmutation\b/i.test(x))) return { units: [], unread: [] };
    }
    for (const f of fields) {
      const eq = f.value.indexOf("=");
      const key = eq > 0 ? f.value.slice(0, eq) : f.value, val = eq > 0 ? f.value.slice(eq + 1) : "";
      if (["-F", "--field"].includes(f.flag) && val.startsWith("@")) await file(val.slice(1), `${where} ${key}`);
      else add(`${where} ${key}`, val);
    }
    if (input) await file(input, `${where} input`);
    made();
    return { units, unread };
  }
  const spec = send.spec!;
  made();
  for (const [k, names] of [["title", spec.title], ["body", spec.body]] as const) for (const v of valuesOf(send.opts, names)) if (v !== "$(...)") add(`${where} ${k}`, v);
  for (const f of valuesOf(send.opts, spec.file)) await file(f, where);
  if (spec.tag && send.pos[0]) add(`${where} tag`, send.pos[0]);
  if (spec.files) for (const f of send.pos) { await file(f, `${where} file`); if (f !== "-") add(`${where} file name`, basename(f)); }
  return { units, unread };
}

// ---- reading, on the loop without holding it ----

// A text in slices (at line ends where it has them), so that no one regular expression runs over a whole commit.
const CARRY = 256;
function* slices(text: string, first: number): Generator<{ first: number; text: string }> {
  let at = 0, line = first, tail = "";
  while (at < text.length) {
    let end = Math.min(text.length, at + SLICE);
    if (end < text.length) { const nl = text.lastIndexOf("\n", end - 1); if (nl > at) end = nl + 1; }
    const part = text.slice(at, end);
    // A line cut by the slice goes on in the next one: its last characters come with it, so a word the cut fell in is whole.
    yield { first: line, text: tail + part };
    tail = part.endsWith("\n") ? "" : part.slice(-CARRY);
    for (let i = part.indexOf("\n"); i >= 0; i = part.indexOf("\n", i + 1)) line++;
    at = end;
  }
}

async function scan(find: (u: readonly Unit[]) => Finding[], units: Unit[], unread: string[]): Promise<Finding[]> {
  const out: Finding[] = [], seen = new Set<string>();
  let t = performance.now();
  for (const u of units) {
    let text = u.text;
    if (text.length > UNIT_MAX) { unread.push(`${u.where}: ${text.length - UNIT_MAX} characters past the first ${UNIT_MAX / 1_000_000} MB were not read`); text = text.slice(0, UNIT_MAX); }
    for (const s of slices(text, u.first)) {
      for (const f of timed(() => `reading ${u.where} for private words`, () => find([{ where: u.where, first: s.first, text: s.text }]))) {
        if (u.known) f.known = u.known;
        const key = `${f.kind}\0${f.word}\0${f.where}\0${f.line}`;
        if (!seen.has(key)) { seen.add(key); out.push(f); }
      }
      if (performance.now() - t > 8) { await new Promise<void>((done) => setImmediate(done)); t = performance.now(); }
    }
  }
  return out;
}

// ---- what the world says ----

type Kept = { at: number; v: Visibility };
const seen = new Map<string, Kept>();
const PUBLIC_MS = 600_000, UNSURE_MS = 30_000;
type Ran = { out: string; err: string; code: number };
// A program run with an end: at `ms` its whole process group is killed and nothing waits for its pipes (a helper that
// the program started would hold them open long after it).
export const bounded = async (argv: string[], env: Record<string, string | undefined>, ms: number): Promise<Ran> => {
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(argv, { cwd: "/", env: env as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (e) {
    return { out: "", err: (e as Error).message, code: -2 };
  }
  const done = outputOf(p).then(({ out, err, code }): Ran => ({ out, err, code: p.signalCode ? -1 : code }));
  const settled = done.catch((e): Ran => ({ out: "", err: String(e), code: -2 }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<Ran>((res) => {
    timer = setTimeout(() => {
      try { process.kill(-p.pid, "SIGKILL"); } catch { try { p.kill("SIGKILL"); } catch { /* gone */ } }
      res({ out: "", err: "timed out", code: -1 });
    }, ms);
  });
  try { return await Promise.race([settled, cut]); } finally { clearTimeout(timer); }
};

// Asked of the remote: `gh repo view` for what it says (a repository gh cannot see is asked of git, anonymously).
export async function askVisibility(repo: Repo): Promise<Visibility> {
  const name = `${repo.host}/${repo.path.join("/")}`;
  const hit = seen.get(name);
  if (hit && Date.now() - hit.at < (hit.v === "unknown" ? UNSURE_MS : PUBLIC_MS)) return hit.v;
  const v = await ask(repo, name);
  // (Private is not kept: a repository that was not there is one of those, and either may be made public before the next push.)
  if (v === "private") seen.delete(name); else seen.set(name, { at: Date.now(), v });
  return v;
}
export const forgetVisibility = () => seen.clear();

const PROBE_MS = 10_000;
const REFUSED = /repository\b.*\bnot found|Authentication failed|could not read (?:Username|Password)|returned error: 40[14]\b/i;
async function ask(repo: Repo, name: string): Promise<Visibility> {
  const g = await bounded([process.env.KEEL_GH_BIN || "gh", "repo", "view", name, "--json", "visibility", "-q", ".visibility"], gitEnv("/"), PROBE_MS);
  if (g.code === 0) { const v = g.out.trim().toUpperCase(); if (v === "PUBLIC") return "public"; if (v === "PRIVATE" || v === "INTERNAL") return "private"; }
  // Anonymous, with no config of the owner's (a rewrite of the address to ssh would let his key in): what answers is public.
  // (git's own helper holds the connection: the wait on it ends at PROBE_MS whatever the helper does.)
  const url = `https://${repo.host}/${repo.path.join("/")}`;
  const env = { HOME: "/nonexistent", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ASKPASS: "true", SSH_ASKPASS: "true", GCM_INTERACTIVE: "never", GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "5", LC_ALL: "C" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([
    git("/", ["ls-remote", "--exit-code", "-q", url, "HEAD"], { mode: "plain", env, timeout: PROBE_MS }),
    new Promise<{ code: number; err: string }>((res) => { timer = setTimeout(() => res({ code: -1, err: "timed out" }), PROBE_MS + 500); }),
  ]);
  clearTimeout(timer);
  if (r.code === 0 || r.code === 2) return "public";
  // Only a repository that is not there for a stranger, or a sign-in asked for, says private. A rate limit, a server's or
  // a proxy's error and a lost connection say nothing.
  return r.code > 0 && REFUSED.test(r.err) ? "private" : "unknown";
}

// ---- what is private ----

const SHAPED = /[-_.\d]/;
// A name that is no word of ordinary text: it has a mark in it, or a digit, or a capital after its first letter.
const distinct = (n: string) => n.length >= 4 && (SHAPED.test(n) || /[a-z][A-Z]/.test(n));
const NEWEST = 300, MESSAGE_MAX = 20_000;
type Known = { at: number; terms: string[]; folders: Map<string, string[]> };
const machines = new WeakMap<Store, Known>();

// The dictionary's words, where the machine has one: a word of ordinary text is not found inside a longer name.
let dictionary: Promise<Set<string>> | undefined;
const dictionaryWords = () => (dictionary ??= (async () => {
  for (const f of ["/usr/share/dict/words", "/usr/share/dict/american-english"]) {
    try { return new Set((await readFile(f, "utf8")).split("\n").filter((w) => /^[a-z]{5,}$/.test(w))); } catch { /* none here */ }
  }
  return new Set<string>();
})());

// What the owner typed, as against what a session's notices say in a user message: a wait that fired, an agent's report,
// a task notification, a restart note. A message the harness made has its origin; an imported history carries the same
// notices with none, so their shapes are read there: a block is cut out of the message (what follows it, if the owner wrote
// on, is his), and a notice the harness writes whole is dropped whole, only when it has the full shape the harness gives it.
const NOT_SAID = new Set(["harness", "restart", "wait", "subagent", "loop", "goal", "task", "parent", "peer", "channel", "hook", "momentum"]);
const BLOCK = /^\s*<(wait_fired|task-notification|external_input|system-reminder|subagent_result)\b[^>]*>[\s\S]*?<\/\1>/;
const WHOLE = [
  /^\s*Message from the session that started you:\n/,
  /^\s*\[from session "[^"\n]*"[^\]\n]*\]/,
  /^\s*\[(?:harness|momentum)\]/,
  /^\s*Something failed in Keel(?: \(session "[^"\n]*"\))?: [^\n]*\n\nThe debug bundle is /,
  /^\s*You are taking over a session\b[^\n]*\n/,
];
const HEADER = /^\s*An agent you started has reported\.[^\n]*\n+/;
const OPENS = /^\s*<(?:wait_fired|task-notification|external_input|system-reminder|subagent_result)\b/;
// The owner's words in a user message, or null when it holds none.
export function typedText(e: StoredEvent): string | null {
  if (!ownerWords(e) || NOT_SAID.has(e.data.origin)) return null;
  let text = String(e.data.text ?? "");
  if (e.data.origin !== undefined && e.data.origin !== null) return text;
  if (WHOLE.some((r) => r.test(text))) return null;
  text = text.replace(HEADER, "");
  for (let m = BLOCK.exec(text); m; m = BLOCK.exec(text)) text = text.slice(m[0].length);
  // A block that never closes cannot be told from the words after it.
  if (OPENS.test(text)) return null;
  return text.trim() ? text : null;
}

// How many times the owner's sentences were made (a session's are kept until it says something new).
export const learned = { sentences: 0 };
const sayings = new WeakMap<Store, Map<string, { seq: number; sentences: string[] }>>();

// The owner's sentences of the session: his own typed messages, the newest first, read from the root session.
async function ownerSays(store: Store, sessionId: string): Promise<string[]> {
  try {
    let root = store.session(sessionId);
    for (let i = 0; root?.parent_id && i < 32; i++) root = store.session(root.parent_id) ?? undefined;
    if (!root) return [];
    const seq = store.lastSeq(root.id);
    let kept = sayings.get(store);
    if (!kept) sayings.set(store, (kept = new Map()));
    const hit = kept.get(root.id);
    if (hit && hit.seq === seq) return hit.sentences;
    await store.warm(root.id, false);
    const line = store.lineage(root.id);
    const said: string[] = [];
    for (let i = line.length - 1; i >= 0 && said.length < NEWEST; i--) {
      const e = line[i]!;
      if (e.kind !== "user") continue;
      await store.warmBodies(root.id, e.seq, e.seq);
      const t = typedText(e);
      if (t) said.push(t.slice(0, MESSAGE_MAX));
    }
    learned.sentences++;
    const sentences = sentencesOf(said);
    kept.set(root.id, { seq, sentences });
    return sentences;
  } catch {
    return [];
  }
}

// A folder of scratch work (task folders under the cache, the temporary folders): its name is no project's.
const scratch = (w: string) => { const h = homeDir(); return w.startsWith(`${h}/.cache/`) || /^\/(?:tmp|var\/tmp|dev\/shm)\//.test(w); };

// What the owner's machines and folders say, kept a few minutes: the machines of the fleet, the aliases of his ssh
// config, this machine's name, and the folders his sessions work in.
function known(store: Store, now = Date.now()) {
  const kept = machines.get(store);
  if (kept && now - kept.at < 300_000) return kept;
  const terms = new Set<string>();
  const add = (n: string | null | undefined, explicit = true) => { const v = n?.trim(); if (v && !/\s/.test(v) && (explicit ? v.length >= 3 : distinct(v) || v.length >= 5)) terms.add(v); };
  try {
    for (const r of store.db.query<{ name: string; ssh_host: string | null; daemon_url: string | null }, []>("SELECT name, ssh_host, daemon_url FROM fleet_machines").all()) {
      add(r.name); add(r.ssh_host);
      try { const h = r.daemon_url ? new URL(r.daemon_url).hostname : ""; if (h && !/^(localhost|127\.|\[?::1)/.test(h)) add(h); } catch { /* not an address */ }
    }
  } catch { /* no fleet table here */ }
  try { for (const a of sshHosts()) if (!a.includes(".")) add(a, false); } catch { /* no ssh config */ }
  try { add(hostname().split(".")[0], false); } catch { /* none */ }
  const folders = new Map<string, string[]>();
  try {
    for (const r of store.db.query<{ workspace: string }, []>("SELECT DISTINCT workspace FROM sessions WHERE workspace IS NOT NULL AND outside IS NULL").all()) {
      const w = r.workspace;
      if (!w || /\/worktrees\//.test(w) || /\.worktrees\//.test(w) || scratch(w)) continue;
      const n = basename(w);
      if (!distinct(n)) continue;
      const l = folders.get(n.toLowerCase());
      if (l) l.push(w); else folders.set(n.toLowerCase(), [w]);
    }
  } catch { /* no sessions table */ }
  const made = { at: now, terms: [...terms], folders };
  machines.set(store, made);
  return made;
}

// What counts as private for a session, from what Keel knows of the owner.
export function learner(store: Store): Deps["words"] {
  return async (sessionId) => {
    const k = known(store);
    const dict = await dictionaryWords();
    const listed = ((settings().private?.terms as string[] | undefined) ?? []).filter((t) => typeof t === "string" && t.trim());
    const home = homeDir();
    let login = "";
    try { login = userInfo().username; } catch { /* none */ }
    const homes = [home, ...(login ? [`/home/${login}`, `/Users/${login}`] : [])];
    // The owner's own names are public by being his: his login and the owners of his accounts.
    const mine = [...(login ? [login.toLowerCase()] : []), ...accountNames().flatMap((n) => (n.kind === "forge" ? [n.path[0]!] : []))];
    // A folder that is gone is no project of his: its name is nothing to keep.
    const live = new Map<string, string[]>();
    for (const [n, l] of k.folders) { const here = l.filter((w) => existsSync(w)); if (here.length) live.set(n, here); }
    return {
      words: { terms: [...listed, ...k.terms], projects: [...live.keys()], homes, sentences: await ownerSays(store, sessionId), holds: (t) => vault.holdsValue(t), common: (w) => dict.has(w.toLowerCase()) },
      folders: live,
      mine,
    };
  };
}

// ---- the check ----

// Whether the repository the disk shows for a folder is the one a command there finds, though the same line makes one
// the folder would be in (`over`, line-makes.ts). It is when it stands at or under each place the line makes one: an
// init of a repository that is there changes nothing, and a clone or a new checkout into a folder that holds one
// fails. Where the line makes one in a place the words do not say, only a folder that is the top of its repository.
function standing(dir: string, over: Over | undefined): boolean {
  try {
    const w = locate(dir), top = w?.top ?? w?.gitDir;
    if (!top) return false;
    if (over?.any && realDir(dir) !== top) return false;
    return (over?.places ?? []).every((p) => { const r = realDir(p); return top === r || top.startsWith(`${r}/`); });
  } catch { return false; } // (a place that is not there, or not ours to read)
}

// A word of a line that names a .git folder or a file under one (not an address that ends in `.git`).
const GIT_FILES = /(^|[\s"'=\/:])\.git($|[\s"'\/;&|)])/;
// What a call sends to a public place that holds a private word (or could not be read), or null. `deps.visibility`
// says whether a repository is public.
export async function held(command: string, cwd: string, deps: Deps, session: string): Promise<Held | null> {
  if (!/\b(push|gh)\b/.test(command)) return null;
  const { acts, same } = await actsOf(command, cwd, homeDir());
  if (!acts.length) return null;
  const budget: Budget = { left: READ_MAX, cut: false };
  const units: Unit[] = [];
  const said: string[] = [], unread: string[] = [];
  const targets: Repo[] = [];
  let sends = false, pushes = false, firstBase: Base | undefined, rewritten: boolean | "late" | undefined;
  // (Whether every send names the repository it goes to.)
  let placed = true;
  // The repositories the line makes public itself, by address, or by name alone where the owner is not said: what one is
  // now says nothing of what it is when the line sends to it.
  const opened = new Set<string>();
  for (const a of acts) if (a.is === "gh" && opens(a.send)) {
    const to = a.send.verb === "create" ? slug(a.send.pos[0] ?? "", a.host) : await ghRepo(a);
    if (to) opened.add(`${to.host}/${to.path.join("/")}`); else if (a.send.verb === "create" && a.send.pos[0]) opened.add(a.send.pos[0].toLowerCase());
  }
  // The repository each send goes to, and whether it is public (once for each).
  const vis = new Map<string, Promise<Visibility>>();
  const publicly = async (repo: Repo | null): Promise<boolean> => {
    if (!repo) return true;
    const key = `${repo.host}/${repo.path.join("/")}`;
    if (opened.has(key) || opened.has(repo.path.at(-1)!)) return true;
    if (!vis.has(key)) vis.set(key, deps.visibility(repo));
    return (await vis.get(key)!) !== "private";
  };
  const open = async (repo: Repo | null) => !!repo && (await publicly(repo)) && (await vis.get(`${repo.host}/${repo.path.join("/")}`)) === "public";
  // What a push to `places` may leave out: the commits a repository has that is one of them, or public itself.
  const trackedFor = async (t: Sent, places: readonly (Repo | null)[]): Promise<Sent> => {
    const at = (n: string) => { const u = t.remotes?.fetch[n] ?? ""; return ADDRESS.test(u) ? slug(u) : null; }, from = at(t.remote ?? "");
    if (!t.apart || places.every((p) => sameRepo(p, from)) || (await open(from))) return t;
    const remote = Object.keys(t.remotes?.fetch ?? {}).find((n) => places.every((p) => sameRepo(p, at(n))));
    return { ...t, remote, ...(remote ? {} : { fresh: true as const }) };
  };
  // Whether a push from a repository the line makes says itself that it goes to no public place: it names a folder of
  // this machine, an address, or a remote the line added there (the push runs only when that worked, so the remote
  // is new and leads where the line says), and the place is a folder or a private repository. Not when the line
  // changes where remotes lead some other way, or the owner's own git config can (a url rewrite, a template).
  const aside = async (a: Extract<Act, { is: "push" }>): Promise<boolean> => {
    // (Nor where the line makes a repository with options the rules do not read, a template among them, or names a
    // file under a .git folder: either can give the new repository a url rewrite, which sends the address elsewhere.)
    if (a.rewired || a.over?.any || GIT_FILES.test(command)) return false;
    const named = pushWords(a.args).pos[0];
    const given = named === undefined ? undefined : a.added?.get(named);
    const to = given ? (given.sure ? given.url : undefined) : named !== undefined && (LOCAL_PLACE.test(named) || ADDRESS.test(named)) ? named : undefined;
    if (to === undefined) return false;
    if (LOCAL_PLACE.test(to)) return true;
    const repo = ADDRESS.test(to) ? slug(to) : null;
    if (!repo || (rewritten ??= await rewritesOwn()) !== false) return false;
    return !(await publicly(repo));
  };
  for (const a of acts) {
    if (a.is === "push") {
      if (!a.dir) { unread.push("git push: the folder it runs in is not known"); continue; }
      // A folder that is not there: one the same line may make is not read. Any other is gone: the push fails there,
      // and sends nothing.
      // (A repository the line makes is not on the disk to read. A push from one that says itself it goes to a folder
      // of this machine or to a private repository sends nothing to a public place.)
      if (!existsSync(a.dir)) {
        if (a.loose && !(await aside(a))) unread.push(`git push: the folder it runs in (${a.dir}) is not there yet, the same line may make it, and what it would send could not be read`);
        continue;
      }
      // A folder that is there, where the line makes a repository before the push (a git init of a folder with files in
      // it, a clone into an empty one): the disk shows none of its own there, or one around it, and not what the push sends.
      else if (a.loose && !standing(a.dir, a.over)) {
        if (!(await aside(a))) unread.push(`git push: the same line makes a repository where it runs (${a.dir}), which is not on the disk yet: what it would send could not be read`);
        continue;
      }
      const sent: Sent = a.fills ? { repo: a.fills.repo, also: [], remotes: null, refs: [], wide: [], fresh: true } : await pushTarget(a.dir, a.args, a.added, !!a.rewired, a.conf);
      // (Not to a folder of this machine, nor to a private repository.)
      const places: (Repo | null)[] = [];
      for (const p of [...(sent.local ? [] : [sent.repo]), ...sent.also]) if (a.fills || (await publicly(p))) places.push(p);
      if (!places.length) continue;
      const t = { ...(await trackedFor(sent, places)), given: a.added, rewired: a.rewired };
      sends = true;
      if (!t.del && !(t.refs.length && !t.wide.length && t.refs.every((x) => /^\+?:./.test(x)))) pushes = true;
      for (const to of places) {
        if (to) targets.push(to); else placed = false;
        said.push(`git push${to ? ` to ${to.host}/${to.path.join("/")}` : ""}`);
      }
      const base = baseOf(a.dir, t);
      firstBase ??= base;
      const r = await pushUnits(a.dir, t, budget, base, a.moves, open);
      units.push(...r.units); unread.push(...r.unread);
      continue;
    }
    // A gh write that publishes: pr, issue, release, gist (when public), repo edit, api.
    const { send } = a;
    // (A gist is secret unless it is made public, and so is a new repository, which is not there to be asked.)
    if (send.spec?.open && !send.opts.some((o) => send.spec!.open!.includes(o.flag))) continue;
    const makes = send.group === "repo" && send.verb === "create";
    const repo = await ghRepo(a);
    if (!makes && !(await publicly(repo))) continue;
    const r = await ghUnits(a);
    if (send.group === "api" && !r.units.length && !r.unread.length) continue; // (a read)
    sends = true;
    if (repo) targets.push(repo); else placed = false;
    said.push(`gh ${send.group}${send.verb ? ` ${send.verb}` : ""}${repo ? ` on ${repo.host}/${repo.path.join("/")}` : ""}`);
    units.push(...r.units); unread.push(...r.unread);
  }
  // What the commits made on the same line will hold.
  if (pushes) {
    for (const m of same.messages) {
      if (m.text === null) unread.push(`${m.where}: ${m.why ?? "its text could not be read"}`);
      else units.push({ where: m.where, first: 1, text: m.text });
    }
    for (const t of same.trees) {
      if (!t.dir) { unread.push("a commit made on this line: the folder it runs in is not known"); continue; }
      if (!existsSync(t.dir)) { if (t.loose) unread.push(`a commit made on this line: the folder it runs in (${t.dir}) is not there yet, the same line may make it, and what it holds could not be read`); continue; }
      if (t.loose && !standing(t.dir, t.over)) { unread.push(`a commit made on this line: the same line makes a repository where it runs (${t.dir}), which is not on the disk yet: what it holds could not be read`); continue; }
      const r = await treeUnits(t.dir, t, budget, firstBase);
      units.push(...r.units); unread.push(...r.unread);
    }
  }
  if (!sends && !unread.length) return null;
  if (!units.length && !unread.length) return null;
  const keep = await privateIn(units, targets, deps, session, unread);
  return keep.length || unread.length ? { found: keep, acts: said, unread, ...(placed && targets.length ? { to: [...new Set(targets.map((t) => `${t.host}/${t.path.join("/")}`))] } : {}) } : null;
}

// The same reading of a text Keel itself sends to a repository (a pull request review, src/prreview/watch.ts): `act` says
// what sends it.
export async function heldText(units: Unit[], repo: Repo, act: string, deps: Deps, session: string): Promise<Held | null> {
  if ((await deps.visibility(repo)) === "private") return null;
  const unread: string[] = [];
  const found = await privateIn(units, [repo], deps, session, unread);
  const to = `${repo.host}/${repo.path.join("/")}`;
  return found.length || unread.length ? { found, acts: [`${act} on ${to}`], unread, to: [to] } : null;
}

// The private words of some text that goes to `targets`; what of it was not read is added to `unread`.
async function privateIn(units: Unit[], targets: readonly Repo[], deps: Deps, session: string, unread: string[]): Promise<Finding[]> {
  const learned = await deps.words(session);
  // What is his own, and the repository the text goes to, is no private word.
  const drop = new Set<string>([...(learned.mine ?? []), ...targets.flatMap((t) => [t.path[0]!, t.path[t.path.length - 1]!])].map((x) => x.toLowerCase()));
  const kept = (l: readonly string[]) => l.filter((x) => !drop.has(x.toLowerCase()));
  const find = matcher({ ...learned.words, terms: kept(learned.words.terms), projects: kept(learned.words.projects) });
  const found = await scan(find, units, unread);
  // A project's name is private when a live folder of it has a repository that is not public.
  const keep: Finding[] = [];
  const settled = new Map<string, boolean>();
  for (const f of found) {
    const { known: _known, ...plain } = f;
    if (f.kind !== "project") { keep.push(plain); continue; }
    // A name of a branch or a file the repository already has says nothing new; a new one is public once pushed.
    if (f.known && (await f.known(f.text).catch(() => false))) continue;
    const name = f.word.toLowerCase();
    if (!settled.has(name)) {
      const live = (learned.folders.get(name) ?? []).filter((w) => existsSync(w));
      let open = !live.length;
      for (const ws of live) {
        const r = await remotesAt(ws);
        const urls = r ? [...new Set(Object.values(r.fetch))] : [];
        const repos = urls.map((u) => slug(u)).filter((x): x is Repo => !!x);
        if (repos.length && (await Promise.all(repos.map((x) => deps.visibility(x)))).every((v) => v === "public")) open = true;
      }
      settled.set(name, open);
    }
    if (!settled.get(name)) keep.push(plain);
  }
  return keep;
}

// The words of a hold, for the card and for an agent: what was found, quoted with its place, and what was not read.
export function heldWhy(h: Held): string {
  const head = `This goes to a public place under your name (${h.acts.join("; ") || "a public send"})`;
  const out = [h.found.length ? `${head} and holds private words:\n${say(h.found)}` : `${head}.`];
  if (h.unread.length) out.push(`Part of it could not be read for private words:\n${h.unread.slice(0, 6).join("\n")}${h.unread.length > 6 ? `\nand ${h.unread.length - 6} more` : ""}`);
  if (h.again) out.push(`Not listed again: ${h.again} more that you allowed to go there earlier in this session.`);
  return out.join("\n");
}
// What an agent is told: the same words, and what to do.
export function heldRefusal(h: Held): string {
  return `Refused: ${heldWhy(h)}\nTake ${h.found.length ? "the private words out" : "what could not be read out of the send, or send it so it can be read,"} and send it again. If it should go as it is, report to your parent what you wanted to send: the owner can allow it once.`;
}
