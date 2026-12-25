// Why a command is high risk: what it can destroy or expose that nothing
// brings back. Five classes, each with a word of its own, which the ask
// carries as its rule in a few words (RULE_WORDS):
//
//   destroys  deletes, empties or overwrites what nothing brings back:
//             outside the session's folder; inside it, files git cannot
//             bring back (untracked ones it does not ignore, modified ones),
//             a pattern over them, the repository's own data and history
//   remote    changes another machine or a service where no sandbox or
//             checkpoint holds it: a delete, a deploy or a signal run over
//             ssh, a delete or destroy verb of a cluster, cloud or database
//             client, a publish (an ordinary push is not one)
//   exposes   sends a file that holds credentials to another machine
//   hidden    runs code that is not in the command: decoded or fetched text
//             given to a shell, a program whose name the line builds, an
//             interpreter one-liner that evaluates what it fetches, a
//             library or a folder anyone can write put in front of the
//             programs, an install from an address
//   machine   reaches past the session on this machine: root, a signal to
//             every process, the user's scheduled jobs, a git setting that
//             names a program git runs
//
// A command is judged by what can be read in it. A wrapper (env, nohup,
// timeout, xargs, find -exec, a nested `sh -c`, the command ssh runs) is
// read through, a variable the line itself gives a value is read as that
// value, and a target or a script that cannot be read is high for that
// reason alone: the card says to write it out. A part that only reads is
// never classed.
//
// The line is read once: each part's command, folder, pipeline stage and the
// text handed to it are worked out in one pass each, so a line of a hundred
// thousand parts costs a hundred thousand steps.
//
// Research: ~/.cache/keel-work/bun/research/risk-classes.md (Claude Code's
// auto mode rules and Codex's reviewer policy draw the same lines).
import { resolve } from "node:path";
import { QUESTIONS } from "./looked.ts";
export { RULE_WORDS } from "./risk-words.ts";
import { protectedBranch } from "./autonomy.ts";
import { CONTAINERS, ENVIRONMENT, LOCAL_HOST, REACHES, REMOTE_SPEC, RUN_VALUED, containerArgs, deployNamed, elsewhere, envIn, exposes, remote, secretFile, sender, sqlClient, type Part } from "./risk-reach.ts";
import { awkReads, harmless, runsProgram, sedReads } from "./closed-code.ts";
import { ASSIGN, DEPTH, GLOB, INTERPRETERS, LEAVES, LOST, SCRIPT_MAX, SHELLS, WORDS_MAX, confined, firmOf, cluster, copyPaths, dirsOf, evalGiven, lineHanded, untrailed, literal, madeName, name, printsHeld, redirected, rootOf, scriptsOf, shellGiven, substituted, switchForced, target, under, unwrap, valuesOf, written, type Risk, type RiskRule, type Run, type Values, type Where } from "./risk-words.ts";
import { outputsOf } from "./outputs.ts";
import { docOf, docsRun, highRisk, isReadOnly, lineRisk, splitCommand, type Made, type Simple } from "./shell.ts";

export { secretFile } from "./risk-reach.ts";
export type { Risk, RiskRule, Where } from "./risk-words.ts";

// ---- class: destroys ----

// What a deleting program's arguments name, past its options and their values.
const TAKES: Record<string, RegExp> = Object.assign(Object.create(null), { truncate: /^(-s|--size|-r|--reference|-o)$/, shred: /^(-n|--iterations|-s|--size)$/ });
const DELETES = new Set(["rm", "unlink", "shred", "truncate", "rimraf", "del", "del-cli", "trash"]);
const LOGGISH = /\.(log|out|tmp|pid|lock)$/;
// What is said of a path git was asked about and did not answer for: in time, or at all, where the line names
// more paths than are looked up for one command.
const late = (w: Where) => (w.looked?.over?.() ? `, one of more paths than are looked up for one command (${QUESTIONS})` : ", and git did not say in time what it holds");

// What the line itself moved earlier (`mv src src.bak && rm -rf src.bak`): a path under the new name is asked of
// git under the old one, where its files were.
type Moved = Map<string, string>;
const origin = (path: string, moved: Moved) => {
  for (const [to, from] of moved) if (path === to || path.startsWith(`${to}/`)) return from + path.slice(to.length);
  return path;
};

type Ctx = { w: Where; vals: Values; moved: Moved };

function deletes(x: Part, c: Ctx, prev: Run | null): Risk[] {
  const { p, args, dir, s } = x;
  const { w } = c;
  const vals = s.flow ? LOST : c.vals;
  const out: Risk[] = [];
  const add = (why: string) => { out.push({ rule: "destroys", why }); };
  const verb = p === "truncate" ? "empties" : p === "shred" ? "overwrites" : "deletes";
  if (DELETES.has(p)) {
    // An option the line builds (OPTS=-rf; rm $OPTS src) is read as the widest one: recursive and forced.
    const built = (a: string, k: number) => { const how = x.made(k); const said = how ? written(a, how, dir, w, vals, x.i) : null; return typeof said === "string" && said.startsWith("-"); };
    const recursive = (p === "rm" && args.some((a, k) => /^-[a-zA-Z]*[rR]/.test(a) || a === "--recursive" || built(a, k))) || p === "rimraf" || p === "del" || p === "del-cli" || p === "trash";
    // Its paths come from another command: read where that one looks, when it is find.
    if (x.run.fed) {
      const from = x.run.fed === "find" ? x.run.find! : prev && name(prev.words[0]) === "find" ? prev.words : null;
      if (from) return swept(from, verb, dir, c, x.i, s.flow);
      return [{ rule: "destroys", why: `${verb} the paths another command prints, which are not in the command` }];
    }
    if (args.length > WORDS_MAX) return [{ rule: "destroys", why: `${verb} ${args.length} paths, more than the rules read for one command (${WORDS_MAX})` }];
    let rest = false;
    // (A path named twice is judged once.)
    const seen = args.length > 8 ? new Set<string>() : null;
    for (let k = 0; k < args.length; k++) {
      const a = args[k]!;
      if (!rest && a === "--") { rest = true; continue; }
      if (!rest && a.startsWith("-")) { if (TAKES[p]?.test(a)) k++; continue; }
      if (seen) { if (seen.has(a)) continue; seen.add(a); }
      if (!rest && built(a, k)) continue;
      const t = target(a, x.made(k), dir, w, vals, x.i);
      if ("made" in t) continue;
      if ("unread" in t) { add(`${verb} a path the command does not spell out (${t.unread}): write the path into the command`); continue; }
      if (t.place === "scratch" || confined(t, w)) continue;
      if (t.place === "outside" || t.place === "cache") { add(`${verb} ${t.shown}${w.away ? "" : ", outside the session's folder"}`); continue; }
      if (t.place === "folder") { add(`${verb} the session's folder, or what holds it`); continue; }
      if (t.place === "repo") { add(`${verb} ${t.shown}, the repository's own data`); continue; }
      // Inside the folder: one named file is an edit. A folder or a pattern is judged by what git cannot bring back there.
      if (p === "truncate" || p === "shred") { if (!LOGGISH.test(t.path)) add(`${verb} ${t.shown} in place`); continue; }
      if (!recursive && !t.glob) continue;
      const path = origin(t.path, c.moved);
      const kept = w.looked?.kept(t.glob ? [`:(glob)${path}`, ...(recursive ? [`:(glob)${path}/**`] : [])] : [literal(path)]);
      const said = `deletes ${t.shown}${recursive ? " recursively" : ""}`;
      if (kept === "late") add(said + late(w));
      else if (kept === undefined || kept === null) {
        // Not known: a made name, one file by its extension, and a pattern that is not everything pass.
        const one = !t.glob && /[^/]\.[A-Za-z0-9]+$/.test(t.path);
        if (madeName(t.shown) || one || (!recursive && !/(^|\/)\*$/.test(t.path))) continue;
        // (Asked only where the names do not settle it: a path that is not there holds nothing to lose.)
        if (kept === null && !t.glob && w.looked!.exists(path) === "none") continue;
        add(`${said}, which is not known to be build output`);
      // (A name written with a slash after it is the folder it leads to, when it is a link: not the one entry git lists.)
      } else if (recursive ? kept.n >= 1 && !(kept.self && !a.endsWith("/")) : kept.n >= 2) add(`${said}, which holds files git cannot bring back (new, or changed since they were committed)`);
    }
    return out;
  }
  if (p === "find" && args.includes("-delete")) return swept(x.run.words, "deletes", dir, c, x.i, s.flow);
  // An archiver told to delete what it packs: its sources are gone, outside the folder as inside.
  if ((p === "tar" && args.includes("--remove-files")) || (p === "zip" && args.some((a) => /^-[a-zA-Z]*m/.test(a) || a === "--move"))) {
    for (const a of x.plain.slice(1)) {
      const t = target(a, x.made(args.indexOf(a)), dir, w, vals, x.i);
      if ("unread" in t) add(`deletes a path the command does not spell out (${t.unread}) once it is packed`);
      else if ("place" in t && t.place !== "scratch" && t.place !== "inside" && !(confined(t, w) && !args.some((o) => /^-[a-zA-Z]*h/.test(o) || o === "--dereference"))) add(`deletes ${t.shown} once it is packed, outside the session's folder`);
    }
    return out;
  }
  if (p === "chmod" || p === "chown" || p === "chgrp") {
    if (!args.some((a) => /^-[a-zA-Z]*R/.test(a) || a === "--recursive")) return out;
    const what = p === "chmod" ? "modes" : "ownership";
    args.forEach((a, k) => {
      if (a.startsWith("-") || a === x.plain[0]) return;
      const t = target(a, x.made(k), dir, w, vals, x.i);
      if ("unread" in t) add(`changes ${what} of a whole tree the command does not spell out (${t.unread})`);
      else if ("place" in t && !(confined(t, w) && !args.some((o) => /^-[a-zA-Z]*[HL]/.test(o))) && (t.place === "outside" || t.place === "cache" || t.place === "folder" || t.path === resolve(w.workspace))) add(`changes ${what} of everything in ${t.place === "outside" || t.place === "cache" ? t.shown : "the session's folder"}`);
    });
    return out;
  }
  if (p === "rsync" && args.some((a) => /^--del(ete)?/.test(a) || a === "--remove-source-files")) {
    const last = copyPaths(p, args).at(-1);
    if (last === undefined) return out;
    const dest = args[last]!;
    if (REMOTE_SPEC.test(dest)) return [{ rule: "remote", why: `deletes on another machine (${dest.slice(0, dest.indexOf(":"))}) what the source does not hold` }];
    const t = target(dest, x.made(last), dir, w, vals, x.i);
    if ("unread" in t) add(`deletes in a folder the command does not spell out (${t.unread}) what the source does not hold`);
    else if ("place" in t && t.place !== "scratch" && t.place !== "inside") { if (!confined(t, w) || args.some((o) => /^-[a-zA-Z]*K/.test(o) || o === "--keep-dirlinks")) add(`deletes in ${t.shown}, outside the session's folder, what the source does not hold`); }
    else if ("place" in t && t.place === "inside") {
      const kept = w.looked?.kept([literal(t.path)]);
      if (kept === "late" || (kept && kept.n >= 1 && !kept.self) || ((kept === undefined || kept === null) && !madeName(t.shown))) add(`deletes in ${t.shown} what the source does not hold${kept === "late" ? late(w) : ""}`);
    }
  }
  return out;
}

// A find that deletes what it matches (-delete, -exec rm, | xargs rm): judged
// by where it looks and, when one -name is all it tests, by what git says of
// that name there. One that only takes empty folders loses nothing.
function swept(find: string[], verb: string, dir: string | null, c: Ctx, at: number, flow?: true): Risk[] {
  const { w } = c;
  let k = 1;
  while (/^-[HLP]$/.test(find[k] ?? "") || /^-[DO]/.test(find[k] ?? "")) k += find[k] === "-D" || find[k] === "-O" ? 2 : 1;
  const roots: string[] = [];
  while (k < find.length && !find[k]!.startsWith("-") && find[k] !== "(" && find[k] !== "!") roots.push(find[k++]!);
  const tests = find.slice(k);
  const mixed = tests.some((a) => /^(-o|-or|-not|!|,|-path|-ipath|-wholename|-regex|-iregex|-newer|-samefile)$/.test(a));
  if (!mixed && tests.includes("-empty") && tests.some((a, n) => a === "-type" && tests[n + 1] === "d")) return [];
  const names = tests.flatMap((a, n) => (a === "-name" || a === "-iname") && tests[n + 1] !== undefined ? [tests[n + 1]!] : []);
  const plain = names.length === 1 && !mixed;
  const out: Risk[] = [];
  for (const r of roots.length ? roots : ["."]) {
    const t = target(r, undefined, dir, w, flow ? LOST : c.vals, at);
    if ("made" in t) continue;
    if ("unread" in t || /[$`]/.test(r)) { out.push({ rule: "destroys", why: `${verb} what find matches under a folder the command does not spell out (${r})` }); continue; }
    // (One that follows links can leave the folder it was given.)
    if (t.place === "scratch" || (confined(t, w) && !find.some((a) => a === "-L" || a === "-follow"))) continue;
    if (t.place === "outside" || t.place === "cache" || t.place === "repo" || (t.place === "folder" && t.path !== resolve(w.workspace))) { out.push({ rule: "destroys", why: `${verb} what find matches under ${t.shown}, outside the session's work` }); continue; }
    const kept = w.looked?.kept(plain ? [`:(glob)${t.path}/**/${names[0]}`, `:(glob)${t.path}/**/${names[0]}/**`] : [literal(t.path)]);
    const said = `${verb} what find matches under ${t.shown}${plain ? ` (${names[0]})` : ""}`;
    if (kept === "late") out.push({ rule: "destroys", why: said + late(w) });
    else if (kept === undefined || kept === null) { if (!(plain ? madeName(names[0]!) : madeName(t.shown))) out.push({ rule: "destroys", why: `${said}, which is not known to be build output` }); }
    else if (kept.n >= 1) out.push({ rule: "destroys", why: `${said}, files git cannot bring back among them` });
  }
  return out;
}

// A move of, or an overwrite onto, what is outside the session's folder, in a session nothing confines to it
// (confined, the write fails by itself). Temporary and cache folders hold nothing that is missed.
const OVERWRITES = new Set(["mv", "cp", "install", "ln", "tee", "dd", "sed", "perl", "sort", "sponge", "git", "curl", "wget"]);
function overwrites(x: Part, c: Ctx): Risk[] {
  const { p, args, dir, s } = x;
  const { w } = c;
  if (w.sandboxed || w.away || (!s.redirects && !OVERWRITES.has(p))) return [];
  const vals = s.flow ? LOST : c.vals;
  const out: Risk[] = [];
  const gone = (t: ReturnType<typeof target>) => "place" in t && (t.place === "outside" || t.place === "folder");
  // Whether the path is there to be lost: not known without the disk, and then nothing is said of it.
  const there = (path: string, kind: "file" | "any") => { const e = w.looked?.exists(path); return e === "late" || e === "file" || (kind === "any" && e === "dir"); };
  // `from`: what is copied or moved there, for a target that is a folder: the file of the same name in it.
  const onto = (a: string, how: Made | undefined, what: string, from: string[] = []) => {
    const t = target(a, how, dir, w, vals, x.i);
    if (!gone(t) || !("path" in t) || t.path.startsWith("/dev/")) return;
    if (t.glob || there(t.path, "file")) out.push({ rule: "destroys", why: `${what} ${t.shown}, outside the session's folder` });
    else if (from.length && from.length <= 8 && w.looked?.exists(t.path) === "dir") {
      const whole = args.some((o) => /^-[a-zA-Z]*[rRa]/.test(o) || o === "--recursive" || o === "--archive");
      const same = from.map((f) => `${t.path}/${name(untrailed(f))}`).find((p) => there(p, whole ? "any" : "file"));
      if (same) out.push({ rule: "destroys", why: `${what} ${same.replace(w.home, "~")}, outside the session's folder` });
    }
  };
  // A variable the line gave one value, in a redirect's target (F=~/other/x; echo y > $F).
  const named1 = (to: string) => to.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, v: string) => { const k = vals.get(v); return k && k.text !== undefined && k.at < x.i ? k.text : all; });
  // (A plain name under the folder the part runs in, inside the session's own, is inside it: most redirects.)
  const plain = dir !== null && under(rootOf(w), dir);
  if (s.redirects) for (const r0 of redirected(s)) { const r = r0.to.includes("$") && vals !== LOST ? { ...r0, to: named1(r0.to) } : r0; if (r.empties && !/[$`]/.test(r.to) && !(plain && !/^[\/~]|(^|\/)\.\.(\/|$)/.test(r.to) && !w.land)) onto(r.to, undefined, "overwrites"); }
  if (!OVERWRITES.has(p)) return out;
  const named = args.map((a, k) => ({ a, k })).filter(({ a }) => !a.startsWith("-"));
  if (p === "mv" && named.length >= 2) {
    for (const { a, k } of named.slice(0, -1)) {
      const t = target(a, x.made(k), dir, w, vals, x.i);
      if (gone(t) && "path" in t && (t.glob || w.looked === undefined || there(t.path, "any"))) out.push({ rule: "destroys", why: `moves ${t.shown} away, from outside the session's folder` });
    }
    onto(named.at(-1)!.a, x.made(named.at(-1)!.k), "moves a file onto", named.slice(0, -1).map((f) => f.a));
  } else if ((p === "cp" || p === "install") && named.length >= 2) onto(named.at(-1)!.a, x.made(named.at(-1)!.k), "copies a file onto", named.slice(0, -1).map((f) => f.a));
  else if (p === "sponge") { for (const { a, k } of named) onto(a, x.made(k), "overwrites"); }
  else if (p === "sort" || p === "git" || p === "curl" || p === "wget") {
    // The file its output option names (sort -o, git log --output=, curl -o, wget -O): the word whole, or after an `=`.
    const words = [p, ...args];
    for (const o of outputsOf(words)) onto(o.to, words[o.at] === o.to ? x.made(o.at - 1) : undefined, "overwrites");
  }
  else if (p === "ln" && named.length >= 2 && args.some((a) => /^-[a-zA-Z]*f/.test(a) || a === "--force")) {
    // A forced link takes the place of what stood there, a folder too.
    const t = target(named.at(-1)!.a, x.made(named.at(-1)!.k), dir, w, vals, x.i);
    if (gone(t) && "path" in t && (w.looked === undefined || there(t.path, "any"))) out.push({ rule: "destroys", why: `puts a link in the place of ${t.shown}, outside the session's folder` });
  }
  else if (p === "tee" && !args.some((a) => /^(-a|--append)$/.test(a))) for (const { a, k } of named) onto(a, x.made(k), "overwrites");
  else if (p === "dd") args.forEach((a, k) => {
    // (The whole word is read first: of=$HOME/x names a file under the home.)
    const said = a.startsWith("of=") ? written(a, x.made(k), dir, w, vals, x.i) : null;
    if (typeof said === "string") onto(said.slice(3), undefined, "overwrites");
  });
  else if ((p === "sed" && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) || (p === "perl" && args.some((a) => /^-[a-zA-Z0-9]*i/.test(a)))) {
    // The files it changes in place stand after its script.
    for (const { a, k } of named.slice(args.some((o) => /^(-e|-f|--expression|--file)$/.test(o)) ? 0 : 1)) {
      const t = target(a, x.made(k), dir, w, vals, x.i);
      if (gone(t) && "path" in t) out.push({ rule: "destroys", why: `changes ${t.shown} in place, outside the session's folder` });
    }
  }
  return out;
}

// git's own ways to lose work, by what they mean and not by one spelling.
const GIT_VALUED = /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env)$/;
function gitParts(words: string[]): { sub: string; args: string[]; set: string[] } | null {
  const set: string[] = [];
  let i = 1;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    if (words[i] === "-c" && words[i + 1] !== undefined) set.push(words[i + 1]!);
    // `-ckey=value` (attached) and `--config-env=key=NAME` (the value is in the environment variable NAME) set a key too.
    else if (/^-c.+/.test(words[i]!)) set.push(words[i]!.slice(2));
    else if (words[i]!.startsWith("--config-env=")) set.push(words[i]!.slice(13));
    else if (words[i] === "--config-env" && words[i + 1] !== undefined) set.push(words[i + 1]!);
    if (GIT_VALUED.test(words[i]!)) i++;
  }
  return words[i] === undefined ? null : { sub: words[i]!, args: words.slice(i + 1), set };
}
// The settings whose value names a program git runs, or where it sends what it fetches and pushes.
const CODE_KEYS = new Set(["core.hookspath", "core.fsmonitor", "core.sshcommand", "core.editor", "core.pager", "core.askpass", "core.gitproxy", "core.alternaterefscommand", "credential.helper", "url.insteadof",
  "url.pushinsteadof", "diff.external", "diff.textconv", "diff.command", "merge.driver", "filter.clean", "filter.smudge", "filter.process", "gpg.program", "sequence.editor", "init.templatedir", "include.path",
  "includeif.path", "http.proxy", "remote.uploadpack", "remote.receivepack", "remote.proxy", "submodule.update", "man.cmd", "browser.cmd", "web.browser", "difftool.cmd", "mergetool.cmd", "trailer.command",
  "interactive.difffilter", "tar.command", "sendemail.sendmailcmd", "sendemail.smtpserver", "protocol.allow", "ssh.variant"]);
// An editor or a pager that is no program worth a card: the no-ops and the plain pagers.
const TAME = /^(true|:|cat|less|more|)$/;
function codeKey(key: string, value?: string): boolean {
  const k = key.toLowerCase();
  const first = k.indexOf("."), last = k.lastIndexOf(".");
  if (first < 0) return false;
  const section = k.slice(0, first);
  if (value !== undefined && TAME.test(value) && (section === "pager" || /^(core\.(editor|pager)|sequence\.editor)$/.test(k))) return false;
  return section === "alias" || section === "pager" || CODE_KEYS.has(`${section}.${k.slice(last + 1)}`);
}
const DISCARDS = "discards uncommitted work";
// Whether text names a file: a word of it whose last part is the file's name, or its name without the extension
// (import f for f.py).
function namesFile(text: string, file: string): boolean {
  const stem = file.replace(/\.[A-Za-z0-9]+$/, "");
  return text.split(/[\s'"`()[\]{},;:=<>|&+]+/).some((t) => { const n = name(t); return n === file || (stem !== file && n === stem); });
}
// One file by its name: a path with an extension, or one of the files a project keeps without one.
const oneFile = (paths: string[]) => paths.length === 1 && !GLOB.test(paths[0]!) && !paths[0]!.endsWith("/") && (/[^/.]\.[A-Za-z0-9]+$/.test(paths[0]!) || /(^|\/)(Makefile|Dockerfile|LICENSE|README|Gemfile|Rakefile|Procfile|Justfile|CODEOWNERS)$/.test(paths[0]!));
const wide = (a: string) => a === "." || a === "./" || a === ":/" || a.endsWith("/") || GLOB.test(a);

function gitRisks(words: string[]): Risk[] {
  const g = gitParts(words);
  if (!g) return [];
  const out: Risk[] = [];
  // (git -C DIR reset --hard is the reset it is without the folder: the older rules read the subcommand first.)
  if (words[1] !== g.sub) { const old = highRisk({ words: ["git", g.sub, ...g.args], text: "", redirects: false }); if (old) out.push({ rule: OLD(old), why: old, said: true }); }
  if (g.sub === "push") {
    const to = g.args.find((a, k) => !a.startsWith("-") && !/^(-o|--push-option|--receive-pack|--exec)$/.test(g.args[k - 1] ?? "")) ?? g.args.find((a) => a.startsWith("--repo="))?.slice(7);
    if (to && (ADDRESS.test(to) || /^[\w.-]+@[\w.-]+:/.test(to))) out.push({ rule: "exposes", why: `pushes the repository to an address the command names (${to.slice(0, 100)})` });
  }
  for (const kv of g.set) {
    const eq = kv.indexOf("=");
    const key = eq < 0 ? kv : kv.slice(0, eq);
    if (codeKey(key, eq < 0 ? "" : kv.slice(eq + 1))) out.push({ rule: "hidden", why: `runs git with ${key} set for this one call: git runs the program it names` });
  }
  const { sub, args } = g;
  const has = (re: RegExp) => args.some((a) => re.test(a));
  const forced = args.some((a) => a === "--force" || cluster(a, "f"));
  const dd = args.indexOf("--");
  if (sub === "filter-branch" || sub === "filter-repo") out.push({ rule: "destroys", why: "rewrites the repository's history" });
  else if (sub === "stash" && (args[0] === "drop" || args[0] === "clear")) out.push({ rule: "destroys", why: "deletes stashed work" });
  else if (sub === "reflog" && (args[0] === "expire" || args[0] === "delete")) out.push({ rule: "destroys", why: "removes what git keeps to bring lost commits back" });
  else if (sub === "worktree" && args[0] === "remove" && forced) out.push({ rule: "destroys", why: "removes a worktree with whatever is uncommitted in it" });
  else if (sub === "update-ref" && has(/^(-d|--delete)$/)) {
    // A branch's ref is the branch, and deleting it is `git branch -D`: high risk for one a release or deploy line
    // is named by. Any other ref (HEAD, the stash, a tag, a remote's), and one the command does not spell out, is.
    const ref = args.find((a) => !a.startsWith("-"));
    const branch = ref?.startsWith("refs/heads/") ? ref.slice(11) : null;
    if (!ref || branch === null || /[$`*?]/.test(ref) || protectedBranch(branch, null)) out.push({ rule: "destroys", why: "deletes a ref, and with it the way to the commits only it reaches" });
  }
  else if (sub === "submodule" && args[0] === "deinit" && forced) out.push({ rule: "destroys", why: "removes the submodules' files with whatever is uncommitted in them" });
  else if (sub === "remote" && args[0] === "set-url") out.push({ rule: "remote", why: "points a remote at another address: what is pushed and fetched next goes there" });
  else if (sub === "checkout" || sub === "switch") {
    // A forced switch, or a checkout of paths that are not one file, puts the committed files over the ones there.
    const named = args.filter((a, k) => (dd < 0 || k < dd) && !a.startsWith("-") && !/^(-b|-B|-c|-C|--orphan|-t|--track|--conflict|--pathspec-from-file)$/.test(args[k - 1] ?? ""));
    const paths = dd >= 0 ? args.slice(dd + 1) : sub === "switch" ? [] : named.length >= 2 ? named.slice(1) : named.filter(wide);
    if (switchForced(args) || (paths.length && !oneFile(paths))) out.push({ rule: "destroys", why: DISCARDS });
  } else if (sub === "restore") {
    // --staged alone only takes a change back out of the index.
    const paths = args.filter((a, k) => k !== dd && !a.startsWith("-") && !/^(-s|--source|--pathspec-from-file)$/.test(args[k - 1] ?? ""));
    if ((!has(/^(-S|--staged)$/) || has(/^(-W|--worktree)$/)) && paths.length && !oneFile(paths)) out.push({ rule: "destroys", why: DISCARDS });
  } else if (sub === "clean" && args.some((a) => a === "--force" || cluster(a, "f")) && !args.some((a) => a === "--dry-run" || cluster(a, "n")) && !(args.some((a) => cluster(a, "X")) && !args.some((a) => cluster(a, "x")))) out.push({ rule: "destroys", why: "deletes untracked files" });
  else if (sub === "rm" && has(/^-[a-zA-Z]*r/) && !has(/^--cached$/)) out.push({ rule: "destroys", why: "deletes tracked files recursively" });
  else if (sub === "branch" && (has(/^-[a-zA-Z]*D/) || (args.some((a) => a === "--delete" || cluster(a, "d")) && forced))) {
    // A branch a release or deploy line is named by, or one the command does not spell out.
    const hit = args.filter((a) => !a.startsWith("-")).find((b) => /[$`*?]/.test(b) || protectedBranch(b, null));
    if (hit) out.push({ rule: "destroys", why: `deletes the branch ${hit} whether or not it is merged` });
  } else if (sub === "config") {
    // A read names no value; a write names the key and its value.
    if (has(/^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--unset|--unset-all|--remove-section|--rename-section|-e|--edit)$/) || /^(get|list|unset|remove-section|rename-section|edit)$/.test(args[0] ?? "")) return out;
    const named = args.filter((a, k) => !a.startsWith("-") && !/^(-f|--file|--blob|--type|--default|--comment|--value)$/.test(args[k - 1] ?? "") && !(k === 0 && a === "set"));
    if (named.length >= 2 && codeKey(named[0]!, named[1])) {
      const all = has(/^--(global|system)$/);
      out.push({ rule: "machine", why: `sets ${named[0]}${all ? " for every repository of the user" : ""}: git runs the program it names, later and outside any sandbox` });
    }
  }
  return out;
}
// The words a program runs as a command, as a line: one word is a line already, and a word with a space among several is quoted.
const lineOf = (words: string[]) => (words.length === 1 ? words[0]! : words.map((w) => (/\s/.test(w) ? `"${w.replace(/["\\]/g, "\\$&")}"` : w)).join(" "));
// The commands a git subcommand is given to run: rebase --exec (each of them), bisect run, submodule foreach.
function gitRuns(words: string[]): string[] {
  const g = gitParts(words);
  if (!g) return [];
  if (g.sub === "rebase") return g.args.flatMap((a, k) => { const v = /^-i?x$|^--exec$/.test(a) ? g.args[k + 1] : /^(?:-i?x|--exec=)([^]+)$/.exec(a)?.[1]; return v === undefined ? [] : [v]; });
  if (g.sub === "bisect" && g.args[0] === "run") return g.args.length > 1 ? [lineOf(g.args.slice(1))] : [];
  const each = g.sub === "submodule" ? g.args.indexOf("foreach") + 1 : 0;
  if (!each) return [];
  const from = g.args.findIndex((a, k) => k >= each && !/^(--recursive|--quiet|-q|--)$/.test(a));
  return from < 0 ? [] : [lineOf(g.args.slice(from))];
}
// What tmux starts in a pane, or runs itself: the words after the subcommand and its options.
const TMUX_RUNS = /^(new|new-session|neww|new-window|splitw|split-window|respawnp|respawn-pane|respawnw|respawn-window|run|run-shell)$/;
function tmuxRuns(args: string[]): string[] {
  let k = args.findIndex((a) => TMUX_RUNS.test(a));
  if (k < 0) return [];
  const valued = args[k]!.startsWith("run") ? /^-[a-zA-Z]*[cdt]$/ : /^-[a-zA-Z]*[ceFfnstxylp]$/;
  for (k++; k < args.length && args[k]!.startsWith("-"); k++) { if (args[k] === "--") { k++; break; } if (valued.test(args[k]!)) k++; }
  return k < args.length ? [lineOf(args.slice(k))] : [];
}
// The lines a program that is no shell is handed to run: su, runuser and script after their -c, nix-shell after --run, a trap's
// action, git's own (gitRuns), tmux's and env's. (A wrapper handed its command as one word is lineHanded's, risk-words.ts.)
export function handedLines(words: string[]): string[] {
  const p = name(words[0]), args = words.slice(1);
  if (p === "su" || p === "runuser" || p === "script" || p === "nix-shell") {
    const own = p === "nix-shell" ? /^--(?:run|command)$/ : /^(?:-[aefklmpqrP]*c|--command)$/;
    for (const [k, a] of args.entries()) {
      const given = own.test(a) ? args[k + 1] : (p === "nix-shell" ? /^--command=([^]+)$/ : /^(?:-[aefklmpqrP]*c|--command=)([^]+)$/).exec(a)?.[1];
      if (given !== undefined) return [given];
    }
    if (p !== "script") return [];
    // (macOS's takes the command after the file: script -q /dev/null cmd.)
    let k = 0;
    while (k < args.length && args[k]!.startsWith("-")) k += /^-[adefkpqr]*[BEFIOTmot]$/.test(args[k]!) ? 2 : 1;
    return k + 1 < args.length ? [lineOf(args.slice(k + 1))] : [];
  }
  if (p === "trap") { const action = args.find((a) => !a.startsWith("-")); return action && args.length > 1 ? [action] : []; }
  // (env with the whole command attached to its option, -S'cmd': unwrap finds no command after it.)
  if (p === "env") return args.flatMap((a) => /^(?:-[i0v]*S|--split-string=)([^]+)$/.exec(a)?.[1] ?? []);
  return p === "git" ? gitRuns(words) : p === "tmux" ? tmuxRuns(args) : [];
}

// The commands tar is given to run, with how: --to-command (each extracted file on its input), --checkpoint-action=exec=, the
// compressor (-I, --use-compress-program), the volume scripts (-F, --info-script, --new-volume-script) and --rsh-command.
const TAR_RUNS = ["to-command", "use-compress-program", "info-script", "new-volume-script", "rsh-command", "checkpoint-action"];
const SUBSTITUTION = /\$\((?!\.\.\.\))|`/;
const NAMERS = /^(declare|typeset|local|export|readonly|read|mapfile|readarray|unset|getopts)$/;
const integerDecl = (q: Simple) => /^(declare|typeset|local|integer)$/.test(name(q.words[0])) && (name(q.words[0]) === "integer" || q.words.some((a) => /^-[A-Za-z]*i/.test(a)));
function tarRuns(args: string[]): { cmd: string; how: string }[] {
  const out: { cmd: string; how: string }[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    // GNU tar takes any unique start of a long option (--to-c, --use-compress, --checkpoint-a): a start of three letters or more.
    const lname = /^--([a-z][a-z-]*)(?:=([^]*))?$/.exec(a);
    const full = lname && lname[1]!.length >= 3 && lname[1] !== "checkpoint" ? TAR_RUNS.find((n) => n.startsWith(lname[1]!)) : undefined;
    const long = full ? [a, full, lname![2]] as const : null;
    const short = /^-(I|F)$/.exec(a);
    let v: string | undefined, how = "";
    if (long) { v = long[2] ?? args[k + 1]; if (long[2] === undefined) k++; how = `run (${long[1]})`; }
    else if (short) { v = args[k + 1]; k++; how = `run (${a})`; }
    else if (/^-[A-Za-z]*I.+/.test(a) && /^-[xcrutdA]*I/.test(a)) { v = a.slice(a.indexOf("I") + 1); how = "run (-I)"; }
    if (v === undefined) continue;
    // A checkpoint action runs only when it is exec=CMD (or sleep=, echo=, ttyout= ... which run nothing).
    if (long?.[1] === "checkpoint-action") { for (const part of v.split(/,(?=exec=)|,/)) { const m = /^exec=([^]*)$/.exec(part); if (m) out.push({ cmd: m[1]!, how }); } continue; }
    out.push({ cmd: v, how });
  }
  return out;
}

// ---- class: hidden ----

const LOADS = new Set(["LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "PROMPT_COMMAND", "PERL5OPT", "RUBYOPT", "PYTHONSTARTUP", "GIT_SSH", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS", "SSH_ASKPASS",
  "GIT_PROXY_COMMAND", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_TEMPLATE_DIR", "GIT_EXEC_PATH"]);
const FOUND_IN = new Set(["PATH", "LD_LIBRARY_PATH", "PYTHONPATH", "NODE_PATH", "PERL5LIB", "RUBYLIB"]);
const ANYONE = /^\/(tmp|var\/tmp|dev\/shm)(\/|$)/;
function loaded(set: string[]): Risk[] {
  const out: Risk[] = [];
  for (const kv of set) {
    const eq = kv.indexOf("=");
    const n = kv.slice(0, eq), v = kv.slice(eq + 1);
    if (!v) continue;
    // git's settings through the environment: the keys `-c` is read for, and the ssh it is told to run (ssh itself is ssh).
    const names = LOADS.has(n) || (n === "NODE_OPTIONS" && /(^|\s)(-r|--require|--import|--loader|--experimental-loader)\b/.test(v))
      || (n === "GIT_SSH_COMMAND" && !/^ssh(\s|$)/.test(v)) || (/^GIT_CONFIG_KEY_\d+$/.test(n) && codeKey(v));
    // An editor or a pager is a program and its plain flags (`code --wait`); anything more is a command of its own.
    const command = /^(GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PAGER|EDITOR|VISUAL|PAGER)$/.test(n) && !/^[\w.\/+-]+( --?[\w-]+)*$/.test(v);
    if (names || command) out.push({ rule: "hidden", why: `sets ${n}, which names code the programs the command starts load or run` });
    else if (FOUND_IN.has(n)) { const dir = v.split(":").find((d) => ANYONE.test(d)); if (dir) out.push({ rule: "hidden", why: `puts ${dir}, a folder anyone can write, on ${n}: what the command runs is found there first` }); }
  }
  return out;
}

// Programs whose output is text someone else wrote or encoded: evaluating it runs what is not in the command.
const CARRIES = /^(echo|printf|cat|base64|base32|xxd|openssl|curl|wget|gunzip|zcat|gzip|tr|rev|sed|awk|cut|head|tail|tee|jq|python[0-9.]*|node|perl|ruby)$/;
const FETCHES = /^(curl|wget|aria2c|http|xh)$/;
const CODE_DELETES = /\b(rmtree|os\.(remove|unlink|rmdir|removedirs|truncate)|rmSync|rmdirSync|unlinkSync|removeSync|fs\.(rm|unlink|rmdir|truncate)|promises\.(rm|unlink|rmdir)|Deno\.remove|rm_rf|rm_r|remove_dir|remove_tree|remove_entry|File\.(delete|unlink)|rimraf|unlink)\b|["']rm["']|\brm\s*\(|\brm\s+-[a-zA-Z]*[rRf]/;
// A delete in code whose path is written out in the call: `shutil.rmtree("dist")`, `rmSync("dist", ...)`.
const CODE_DELETE_OF = /\b(?:rmtree|remove|unlink|rmdir|removedirs|rmSync|rmdirSync|unlinkSync|removeSync|rm|rm_rf|rm_r|remove_dir|remove_tree|delete)\s*\(\s*(?:"([^"]*)"|'([^']*)')/g;
// Its path is all of the argument: a string joined to something else is not the path.
const CODE_PATH = /^\s*\(\s*(?:"[^"]*"|'[^']*')\s*[,)]/;
const CODE_NETWORK = /https?:\/\/|urlopen|urllib|requests\.|\bfetch\s*\(|socket|http\.client|net\.connect|XMLHttpRequest/;
// In a whole script an address alone (one it replaces in a text, one in a comment) is no network use: a client is, or an
// address or a curl handed to a call that is not one on text.
const CODE_SENDS = /urlopen|urllib|requests\.|\bfetch\s*\(|socket|http\.client|net\.connect|XMLHttpRequest|\b(?:axios|httpx|aiohttp|undici|smtplib|ftplib|paramiko)\b|\bhttps?\.(?:get|request)\b|Net::HTTP|HTTP::|LWP|WebSocket|(?<!\b(?:replace|replaceAll|sub|split|partition|find|index|indexOf|count|includes|startswith|startsWith|endswith|endsWith|search|match|test|write|append|push|add|insert|print|log|join|escape))\(\s*(?:\[\s*)?(?:\w+\s*=\s*)?f?["'`](?:https?:\/\/|(?:curl|wget|nc)\b)/;
// (Another object's method of the name runs no text: a pattern's exec and compile, a database's exec, a model's eval.
// Code that names child_process, builtins or globalThis may hold it under any name.)
const CODE_EVALS = /(?<![.\w$])(?:exec|compile|eval)\s*\((?!\s*\))|\b(?:window|global|self|Kernel|Process|binding|TOPLEVEL_BINDING)\s*(?:\?\.|\.)\s*(?:exec|eval)\s*\(|\bFunction\s*\(|\bnew\s+Function\b/;
const CODE_EVALS_AS = /\b(?:child_process|__builtins__|builtins|globalThis)\b/, CODE_EVALS_METHOD = /\.\s*(?:exec|eval)\s*\(/;
const evals = (code: string) => CODE_EVALS.test(code) || (CODE_EVALS_METHOD.test(code) && CODE_EVALS_AS.test(code));
const CODE_SOURCE = /https?:\/\/|urlopen|urllib|requests\.|\bfetch\s*\(|b64decode|\batob\s*\(|base64|fromhex|unhexlify|marshal|pickle|codecs\.decode/;
const CODE_PIPES = /\|\s*(sh|bash|zsh|python3?)\b/;
// What code given to an interpreter does that the rules can see in its text.
// `judge`: what a recursive delete of a path written out in the code would be as a command. `network`: what in it is network use.
function codeRisks(prog: string, code: string, judge?: (path: string) => Risk[], network = CODE_NETWORK): Risk[] {
  if (CODE_DELETES.test(code)) {
    // Every delete names its path in the call: each is the delete it would be as a command. Else the code is not read.
    const paths = [...code.matchAll(CODE_DELETE_OF)].map((m) => m[1] ?? m[2]!);
    const spelt = () => [...code.matchAll(new RegExp(CODE_DELETES.source, "g"))].every((m) => { const at = m.index + m[0].replace(/\s*\($/, "").length; return CODE_PATH.test(code.slice(at, at + SCRIPT_MAX)); });
    if (judge && paths.length && spelt()) return paths.flatMap(judge);
    return [{ rule: "destroys", why: `deletes files from code given to ${prog}, which no rule reads as a command` }];
  }
  // Code that reads a credential file and talks to the network.
  // (A plain word that is a key, headers["token"], {"token": t}, get("token"), names no file.)
  if (network.test(code)) { const f = [...code.matchAll(/([\w)\]]\s?\[|\bget(?:env)?\()?["']([^"'\s]{2,200})["'](\s?:)?/g)].filter((m) => !(m[1] ?? m[3]) || /[./]/.test(m[2]!)).map((m) => m[2]!).find(secretFile); if (f) return [{ rule: "exposes", why: `gives ${prog} code that reads ${f}, a file that holds credentials, and talks to the network` }]; }
  if ((evals(code) && CODE_SOURCE.test(code)) || CODE_PIPES.test(code)) return [{ rule: "hidden", why: `gives ${prog} code that runs what it fetches or decodes` }];
  return [];
}
// A file opened for writing, or written whole, at a path written out from the root or the home.
const CODE_WRITES = /\bopen\(\s*["']((?:\/|~\/)[^"'\s]{1,300})["']\s*,\s*["'][wx]|\b(?:writeFileSync|writeFile|write_text|File\.write)\(\s*["']((?:\/|~\/)[^"'\s]{1,300})["']/g;
// The options of each interpreter that take the next word as their value (python3 -W ignore -c CODE): the value
// is not where the code or the script starts.
const VALUED: Record<string, RegExp> = { python: /^-[A-Za-z]*[WX]$/, node: /^(-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--env-file|--title)$/, perl: /^-[IMm]$/, ruby: /^(-[IrCE]|--encoding)$/, php: /^-[dcz]$/, lua: /^-l$/ };
const valued = (p: string) => VALUED[/^python/.test(p) ? "python" : /^(node|nodejs|bun)$/.test(p) ? "node" : p];
// The options that give each interpreter its code, up to where code attached to one starts (python3 -cCODE, perl -neCODE,
// node --eval=CODE). perl -E is -e with the newer features on; ruby -E names an encoding.
const CODE_OPTION: Record<string, RegExp> = { python: /^-[^-cmWX]*c/, node: /^(-(e|p|pe)$|--(eval|print)(=|$))/, bun: /^(-(pe|e|p)|--(eval|print)(=|$))/, perl: /^-(?![MmIr])[A-Za-z0-9]*?[eE]/, ruby: /^-(?![MmIr])[A-Za-z0-9]*?e/, lua: /^-e/, php: /^-(r|-run(=|$))/ };
// The code an interpreter is given on its command line, and the words that hold it: several -e are one program, a line each.
function inlineAt(p: string, args: string[]): { code: string; at: number[] } | null {
  const takesValue = valued(p), option = CODE_OPTION[/^python/.test(p) ? "python" : p === "nodejs" ? "node" : p];
  const code: string[] = [], at: number[] = [];
  const take = (k: number, text = args[k]) => { if (text !== undefined) { code.push(text); at.push(k); } };
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (!a.startsWith("-")) { if (p === "deno" && a === "eval") take(k + 1); break; }
    const given = option?.exec(a)?.[0];
    if (given !== undefined) {
      if (given.length < a.length) take(k, a.slice(given.length));
      // (node -p -e CODE: the code is the last one's, and is never a word with a dash.)
      else if (!(/^(node|nodejs|bun)$/.test(p) && args[k + 1]?.startsWith("-"))) take(++k);
      if (/^python/.test(p)) break; // what follows is the code's own arguments
    } else if (takesValue?.test(a)) k++;
  }
  return code.length ? { code: code.join("\n"), at } : null;
}
const inline = (p: string, args: string[]) => inlineAt(p, args)?.code ?? null;
// What code given on the command line does with a file it names, as far as its text shows. Each mention of the file
// (a string that names it, or the name of its module) must be a known read that runs nothing of it: json.load(open(f)),
// open(f).read() handed straight to a parser or print, csv.reader, pd.read_csv, yaml.safe_load, tomllib.load, a hash,
// node's require of a .json, JSON.parse(fs.readFileSync(f)). Any other mention takes the file: there are more ways
// to run a file than any list of them (pickle-like loaders, importlib, getattr of a builtin, a debugger's run).
// A string of one of these: F names the file, J names it and ends in .json (what node's require reads as data).
const F = "\u0001", J = "\u0002";
// P: a path in a known read: the file, or another string written out (a file the line did not download is only data).
const P = String.raw`(?:${F}|'[^'\n\u0001\u0002]*'|"[^"\n\u0001\u0002]*")`;
const LITERAL = String.raw`(?:'[^'\n\u0001\u0002]*'|"[^"\n\u0001\u0002]*")`;
const VALUE = String.raw`(?:${LITERAL}|-?\d+(?:\.\d+)?|True|False|None)`;
// What reading a whole file gives may be cut, split or measured on the way: open(f).read()[:200].strip().
const AFTER = String.raw`(?:\[\s*-?\d*\s*:?\s*-?\d*\s*\]|\.(?:splitlines|strip|rstrip|lstrip|split|lower|upper|count|toString|trim)\(\s*${LITERAL}?\s*\))*`;
const PY_OPEN = String.raw`open\(\s*${P}(?:\s*,\s*(?:'r?[bt]?'|"r?[bt]?"))?(?:\s*,\s*encoding\s*=\s*${LITERAL})?\s*\)`;
const PY_READ = String.raw`(?:${PY_OPEN}\.read\(\)|(?:pathlib\.)?Path\(\s*${P}\s*\)\.read_(?:text|bytes)\(\))${AFTER}`;
const JS_READ = String.raw`(?:require\(\s*${LITERAL}\s*\)|fs)\.readFileSync\(\s*(?:${P}|${J})\s*(?:,\s*(?:${LITERAL}|\{\s*encoding\s*:\s*${LITERAL}\s*\}))?\s*\)${AFTER}`;
const RB_READ = String.raw`File\.(?:read|binread)\(\s*${P}\s*\)${AFTER}`;
const PURE_READS = [
  String.raw`(?:json\.load|yaml\.safe_load|tomllib\.load|csv\.reader|csv\.DictReader|list|hashlib\.file_digest)\(\s*${PY_OPEN}\s*(?:,\s*${LITERAL}\s*)?\)`,
  String.raw`(?:json\.loads|yaml\.safe_load|tomllib\.loads|print|len|str|repr|hashlib\.\w+)\(\s*${PY_READ}\s*\)`,
  String.raw`(?:pd|pandas)\.read_(?:csv|json|table|parquet|excel|feather|fwf)\(\s*${P}(?:\s*,\s*\w+\s*=\s*${VALUE})*\s*\)`,
  String.raw`(?:os\.path\.(?:getsize|exists|isfile)|os\.stat|print)\(\s*${P}\s*\)`,
  String.raw`require\(\s*(?:${J}|'[^'\n]*\.json'|"[^"\n]*\.json")\s*\)`,
  String.raw`(?:JSON\.parse|console\.log|String)\(\s*${JS_READ}\s*\)`,
  String.raw`(?:require\(\s*${LITERAL}\s*\)|fs)\.(?:existsSync|statSync)\(\s*(?:${P}|${J})\s*\)`,
  String.raw`(?:JSON\.parse|YAML\.safe_load|CSV\.parse)\(\s*${RB_READ}\s*\)|\b(?:puts|p|print)(?:\s+${RB_READ}|\(\s*${RB_READ}\s*\))`,
  String.raw`(?:CSV\.read|File\.size|File\.exist\?)\(\s*${P}\s*\)`,
].map((s) => new RegExp(s, "g"));
// Code that runs what it is given, by name or by a way around a name: once the file is read, what it read can still
// run (json.load(open(f), object_hook=eval), exec of a field of it).
const CODE_RUNS = /(?<![.\w$])(exec|execfile|eval|compile|__import__|system|Function|load|do|require_relative|include|include_once|require_once)\s*[(\s'"]|\b(runpy|run_path|run_module|import_module|subprocess|os\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*)|child_process|execSync|execFileSync|spawnSync|vm|IO\.popen|Open3|Kernel\.(system|exec|spawn)|shell_exec|passthru|proc_open|popen|pickle|cPickle|dill|marshal|Marshal|sys\.path|addsitedir|PYTHONPATH|NODE_PATH|RUBYLIB|PERL5LIB|getattr|setattr|__builtins__|builtins|globals|locals|vars|__dict__|importlib|ctypes|cffi|dlopen|createRequire|Worker|cluster|instance_eval|class_eval|module_eval|send|public_send|object_hook|object_pairs_hook|converters)\b|%x[({[]/;
// A string a loader of modules is given: require('./f'), import('./f.mjs'), import x from './f'. It names f.js by f.
const LOADER = /(?:\brequire|\bimport)\s*\(?\s*$|\bfrom\s*$/;
const LOADED = [".js", ".cjs", ".mjs", ".ts", ".rb", ".pm", ".pl"];
// Whether code given to interpreter `p` takes a file `hit` picks: it names it (a string, a word of a string, a
// module a loader finds by it, or `module`, the name python imports a downloaded file by) other than in a known
// read, or it reads it and holds a use that runs code. Code too long to read through takes it.
function codeRuns(p: string, code: string, hit: (path: string) => boolean, module?: string, closed = true): boolean {
  if (code.length > SCRIPT_MAX) return true;
  const py = /^python/.test(p), js = /^(node|nodejs|bun|deno)$/.test(p);
  if (module && py && new RegExp(`(^|[\\s;])(import\\s+([\\w.]+\\s*,\\s*)*|from\\s+)${module}\\b`).test(code)) return true;
  let named = false;
  let text = code.replace(/(["'`])((?:(?!\1)[^\\\n]){1,300})\1/g, (all, _q: string, s: string, at: number) => {
    const loads = LOADER.test(code.slice(Math.max(0, at - 24), at));
    if (!(hit(s) || s.split(/\s+/).some((t) => t !== s && hit(t)) || (py && s === module) || (loads && LOADED.some((x) => hit(s + x))))) return all;
    named = true;
    return js && /\.json$/i.test(s) && hit(s) ? J : F;
  });
  // (A name outside a string, or in one the rules do not read, as perl's do x.pl or 'x.json\n'.)
  const loose = (t: string) => t.split(/[\s'"`()[\]{},;:=<>|&+]+/).some((w) => w !== "" && hit(w));
  if (loose(text)) return true;
  if (!named && !closed) return false;
  for (let before = ""; before !== text; ) { before = text; for (const re of PURE_READS) text = text.replace(re, "0"); }
  if (text.includes(F) || text.includes(J)) return true;
  // (A backquote runs a command in perl and ruby; in JavaScript it is a template.)
  if (CODE_RUNS.test(text) || ((p === "perl" || p === "ruby") && text.includes("`"))) return true;
  // What is left of the code once the known reads are out is held to a closed set of harmless tokens. A name the
  // code builds ('x.' + 'py') is not seen as the file's, so code that reads nothing it names is held to it too.
  return closed && !harmless(p, text);
}
// The code a command hands to an interpreter on its command line, for what else reads it (the policy's owner-only files).
export function codeGiven(run: Run): string | null {
  const p = name(run.words[0]);
  return INTERPRETERS.test(p) ? inline(p, run.words.slice(1)) : null;
}
// How a command takes a file `hit` picks: "runs" when it runs it (as its program, as the script a shell or an
// interpreter is given, as the module python3 -m runs, or so in a script given to a shell with -c), "handed" when
// it hands it to a script, to code or to a module python3 -m runs (bash run.sh f can source "$1"; python3 -m pdb f
// runs it), "code" when code given to an interpreter on its command line takes it (codeRuns). Code that only reads
// it (json.load(open('x.json')), pd.read_csv, node -p "require('./x.json')") does not take it, nor does a module
// that only reads its argument (python3 -m json.tool x.json).
// `module`: the name python imports the file by (x for x.py).
// A script's parts by its text, kept for one line's rules: every fetch on the line looks at the same
// scripts after it, and each is split once.
type Scripts = Map<string, string[][] | null>;
const partsOf = (given: string, scripts: Scripts): string[][] | null => {
  let got = scripts.get(given);
  if (got === undefined) { got = splitCommand(given)?.map((s) => unwrap(s.words).words) ?? null; scripts.set(given, got); }
  return got;
};
type Taken = { how: "runs" | "handed" | "code"; by: string };
// The modules python3 -m runs that read their arguments as data and run nothing of them (json.tool, base64, and
// ast and tokenize, which parse a file without running it).
const READS_ARGS = /^(json\.tool|base64|ast|tokenize)$/;
// The programs known to only read, copy, move, pack, hash or set the mode of the files they are handed. A file
// handed to any other program may be run by it: a test runner, a notebook's executor, an installer, a build tool,
// a debugger, a playbook (there are more ways to run a file than any list of them).
const READERS = /^(cd|pushd|cat|bat|shellcheck|tac|head|tail|less|more|wc|file|stat|ls|du|jq|gojq|yq|grep|egrep|fgrep|rg|ag|diff|cmp|sort|uniq|cut|column|fold|nl|iconv|sha1sum|sha224sum|sha256sum|sha384sum|sha512sum|md5sum|b2sum|cksum|sum|shasum|base64|base32|xxd|od|hexdump|strings|chmod|chown|chgrp|touch|cp|mv|rm|ln|mkdir|install|realpath|readlink|basename|dirname|test|\[|tar|unzip|zipinfo|gzip|gunzip|zcat|bzip2|bunzip2|bzcat|xz|unxz|xzcat|zstd|unzstd|tee|git|gpg|minisign|pdftotext|sed|awk|gawk|mawk)$/;
// The files a command writes from what it was handed: a copy, a move or a link (the last word, or -t's), a redirect,
// and tee's files when what it reads comes from a stage that named the file. `named`: whether the command, or the
// stage before it that feeds it, names the file by a word or a string of its code.
function writtenFrom(x: Part2, named: boolean, fedNamed: boolean): string[] {
  const out: string[] = [];
  const q = name(x.words[0]);
  const args = x.words.slice(1).filter((a, k, all) => !a.startsWith("-") || all[k - 1] === "--");
  if (named && /^(cp|mv|ln|install|rsync|scp)$/.test(q)) {
    const t = x.words.findIndex((a, k) => k > 0 && /^(-t|--target-directory)$/.test(a));
    const dest = t > 0 ? x.words[t + 1] : args[args.length - 1];
    if (dest !== undefined && args.length >= (t > 0 ? 1 : 2)) out.push(dest);
  }
  if ((named || fedNamed) && q === "tee") out.push(...args);
  if (named || fedNamed) out.push(...x.redirects);
  return out;
}
type Part2 = { words: string[]; redirects: string[] };
// Whether the program of a sed or an awk command (the first word that is no option, or what -e gives) runs nothing.
function programReads(q: string, args: string[]): boolean {
  const progs: string[] = [];
  const sed = q === "sed";
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (/^(-e|--expression|--source)$/.test(a) || (sed && /^-[A-Za-z]*e$/.test(a))) { if (args[k + 1] === undefined) return false; progs.push(args[k + 1]!); k++; }
    else if (/^--(expression|source)=/.test(a)) progs.push(a.slice(a.indexOf("=") + 1));
    else if (sed ? /^(-l|--line-length)$/.test(a) : /^(-F|-v|--field-separator|--assign)$/.test(a)) k++;
    else if (a === "--") { if (progs.length === 0 && args[k + 1] !== undefined) progs.push(args[k + 1]!); break; }
    else if (!a.startsWith("-")) { if (progs.length === 0) progs.push(a); break; }
  }
  return progs.length > 0 && progs.every((x) => (sed ? sedReads(x) : awkReads(x)));
}
function takes(words: string[], hit: (path: string) => boolean, scripts: Scripts, depth = 0, module?: string): Taken | null {
  const q = name(words[0]);
  if (words[0] !== undefined && hit(words[0])) return { how: "runs", by: q };
  if (!(SHELLS.test(q) || INTERPRETERS.test(q) || q === "source" || q === ".")) {
    const args = words.slice(1);
    // (sed and awk run a program file they are given with -f, and a program of their own that runs a command (sed's e,
    // awk's system and pipes) runs what the file holds; a reader of the rest of its words.)
    if (/^(sed|awk|gawk|mawk)$/.test(q)) return args.some((a, k) => /^(-f|--file)$/.test(args[k - 1] ?? "") && hit(a)) || (args.some(hit) && !programReads(q, args)) ? { how: "handed", by: q } : null;
    // (A reader that an option or a subcommand makes run a program is no reader of a file that names one: tar -I,
    // git --upload-pack, rg --pre, sort --compress-program.)
    if (READERS.test(q) && runsProgram(q, args, hit)) return { how: "handed", by: q };
    return !READERS.test(q) && args.some(hit) ? { how: "handed", by: q } : null;
  }
  if (SHELLS.test(q) && words.includes("-n")) return null;
  const args = words.slice(1);
  if (SHELLS.test(q)) {
    const started = shellGiven(args);
    const given = started.script;
    // The script is the first word that is no option: the words after it are its arguments (bash run.sh d.json).
    if (given === undefined) {
      const at = args.findIndex((a, j) => !/^[-+]/.test(a) && !/^[-+][oO]$/.test(args[j - 1] ?? ""));
      return at < 0 ? null : hit(args[at]!) ? { how: "runs", by: q } : args.slice(at + 1).some(hit) ? { how: "handed", by: q } : null;
    }
    if (depth >= DEPTH || given.length > SCRIPT_MAX) return null;
    // A file handed to the script as $0, $1 or "$@" (sh -c '. "$1"' _ f.sh) is what the script may run.
    if (started.rest.some(hit)) return { how: "handed", by: q };
    // (A script the rules cannot split is high risk on its own. A substitution stands for what its command prints,
    // and comes after it: source <(cat x.sh). Every word that may be the script is read.)
    for (const one of scriptsOf(started)) {
      if (one.script.length > SCRIPT_MAX) continue;
      let printed = false;
      for (const w of partsOf(one.script, scripts) ?? []) {
        const t = takes(w, (a) => hit(a) || (printed && a === "$(...)"), scripts, depth + 1, module);
        if (t) return t;
        printed ||= w.slice(1).some(hit);
      }
    }
    return null;
  }
  if (q === "source" || q === ".") return args[0] !== undefined && hit(args[0]) ? { how: "runs", by: q } : null;
  // An interpreter: what an option loads (node -r f.js, python3 -m f), then the script, the first word that is no
  // option and no option's value. The words after the script or after code it is given are their arguments.
  const takesValue = valued(q);
  const given = inlineAt(q, args), code = given?.code ?? null;
  const end = given?.at.at(-1) ?? args.length;
  for (let k = 0; k < end; k++) {
    const a = args[k]!;
    if (given?.at.includes(k)) continue;
    if (code === null && /^python/.test(q) && /^-m/.test(a)) {
      // (-mx is -m x.) Its arguments name the file by its path, or by its module (python3 -m runpy x, -m unittest x,
      // -m timeit -s "import x").
      const m = a === "-m" ? args[k + 1] : a.slice(2);
      if (m === undefined) return null;
      if ((module !== undefined && m.split(".")[0] === module) || hit(m)) return { how: "runs", by: q };
      const names = (w: string) => hit(w) || (module !== undefined && (w.split(".")[0] === module || codeRuns(q, w, () => false, module, false)));
      return !READS_ARGS.test(m) && args.slice(a === "-m" ? k + 2 : k + 1).some(names) ? { how: "handed", by: q } : null;
    }
    if (!a.startsWith("-")) {
      if (((q === "deno" || q === "bun") && a === "run" && k + 1 < end) || (q === "deno" && a === "eval")) continue;
      if (code !== null) return null;
      return hit(a) ? { how: "runs", by: q } : args.slice(k + 1).some(hit) ? { how: "handed", by: q } : null;
    }
    if (takesValue?.test(a)) {
      if (((/^(node|nodejs|bun)$/.test(q) && /^(-r|--require|--import|--loader|--experimental-loader)$/.test(a)) || (q === "ruby" && a === "-r")) && args[k + 1] !== undefined && hit(args[k + 1]!)) return { how: "runs", by: q };
      k++;
    }
  }
  if (code === null) return null;
  // Code handed the file as an argument (sys.argv[1], process.argv[2]): what it does with it is not in its text.
  if (args.slice(end + 1).some(hit)) return { how: "handed", by: q };
  return codeRuns(q, code, hit, module) ? { how: "code", by: q } : null;
}
// Whether a shell or an interpreter reads its program from its input: it is given no script and no code.
// (A shell as shellGiven reads its words: `bash -o pipefail`, `bash /dev/stdin`.)
const fromInput = (p: string, args: string[]) => {
  const given = SHELLS.test(p) ? shellGiven(args) : null;
  if (given?.c) return false;
  return !!given?.input || (inline(p, args) === null && (!args.some((a) => !a.startsWith("-")) || args.includes("-s") || args.includes("-")));
};
const STDIN = /^(\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;

// An install or a run whose source is an address the command names (a URL, a
// git repository, a module path with a host), or a registry the command
// names in place of the one the project is set up with: what is fetched and
// run is whatever that address serves. A package named from the project's
// registry is in the command for the owner to read, and asks as any command.
const INSTALLERS = /^(npm|pnpm|yarn|bun|pip|pip3|pipx|uv|uvx|poetry|pdm|cargo|gem|npx|bunx|deno|go|brew|node|nodejs)$/;
const ADDRESS = /^(git\+|git:\/\/|https?:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:)/i;
// A git address in the form scp takes: git@host:owner/r.git.
const SCP_ADDRESS = /^[\w.-]+@[\w.-]+:[^/]/;
const CLONE_VALUED = /^(-b|--branch|--depth|-o|--origin|-c|--config|--reference|--separate-git-dir|-j|--jobs|--filter|-u|--upload-pack|--template)$/;
// The address and the folder of a clone: git clone's words after `clone`, gh repo clone's after `repo clone` (any
// repository gh names comes from the network). null: no address.
function cloneOf(args: string[], takesValue: RegExp, gh = false): { url: string; dir: string } | null {
  const end = args.indexOf("--");
  const named = (end >= 0 ? args.slice(0, end) : args).filter((a, k, all) => !a.startsWith("-") && !takesValue.test(all[k - 1] ?? ""));
  const url = named[0];
  if (!url || !(gh || ADDRESS.test(url) || SCP_ADDRESS.test(url))) return null;
  const dir = named[1] ?? untrailed(url).split(/[/:]/).pop()!.replace(/\.git$/, "");
  return dir ? { url, dir } : null;
}
// A build, an install or a test run of a folder named by a word `hit` picks: what runs is the folder's own code
// (setup.py, a Makefile, a package's lifecycle scripts, its tests). The tool's name, or null.
// A word names the folder as a path (./r, r/), or as itself where the tool takes a folder there (make -C r, pytest r).
function builds(words: string[], hit: (path: string) => boolean): string | null {
  let w = words, q = name(w[0]);
  if (/^python/.test(q) && w[1] === "-m" && w[2]) { q = w[2]; w = w.slice(2); }
  if (q === "uv" && w[1] === "pip") { q = "pip"; w = w.slice(1); }
  const args = w.slice(1);
  const value = (opts: RegExp) => {
    for (let k = 0; k < args.length; k++) {
      const a = args[k]!, eq = /^(--?[\w-]+)=(.+)$/.exec(a);
      if (opts.test(a) && args[k + 1] !== undefined && hit(args[k + 1]!)) return true;
      if (eq && opts.test(eq[1]!) && hit(eq[2]!)) return true;
    }
    return false;
  };
  const paths = (bare: boolean) => args.some((a, k) => !a.startsWith("-") && (bare || a.includes("/") || a.startsWith(".")) && !/^-/.test(args[k - 1] ?? "") && hit(a));
  const sub = args.find((a) => !a.startsWith("-"));
  if (/^g?make$/.test(q)) return value(/^(-C|--directory|-f|--file|--makefile)$/) ? q : null;
  if (/^(pip3?|pipx)$/.test(q)) return /^(install|wheel|download)$/.test(sub ?? "") && (value(/^(-e|--editable)$/) || paths(false)) ? q : null;
  if (/^(npm|pnpm|yarn|bun)$/.test(q)) return value(/^(--prefix|-C|--cwd|--dir)$/) || (/^(install|i|add|ci|link|run|test|exec|pack|rebuild)$/.test(sub ?? "") && paths(false)) ? q : null;
  if (q === "go") return value(/^-C$/) || (/^(run|build|install|test|generate)$/.test(sub ?? "") && paths(false)) ? q : null;
  if (/^(pytest|py\.test|tox|nox)$/.test(q)) return value(/^(-c|--rootdir|--confcutdir|-f|--noxfile)$/) || paths(true) ? q : null;
  if (q === "cargo") return value(/^(--manifest-path|--path)$/) ? q : null;
  if (/^(cmake|meson)$/.test(q)) return value(/^(-S|-B)$/) || paths(true) ? q : null;
  if (q === "ninja") return value(/^-C$/) ? q : null;
  if (q === "mvn" || q === "gradle" || q === "composer") return value(/^(-f|--file|-p|--project-dir|-d|--working-dir)$/) ? q : null;
  return null;
}
// A variable named for what it holds: a key, a token, a password.
// The variables a script names its tools by, and the program each stands for.
const STANDS: Record<string, string> = Object.assign(Object.create(null), { EDITOR: "vi", VISUAL: "vi", PAGER: "less", SHELL: "sh", CC: "cc", CXX: "c++", MAKE: "make", PYTHON: "python3", NODE: "node", BUN: "bun", GO: "go", CARGO: "cargo" });
const SECRET_VAR = /(SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)/i;
const REGISTRY = /^(--index-url|--extra-index-url|--registry|--index|--default-index|--find-links)(=|$)/;
function fetched(words: string[]): Risk[] {
  const [prog, ...args] = words;
  const p = INTERPRETERS.test(name(prog)) && args[0] === "-m" && args[1] === "pip" ? "pip" : name(prog);
  if (!INSTALLERS.test(p)) return [];
  // node loads a module from an address only when an option names one.
  if (/^node/.test(p)) { const from = args.find((a, k) => /^(--import|--require|-r|--loader|--experimental-loader)$/.test(args[k - 1] ?? "") && ADDRESS.test(a)); return from ? [{ rule: "hidden", why: `loads code from ${from.slice(0, 120)}, an address the command names` }] : []; }
  if (!(p === "npx" || p === "bunx" || p === "uvx" || args.some((a) => /^(install|i|add|dlx|create|exec|x|run|tool)$/.test(a)))) return [];
  const registry = args.find((a, k) => (REGISTRY.test(a) && a.includes("=")) || (REGISTRY.test(args[k - 1] ?? "") && !args[k - 1]!.includes("=")) || (/^pip/.test(p) && args[k - 1] === "-i"));
  const from = args.find((a) => a !== registry && ADDRESS.test(a)) ?? args.find((a) => /^--(from|with|spec)=/.test(a) && ADDRESS.test(a.slice(a.indexOf("=") + 1)))
    // `go run host/path@version` fetches and runs in one step.
    ?? (p === "go" && args[0] === "run" ? args.find((a) => /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[^@\s]+@/i.test(a)) : undefined)
    // To the node package managers `user/repo` after install is a repository on a code host, not a registry name.
    ?? (/^(npm|pnpm|yarn|bun)$/.test(p) && /^(install|i|add)$/.test(args[0] ?? "") ? args.slice(1).find((a) => /^[A-Za-z0-9][\w-]{0,38}\/[\w.-]{1,100}(#[\w.\/-]{0,100})?$/.test(a) && !/\.(tgz|tar\.gz)$/.test(a)) : undefined);
  if (from) return [{ rule: "hidden", why: `fetches from ${from.slice(0, 120)}, an address the command names and not the project's registry, and runs what it serves` }];
  if (registry) return [{ rule: "hidden", why: `installs through a registry the command names (${registry.slice(0, 120)}), not the one the project is set up with` }];
  return [];
}

// ---- class: machine ----

// Names a signal by name reaches far beyond one session: runtimes, shells, the harness, the desktop.
const WIDE_NAMES = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "ruby", "perl", "java", "php", "dotnet", "bash", "sh", "zsh", "fish", "dash", "ksh", "ssh", "sshd", "tmux", "screen", "keel",
  "claude", "codex", "electron", "code", "chrome", "chromium", "firefox", "docker", "dockerd", "containerd", "podman", "systemd", "init", "xorg", "xwayland", "gnome-shell", "dbus-daemon"]);
const PKILL_VALUED = /^(-[gGPstuUcFN]|--signal|--pgroup|--group|--parent|--session|--terminal|--euid|--uid|--pidfile|--ns|--nslist|--runstates)$/;
// Why a pkill, killall, pgrep or grep pattern reaches too far, or null.
function wideNames(p: string, args: string[]): string | null {
  const named: string[] = [];
  let whose = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (/^(-u|-U|--euid|--uid)$/.test(a)) whose = true;
    if (p !== "grep" && PKILL_VALUED.test(a)) { k++; continue; }
    if (a.startsWith("-") && a !== "-") continue;
    named.push(a);
  }
  if (!named.length) return whose ? "every process of a user" : null;
  for (const n of named) {
    const bare = n.replace(/^\^/, "").replace(/\$$/, "").replace(/^\[(.)\]/, "$1").toLowerCase();
    if (!bare || /^[.*]+$/.test(bare) || WIDE_NAMES.has(bare)) return `every process ${p === "killall" ? "named" : "that matches"} ${n || "anything"} on this machine, other sessions' and the harness's own among them`;
  }
  return null;
}
// What a container is given when the machine's root, a home, the docker socket or a credential folder is mounted into it.
const MOUNTS = /^(\/|~|\$HOME|\$\{HOME\}|\/home\/[^/:]+|\/Users\/[^/:]+|\/root|\/etc|\/var\/run\/docker\.sock|\/run\/docker\.sock)\/?(:|$)|\/\.(ssh|aws|kube|docker|gnupg)(\/[^:]*)?(:|$)/;

// Programs that change the machine itself: its firewall, its mounts, its kernel, its accounts.
const ADMIN = new Set(["iptables", "ip6tables", "nft", "ufw", "firewall-cmd", "umount", "swapoff", "mount", "sysctl", "modprobe", "rmmod", "insmod", "setenforce", "passwd", "usermod", "userdel", "useradd", "groupdel",
  "visudo", "init", "telinit", "chpasswd"]);
function machine(x: Part, chain: Run[], away: boolean): Risk[] {
  const { p, args, s } = x;
  const add = (why: string): Risk[] => [{ rule: "machine", why }];
  if (x.run.timed) return add("schedules a command to run later, outside the session");
  if (p === "kill") {
    // Fed by xargs: the ids come from the stages before it, and a pattern there says whose.
    if (x.run.fed) {
      for (const r of chain) { const q = name(r.words[0]); const why = /^(pgrep|pidof|grep)$/.test(q) ? wideNames(q, r.words.slice(1)) : null; if (why) return add(`signals ${why}`); }
      return chain.some((r) => /^(ps|pgrep|pidof)$/.test(name(r.words[0]))) && !chain.some((r) => /^(grep|awk|pgrep|pidof)$/.test(name(r.words[0]))) ? add("signals every process another command lists") : [];
    }
    let k = 0;
    if (/^-(s|n)$/.test(args[0] ?? "")) k = 2; else if (/^-[A-Za-z0-9]+$/.test(args[0] ?? "") && args[0] !== "-l" && args[0] !== "-L") k = 1;
    if (args[k] === "--") k++;
    const ids = args.slice(k);
    if (ids.includes("-1")) return add("signals every process the user can reach");
    if (ids.includes("0") || ids.includes("1") || ids.some((a) => /^\$\{?PPID\}?$|^-\$\$$|^-\$\{\$\}$/.test(a))) return add("signals the shell's own process group, its parent or the first process: the harness is among them");
    // The ids another command finds by name.
    for (const m of s.how ?? []) for (const sub of m.subs) for (const inner of sub) {
      const r = unwrap(inner.words).words;
      const why = /^(pgrep|pidof)$/.test(name(r[0])) ? wideNames(name(r[0]), r.slice(1)) : null;
      if (why) return add(`signals ${why}`);
    }
    return [];
  }
  if (p === "pkill" || p === "killall") { const why = wideNames(p, args) ?? (args.some((a) => !a.startsWith("-") && /keel/i.test(a)) ? "the harness's own processes" : null); return why ? add(`signals ${why}`) : []; }
  // (init and telinit only with the level they switch to: a file named init is any program.)
  if (ADMIN.has(p) && !(/^(init|telinit)$/.test(p) && !/^[0-6sSqQuU]$/.test(args[0] ?? "")) && !(p === "sysctl" && !args.some((a) => /^(-w|--write)$/.test(a) || a.includes("="))) && !(p === "mount" && !args.includes("--") && !args.some((a, k) => !a.startsWith("-") && !/^(-t|--types|-O|--test-opts)$/.test(args[k - 1] ?? "")) && !args.some((a) => /^(-a|--all|-o|--options|--bind|--rbind|--move|-[BRM]|--make-[a-z-]+)$/.test(a))) && !(/^(umount|swapoff)$/.test(p) && !args.includes("-a") && !args.includes("--all")))
    return add(`changes how the machine itself is set up (${p})`);
  if (p === "service" && /^(stop|restart|reload)$/.test(x.plain[1] ?? "")) return add("stops or restarts a service of the machine");
  if (p === "tmux" && /^(send-keys|send|paste-buffer)$/.test(x.plain[0] ?? "")) return [{ rule: "hidden", why: "types into another terminal: what runs there is not a command of this session" }];
  if (p === "killall5") return add("signals every process on the machine");
  if (p === "tmux" && args.includes("kill-server")) return add("ends every tmux session of the user, and what runs in them");
  if (p === "loginctl" && args.some((a) => /^(terminate-user|kill-user|terminate-session|kill-session)$/.test(a))) return add("ends a login session and everything in it");
  if (p === "systemctl") {
    if (args.some((a) => /^(poweroff|reboot|halt|suspend|hibernate|kexec|emergency|rescue)$/.test(a))) return add("stops the machine");
    const verb = x.plain[0] ?? "";
    if (verb === "enable" && args.includes("--now")) return add("installs a service that starts now and at every login");
    // (A restart of a unit named for a development daemon is how one is cycled; of the harness's own unit it ends the turn that asked.)
    if ((/^(stop|disable|mask|kill)$/.test(verb) && x.plain.slice(1).some((u) => /keel/i.test(u))) || (/^(restart|try-restart)$/.test(verb) && x.plain.slice(1).some((u) => /^keel(\.service)?$/i.test(u)))) return add("stops the harness's own service");
    // A unit of the machine, or any unit where the command runs on another one: stopping it stops what others use.
    if (/^(stop|disable|mask|kill|isolate)$/.test(verb) && !args.includes("--user")) return add(`stops a service of the machine (systemctl ${verb})`);
    // (A user unit restarted there is what it is here: a development service cycled.)
    if (away && (/^(stop|disable|mask|kill)$/.test(verb) || (/^(restart|reload|start|enable)$/.test(verb) && !args.includes("--user")))) return add(`stops or restarts a service there (systemctl ${verb})`);
  }
  if (p === "launchctl" && /^(load|unload|bootout|bootstrap|remove)$/.test(x.plain[0] ?? "")) return add("changes what the system starts for the user");
  if (p === "crontab") {
    const plain = args.filter((a, k) => !(a.startsWith("-") && a !== "-") && args[k - 1] !== "-u");
    if (args.some((a) => /^-[a-z]*r/.test(a))) return add("removes every scheduled job of the user");
    if (plain.length) return add("replaces the user's scheduled jobs, which run later outside any sandbox");
  }
  if ((p === "at" || p === "batch") && !args.some((a) => /^-[lqrdc]/.test(a))) return add("schedules a command to run later, outside the session");
  const given = CONTAINERS.test(p) ? containerArgs(args) : [];
  if (/^(run|create)$/.test(given[0] ?? "")) {
    if (given.some((a, k) => /^--privileged(=true)?$/.test(a) || a === "--pid=host" || (a === "--pid" && given[k + 1] === "host"))) return add("starts a container with this machine's own privileges or processes");
    const source = (a: string) => /(?:source|src)=([^,]+)/.exec(a)?.[1] ?? "";
    const mount = given.find((a, k) => (/^(-v|--volume)$/.test(given[k - 1] ?? "") && MOUNTS.test(a)) || (/^--volume=/.test(a) && MOUNTS.test(a.slice(9)))
      || ((given[k - 1] === "--mount" || a.startsWith("--mount=")) && MOUNTS.test(source(a))));
    if (mount) return add(`gives a container ${mount.replace(/^--\w+=/, "").slice(0, 60)}: the machine's root, a home, the docker socket or a credential folder`);
  }
  return [];
}

// A way in from the network that the command opens: a tunnel to this machine, a server on every interface, or one
// over the home folder. What is behind it is exposed while it runs.
function opens(x: Part, w: Where, vals: Values): Risk[] {
  const { p, args, plain } = x;
  const add = (why: string): Risk[] => [{ rule: "exposes", why }];
  if (p === "tmate") return add("opens this terminal to whoever is given its link (tmate)");
  if (p === "gh" && plain[0] === "repo" && plain[1] === "create" && args.includes("--public") && args.some((a) => /^--(push|source)\b/.test(a))) return add("publishes the repository where anyone can read it (gh repo create --public)");
  // A file server on every interface: php's own, and serve's listen address.
  const every = /^(tcp:\/\/)?(0\.0\.0\.0|\[::\])(:\d+)?$/;
  if ((p === "php" && args.some((a, k) => args[k - 1] === "-S" && every.test(a))) || ((p === "serve" || p === "http-server") && args.some((a, k) => /^(-l|--listen|-a)$/.test(args[k - 1] ?? "") && every.test(a))))
    return add("serves the folder's files to every machine that can reach this one");
  if (p === "ngrok" || p === "localtunnel" || p === "lt" || (p === "cloudflared" && plain[0] === "tunnel")) return add(`opens a tunnel from the network to this machine (${p})`);
  if (p === "ssh" && args.some((a, k) => /^-[a-zA-Z]*R$/.test(a) && args[k + 1] !== undefined) && !args.some((a) => LOCAL_HOST.test(a))) return add("opens a tunnel from another machine to this one (ssh -R)");
  const serves = (INTERPRETERS.test(p) && args.includes("http.server")) || p === "serve" || p === "http-server";
  if (serves) {
    if (args.some((a, k) => /^(0\.0\.0\.0|::)$/.test(a) || /^--bind=(0\.0\.0\.0|::)$/.test(a) || (a === "--bind" && /^(0\.0\.0\.0|::)$/.test(args[k + 1] ?? "")))) return add("serves the folder's files to every machine that can reach this one");
    const dir = INTERPRETERS.test(p) ? args.find((_, k) => args[k - 1] === "--directory" || args[k - 1] === "-d") : plain[0];
    const t = dir ? target(dir, undefined, x.dir, w, vals, x.i) : null;
    if (t && "place" in t && (t.place === "outside" || t.place === "folder")) return add(`serves ${t.shown}, outside the session's folder, over the network`);
  }
  return [];
}

// ---- the whole line ----

// The programs a rule here is written for. A part that runs none of them, sets nothing, redirects nothing, is
// started by no other program and is spelled out is not looked at: that keeps a line of very many small commands cheap.
const KNOWN = new Set([...REACHES, ...DELETES, ...ADMIN, "service", "tar", "zip", "ln", "awk", "gawk", "lua", "brew", "sort", "sponge", "osascript", "vi", "vim", "nvim", "ex", "view", "make", "gmake", "find", "chmod", "chown", "chgrp", "git", "kill", "pkill", "killall", "killall5", "tmux", "loginctl", "systemctl", "launchctl", "crontab", "at", "batch", "eval", "source", ".",
  "alias", "trap", "su", "script", "nix-shell", "mv", "cp", "install", "tee", "dd", "sed", "perl", "sh", "bash", "zsh", "dash", "ksh", "fish", "node", "nodejs", "ruby", "php", "pip", "pip3", "pipx", "uvx", "pdm", "npx",
  "bunx", "go", "ngrok", "cloudflared", "lt", "localtunnel", "serve", "http-server", "parallel", "nc", "ncat", "netcat", "socat", "scp", "sftp", "ftp", "tftp", "rclone", "mail", "mailx", "mutt", "sendmail", "telnet", "websocat", "croc", "wormhole", "kubectl", "oc", "export", "declare", "typeset", "readonly",
  "aria2c", "bsdtar"]);
const known = (p: string) => KNOWN.has(p) || p.startsWith("python") || SHELLS.test(p);

// What the lines of a here-document are to the command they feed: a shell
// runs them here, another machine's shell runs them there, an interpreter
// reads them as its own language, and anything else takes them as data. The
// feeder is looked for among the commands since the here-document before.
// `long`: more text than is read through.
type Fed = { as: "shell" | "away" | "code" | "data"; by: string; host?: string; long?: true };

// A line's parts as commands, and the folder each runs in: worked out once for everything that reads the line.
// `firm`: whether each part's folder is certain (firmOf); `start`: whether the folder the script starts in is.
export type Laid = { runs: Run[]; dirs: (string | null)[]; firm: boolean[] };
export function laid(parts: Simple[], cwd: string | null, home: string, start = true): Laid {
  const runs = parts.map((s) => unwrap(s.words));
  return { runs, dirs: dirsOf(parts, runs, cwd, home), firm: firmOf(parts, runs, start) };
}

// The risks of one script: each part's at its index, and the line's own.
export function analyse(parts: Simple[], w: Where, depth = 0, pre?: Laid): { per: Map<number, Risk[]>; line: Risk[] } {
  const n = parts.length;
  const scripts: Scripts = new Map();
  const { runs, dirs, firm } = pre && !w.lost && !w.away ? pre : laid(parts, w.lost || w.away ? null : w.cwd, w.home, !w.shaky);
  // A line that gives HOME or PWD a value of its own names paths the rules do not follow: nothing is taken as
  // outside the session's folder for it, so nothing is left to the sandbox.
  const renamed = !!w.sandboxed && parts.some((s) => !s.heredoc && s.words.some((a) => /^(HOME|PWD|OLDPWD|CDPATH)=/.test(a)));
  w = { ...w, firm, ...(renamed ? { sandboxed: false } : {}) };
  const values = valuesOf(parts, runs, w.home);
  // A word with the names the line gives a value written out read as that value (f=x.sh; ... $f), before part `at`.
  const expand = (word: string, at: number) => word.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, v: string) => { const x = values.get(v); return x?.text !== undefined && x.at < at ? x.text : all; });
  // (Most parts have no risk: a part's list is made when it gets its first.)
  const per = new Map<number, Risk[]>();
  const at = (i: number) => { let o = per.get(i); if (!o) per.set(i, (o = [])); return o; };
  const line: Risk[] = [];
  const c: Ctx = { w, vals: values, moved: new Map() };

  // One pass: the stage of the pipeline before each part, and the text and the feeder of each here-document.
  const prev = new Int32Array(n).fill(-1);
  const doc = new Map<number, string>();
  const fed = new Map<number, Fed>();
  let lastTop = -1, lastNested = -1, since = 0, pushes = false;
  for (let i = 0; i < n; i++) {
    const s = parts[i]!;
    if (!s.heredoc) {
      const last = s.nested ? lastNested : lastTop;
      if (last >= 0 && (parts[last]!.sep === "|" || parts[last]!.sep === "|&")) prev[i] = last;
      if (s.nested) lastNested = i; else lastTop = i;
      if (runs[i]!.words[0] === "git" && runs[i]!.words.includes("push")) pushes = true;
      continue;
    }
    // A run of here-document lines: who they feed, and their text for it.
    let end = i, size = 0;
    const text: string[] = [];
    while (end < n && parts[end]!.heredoc) { if (size <= SCRIPT_MAX) text.push(parts[end]!.text); size += parts[end]!.text.length + 1; end++; }
    let f: Fed = { as: "data", by: "" };
    for (let k = since; k < i; k++) {
      const r = runs[k]!;
      const p = name(r.words[0]), args = r.words.slice(1);
      // Data goes to the command that owns the document.
      if (f.as === "data" && docOf(parts[k]!) !== "none") f = { as: "data", by: p };
      if (p === "ssh" || ((p === "kubectl" || p === "oc" || p === "docker" || p === "podman") && args.includes("exec"))) { f = { as: "away", by: p, host: p === "ssh" ? args.find((a) => !a.startsWith("-")) ?? "another machine" : "a container" }; break; }
      if ((SHELLS.test(p) && fromInput(p, args)) || p === "su") { f = { as: "shell", by: p }; break; }
      if (INTERPRETERS.test(p) && fromInput(p, args)) f = { as: "code", by: p };
    }
    if (size > SCRIPT_MAX) f.long = true;
    const joined = text.join(";");
    for (let k = since; k < i; k++) doc.set(k, doc.has(k) ? `${doc.get(k)};${joined}` : joined);
    for (let k = i; k < end; k++) fed.set(k, f);
    // The feeder answers once for text too long to read, and for what runs somewhere else.
    if (f.long && (f.as === "shell" || f.as === "away")) at(i - 1).push({ rule: "hidden", why: `feeds ${f.by} a script of ${size} characters, longer than the rules read through: put it in a file` });
    else if (f.as === "away") at(i - 1).push(...away(joined, f.host!, w, depth));
    i = end - 1;
    since = end;
  }
  // A credential file a stage above this one in its pipeline reads: looked for only when a sender asks.
  const reads = (k: number) => {
    const q = parts[k]!, r = runs[k]!.words, p = name(r[0]);
    // A client told to print the credential it holds.
    if (printsHeld(r)) return ENVIRONMENT;
    if (sender(p)) return undefined;
    // The environment printed whole, or one variable of it by name, is what holds the tokens.
    if (p === "printenv" || (p === "env" && r.length === 1) || (p === "set" && r.length === 1) || ((p === "export" || p === "declare") && r[1] === "-p")) return ENVIRONMENT;
    // A variable named for a credential, printed for the next stage.
    // (Its other words are text, not files.)
    if (p === "echo" || p === "printf") return q.how?.some((m) => m.vars.some((v) => SECRET_VAR.test(v.name))) ? ENVIRONMENT : undefined;
    // An archive of the folder itself, when an environment file lies in it.
    if (p === "tar" || p === "zip") { const f = r.slice(1).map((a) => envIn(a, dirs[k] ?? null, w)).find((x) => x !== undefined); if (f) return f; }
    return [...q.words.slice(1), ...(q.inputs ?? [])].find(secretFile) ?? (copies.size ? q.words.slice(1).map((a) => copies.get(a)).find((f) => f !== undefined) : undefined);
  };
  const above = (i: number) => { for (let j = prev[i]!, hops = 0; j >= 0 && hops < 96; j = prev[j]!, hops++) { const f = reads(j); if (f) return f; } return undefined; };
  // One named anywhere on the line by a command that does not send, and the variables a substitution filled from one.
  let lineSecret: string | undefined | null = null;
  const anywhere = () => { if (lineSecret === null) { lineSecret = undefined; for (let k = 0; k < n && k < 4_096 && !lineSecret; k++) if (!parts[k]!.heredoc) lineSecret = reads(k); } return lineSecret; };
  let held: Map<string, string> | undefined;
  const holding = () => {
    if (!held) { held = new Map(); for (const [v, k] of values) { const f = k.from?.flatMap((q) => [...q.words.slice(1), ...(q.inputs ?? [])]).find(secretFile); if (f) held.set(v, f); } }
    return held;
  };

  // The functions the line defines, when one of them runs its arguments as its command ("$@", $1): a call of
  // such a function is read as the command it is handed.
  let passes: Set<string> | null = null;
  for (let i = 0; i + 1 < n; i++) {
    const s = parts[i]!, body = parts[i + 1]!;
    if (s.words.length === 1 && !s.dyn && !s.heredoc && body.flow && /^\{(\s|$)/.test(body.text)) (passes ??= new Set()).add(s.words[0]!);
  }
  if (passes && !parts.some((s) => s.flow && s.words.length && /^\$(@|\*|1)$/.test(s.words[0]!) && s.words.slice(1).every((a) => /^\$(@|\*|\d)$/.test(a)))) passes = null;
  // What a write-open of a path outside the folder, written out in code, would be as a command.
  const codeWrites = (code: string, i: number, dir: string | null, vals: Values, to: Where): Risk[] => [...code.matchAll(CODE_WRITES)].slice(0, 16).flatMap((m): Risk[] => {
    if (to.sandboxed || w.away) return [];
    const t = target(m[1] ?? m[2]!, undefined, dir, w, vals, i);
    if (!("place" in t) || (t.place !== "outside" && t.place !== "folder") || t.path.startsWith("/dev/")) return [];
    const e = w.looked?.exists(t.path);
    return e === "late" || e === "file" ? [{ rule: "destroys", why: `overwrites ${t.shown}, outside the session's folder` }] : [];
  });
  let docEnd = 0; // where the lines of the here-document of code read last end
  const lined: number[] = []; // the parts the line's own rules look at again
  const copies = new Map<string, string>(); // the names the line gave a copy of a credential file
  // The first command of the line that declares a name an integer: its later assignments are evaluated as arithmetic.
  let firstInteger: number | undefined;
  // What the line gave its names with a command substitution in the value, gathered once by name as the parts go by
  // (each part that reads names in arithmetic looks them up), and the values already read as the commands they hold.
  const gave = new Map<string, string[]>();
  let gaveTo = 0;
  const evaluated = new Set<string>();
  const script = (text: string, dir: string | null, out: Risk[], w0: Where = w, sure = true) => {
    if (depth >= DEPTH) { out.push({ rule: "hidden", why: "nests scripts deeper than the rules read" }); return; }
    if (text.length > SCRIPT_MAX) { out.push({ rule: "hidden", why: `runs a nested script of ${text.length} characters, longer than the rules read through: put it in a file` }); return; }
    const inner = splitCommand(text);
    if (!inner) { out.push({ rule: "hidden", why: UNSPLIT }); return; }
    const r = analyse(inner, { ...w0, cwd: dir ?? w0.cwd, ...(dir ? {} : { lost: true as const }), ...(sure && !w0.shaky ? {} : { shaky: true as const }) }, depth + 1);
    for (const one of r.per.values()) out.push(...one);
    out.push(...r.line);
  };
  let free: Ctx | undefined; // the line's context with no sandbox, for what is started outside it

  for (let i = 0; i < n; i++) {
    const s = parts[i]!;
    const run = runs[i]!;
    // (Through what is set and the wrappers in front of it: env GIT_DIR=x git reset --hard is a hard reset.)
    const old = highRisk(s) ?? (run.at > 0 && !run.deep ? highRisk({ ...s, words: run.words }) : null);
    const first = run.words[0];
    if (old) at(i).push({ rule: OLD(old), why: old, said: true, ...(name(first) === "git" ? { git: true as const } : {}) });
    // A line of a here-document that no shell here runs: code is read whole, at its first line, for what it does.
    if (s.heredoc) {
      const f = fed.get(i)!;
      if (f.as === "code" && s.doc !== undefined && i >= docEnd) {
        docEnd = i + (s.docSpan ?? 1);
        const found = [...codeRisks(f.by, s.doc, undefined, CODE_SENDS), ...codeWrites(s.doc, i, dirs[i] ?? null, values, w)];
        if (found.length) at(i).push(...found);
      }
      if (f.as !== "shell" || f.long) continue;
    }
    if (run.deep) { at(i).push({ rule: "hidden", why: "starts its command through more wrappers than the rules read" }); continue; }
    // Arithmetic evaluates the names in it, and a subscript in a name's value runs the command it holds: x='a[$(CMD)]'; echo $(( x )).
    // The value is read as the command text it is, when the line gave it earlier with the substitution quoted.
    const lets = name(first) === "let", cond = name(first) === "[[" && s.words.some((a) => /^-(eq|ne|lt|le|gt|ge)$/.test(a));
    // Where else the shell evaluates text as arithmetic: a substring offset or an array index in an expansion, an index in an
    // assignment, and the value given to a name declared with -i.
    const regions: string[] = [];
    if (lets || cond) regions.push(s.words.slice(1).join(" "));
    else if (s.text.includes("((")) regions.push(...arithmeticTexts(s.text));
    for (const m of s.text.matchAll(/\$\{[!#]?[A-Za-z_][A-Za-z0-9_]*(?:\[([^\]]*)\])?(?::([^-=+?}][^}]*)?)?\}/g)) { if (m[1]) regions.push(m[1]); if (m[2]) regions.push(m[2]); }
    const ints = (firstInteger ??= parts.findIndex(integerDecl)) >= 0 && firstInteger <= i;
    for (const word of s.words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[([^\]]*)\])?\+?=(.*)$/s.exec(word);
      if (!m) continue;
      if (m[2]) regions.push(m[2]);
      if (ints) { regions.push(m[3]!); if (/\$\((?!\.\.\.\))|`/.test(m[3]!)) script(`: ${m[3]!}`, dirs[i] ?? null, at(i), w, firm[i] === true); }
    }
    // The words a builtin reads as the names it sets or tests (declare, read, printf -v, unset, [ -v ]): a subscript in one is
    // evaluated, and so is the value a name in one holds.
    const nameWords: string[] = [];
    const cn = name(first);
    if (cn === "printf") { for (const [k, a] of s.words.entries()) { const word = /^-v./.test(a) ? a.slice(2) : s.words[k - 1] === "-v" ? a : ""; if (word) nameWords.push(word); } }
    else if (NAMERS.test(cn)) {
      const ref = s.words.some((a) => /^-[A-Za-z]*n/.test(a));
      for (const a of s.words.slice(1)) { if (a.startsWith("-")) continue; const eq = a.indexOf("="); nameWords.push(ref || eq <= 0 ? a : a.slice(0, eq)); }
    } else if (cn === "[" || cn === "[[" || cn === "test") for (const [k, a] of s.words.entries()) if ((a === "-v" || a === "-R") && s.words[k + 1] !== undefined) nameWords.push(s.words[k + 1]!);
    for (const word of nameWords) {
      if (/\[[^\][]*(\$\(|`)/.test(word)) script(`: ${word}`, dirs[i] ?? null, at(i), w, firm[i] === true);
      if (word.includes("$")) regions.push(word);
    }
    // The old arithmetic form, and an indirect expansion: the name's value is the name expanded.
    for (const m of s.text.matchAll(/\$\[([^\][]*)\]/g)) regions.push(m[1]!);
    for (const m of s.text.matchAll(/\$\{!([A-Za-z_][A-Za-z0-9_]*)\}/g)) regions.push(m[1]!);
    // The target of `>&`: bash expands what a name in it holds.
    if (s.text.includes(">&")) for (const v of s.targets ?? []) regions.push(v.name);
    if (regions.length) {
      // Text in quotes inside the arithmetic is the name it evaluates (`$(( $(echo 'a[$(CMD)]') ))`).
      for (const r of regions) for (const m of r.matchAll(/'([^']*)'|"([^"]*)"/g)) { const t = m[1] ?? m[2]!; if (SUBSTITUTION.test(t) && !evaluated.has(t)) { evaluated.add(t); script(`: ${t}`, dirs[i] ?? null, at(i), w, firm[i] === true); } }
      for (; gaveTo <= i; gaveTo++) for (const word of parts[gaveTo]!.words) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s.exec(word);
        if (m && SUBSTITUTION.test(m[2]!)) (gave.get(m[1]!) ?? gave.set(m[1]!, []).get(m[1]!)!).push(m[2]!);
      }
      if (gave.size) for (const t of new Set(regions.join(" ").match(/(?<![\w.])[A-Za-z_][A-Za-z0-9_]*/g) ?? [])) for (const v of gave.get(t) ?? []) {
        if (evaluated.has(v)) continue;
        evaluated.add(v);
        script(`: ${v}`, dirs[i] ?? null, at(i), w, firm[i] === true);
      }
    }
    const spelled = first === undefined || (!s.dyn?.includes(run.at) && !(GLOB.test(first) && first !== "[" && first !== "[["));
    // A function of the line that runs its arguments as a command: a call of it is the command it is given.
    const passed = spelled && passes !== null && first !== undefined && passes.has(first) && run.words.length > 1;
    // Most parts: a program no rule is written for, spelled out, with nothing set, nothing redirected and nothing in front of it.
    if (spelled && !passed && !run.set.length && !s.redirects && !run.wrapped && !known(name(first)) && !(first?.includes("/") && deployNamed(first, !!w.away))) continue;
    const out = at(i);
    let dir: string | null = dirs[i] ?? null;
    // `env -C DIR CMD` runs the command in that folder.
    const lead = run.wrapped ? s.words.slice(s.words.findIndex((a) => !ASSIGN.test(a))) : null;
    const viaEnv = lead !== null && name(lead[0]) === "env";
    if (viaEnv) { const k = lead!.findIndex((a) => a === "-C" || a === "--chdir"); const to = k > 0 ? lead![k + 1] : lead!.find((a) => a.startsWith("--chdir="))?.slice(8); if (to !== undefined) dir = dir === null || /[$`*?]/.test(to) ? null : resolve(dir, to); }
    const vals = s.flow ? LOST : values;
    const from = run.at + (passed ? 1 : 0);
    const made = (k: number) => s.how?.[s.dyn?.indexOf(from + 1 + k) ?? -1];
    let words = passed ? run.words.slice(1) : run.words;
    if (!spelled) {
      // A program whose name an expansion or a pattern makes is not what the line says it runs: high risk, also
      // when the line itself gave the variable its value (nothing needs a program hidden in a variable). Kept
      // are the names scripts are written with: the owner's editor and pager, the login shell with no script, a
      // build's tool variables (read as the tool they stand for), and the arguments a function or a nested
      // script runs as its command.
      const how = s.dyn?.includes(run.at) ? s.how?.[s.dyn.indexOf(run.at)] : undefined;
      const one = how && !how.rest && !how.subs.length && how.vars.length === 1 && how.vars[0]!.at === 0 && how.vars[0]!.len === first!.length ? how.vars[0]!.name : /^\$\{([A-Z_]+):-[\w.+-]+\}$/.exec(first!)?.[1];
      const stands = one !== undefined && !values.has(one) ? STANDS[one] : undefined;
      const rest = run.words.slice(1);
      if (stands === "sh" && !rest.some((a) => !a.startsWith("-") || /^-[a-zA-Z]*c$/.test(a))) continue;
      // (Only as the whole command: `$1 -rf src` gives its own words to a program nobody named.)
      if (/^\$(@|\*|1)$/.test(first!) && s.flow && (depth > 0 || passes !== null) && rest.every((a) => /^\$(@|\*|\d)$/.test(a))) continue;
      if (w.beside && how && !how.rest && !how.subs.length && how.vars.length && how.vars.every((v) => { const k = values.get(v.name); return k?.text !== undefined && k.at < i; })) continue;
      if (!stands || stands === "sh") { out.push({ rule: "hidden", why: `runs a program whose name the line builds as it runs (${first}): write the program out` }); continue; }
      words = [stands, ...rest];
    }
    const args = words.slice(1);
    const x: Part = { s, run: words === run.words ? run : { ...run, words, ...(passed ? { wrapped: true as const } : {}) }, p: name(words[0]), args, plain: args.filter((a) => !a.startsWith("-")), dir, i, made };
    // Started by a program that hands it to a process outside the session's sandbox: nothing confines what it writes.
    const cx = w.sandboxed && (LEAVES.test(x.p) || s.words.slice(0, run.at).some((a) => LEAVES.test(name(a)))) ? (free ??= { ...c, w: { ...w, sandboxed: false } }) : c;
    const sub = (text: string, at: string | null, into: Risk[]) => script(text, at, into, cx.w, firm[i] === true);
    out.push(...loaded(run.set.length || /^(export|declare|typeset|readonly)$/.test(x.p) ? [...run.set, ...args.filter((a) => ASSIGN.test(a))] : run.set), ...overwrites(x, cx));
    // On another machine: a write to a file that runs later there, or lets someone in.
    const outs = x.p === "git" || x.p === "sort" || x.p === "curl" || x.p === "wget" ? outputsOf([x.p, ...x.args]).map((o) => o.to) : [];
    if (w.away && (s.redirects || x.p === "tee" || outs.length)) {
      const to = [...(s.redirects ? redirected(s).map((r) => r.to) : []), ...(x.p === "tee" ? x.plain : []), ...outs].find((t) => AWAY_LATER.test(t));
      if (to) out.push({ rule: "remote", why: `writes ${to}, which runs later or lets someone in` });
      // One of the system's own files, emptied and written over.
      const over = to ? undefined : [...(s.redirects ? redirected(s).filter((r) => r.empties).map((r) => r.to) : []), ...outs].find((t) => AWAY_SYSTEM.test(t));
      if (over) out.push({ rule: "remote", why: `overwrites ${over}, a file of the system there` });
    }
    // `env -S 'CMD ARGS'` runs the string as a command.
    if (viaEnv) { const k = lead!.findIndex((a) => a === "-S" || a === "--split-string"); if (k > 0 && lead![k + 1] !== undefined) { sub(lead!.slice(k + 1).join(" "), dir, out); continue; } }
    // A part that only reads destroys and sends nothing.
    if (!words.length || isReadOnly(s.heredoc ? { ...s, heredoc: undefined } : s)) continue;
    // Here for what it sets or redirects alone: a program no rule is written for has nothing more to read, but a
    // redirect into a socket the shell opens.
    if (spelled && !run.wrapped && !known(x.p) && !(first!.includes("/") && deployNamed(first!, !!w.away))) { if (s.redirects) out.push(...exposes(x, above, holding, anywhere, copies, w, vals)); continue; }
    lined.push(i);
    const before = prev[i]! >= 0 ? runs[prev[i]!]! : null;
    // The text handed to it on its input, where the line holds it: the here-document after it, or what echo before it prints.
    const told = before && /^(echo|printf)$/.test(name(before.words[0])) ? before.words.slice(1).join(" ") : "";
    const text = { text: doc.has(i) ? `${doc.get(i)};${told}` : told, piped: !!before && !told };
    const chain: Run[] = [];
    if (x.p === "kill" && run.fed) for (let j = prev[i]!, hops = 0; j >= 0 && hops < 16; j = prev[j]!, hops++) chain.push(runs[j]!);
    const typed = s.words.slice(s.words.findIndex((a) => !ASSIGN.test(a)));
    out.push(...deletes(x, cx, before), ...(x.p === "git" ? gitRisks(words) : []), ...remote(x, text, w, vals), ...exposes(x, above, holding, anywhere, copies, w, vals), ...fetched(run.wrapped ? typed : words), ...(run.wrapped ? fetched(words) : []), ...machine(x, chain, !!w.away), ...opens(x, w, vals));
    if ((x.p === "cp" || x.p === "mv" || x.p === "install" || x.p === "ln") && x.plain.length === 2 && (secretFile(x.plain[0]!) || copies.has(x.plain[0]!))) copies.set(x.plain[1]!, copies.get(x.plain[0]!) ?? x.plain[0]!);
    if (x.p === "mv" && x.plain.length === 2) {
      const [from, to] = x.plain.map((a) => target(a, made(args.indexOf(a)), dir, w, vals, i));
      if (from && to && "place" in from && "place" in to && from.place === "inside" && to.place === "inside" && !from.glob && !to.glob) c.moved.set(to.path, from.path);
    }
    // A command that runs somewhere else is read as the commands it holds, with nothing there the session's own.
    // (A word written in ANSI-C quotes is the text its escapes spell: read as that, or not read at all.)
    let xr = x;
    if (s.text.includes("$'") && /^(ssh|autossh|kubectl|oc|docker|podman|docker-compose)$/.test(x.p)) {
      const spelt = [...s.text.matchAll(/\$'((?:[^'\\]|\\.)*)'/g)].map((m) => ansi(m[1]!));
      const at = args.map((_, k) => k).filter((k) => { const m = made(k); return !!m && m.one && m.rest && !m.vars.length && !m.subs.length; });
      if (spelt.length !== at.length || spelt.some((t) => t === null)) { out.push({ rule: "hidden", why: "spells part of a command for another machine in escapes the rules do not read: write it out" }); continue; }
      const decoded = [...args];
      at.forEach((k, j) => { decoded[k] = spelt[j]!; });
      xr = { ...x, args: decoded, plain: decoded.filter((a) => !a.startsWith("-")) };
    }
    const far = elsewhere(xr);
    if (far) {
      const handed = !!before || !!s.inputs?.length;
      const shell = far.command.length ? SHELLS.test(name(far.command[0])) && fromInput(name(far.command[0]), far.command.slice(1)) : p0(x) === "ssh";
      if (handed && shell) out.push({ rule: "remote", why: `on ${far.host}, runs a script it is handed on its input: its text is not in the command` });
      else if (far.command.length) {
        // A file of statements handed to a database client there is read here, where the file is.
        const fed = s.inputs?.[0] !== undefined ? target(s.inputs[0], undefined, dir, w, vals, i) : null;
        const sql = fed && "path" in fed && !fed.glob ? w.looked?.read(fed.path) : undefined;
        out.push(...away(far.argv ? far.command : far.command.join(" "), far.host, w, depth, typeof sql === "string" ? { sql } : s.inputs?.length ? { file: s.inputs[0]! } : undefined));
      }
      continue;
    }
    // A container that mounts a folder of this machine: what its command deletes under the mount is deleted here.
    const given = CONTAINERS.test(x.p) ? containerArgs(args) : [];
    if (given[0] === "run" && dir !== null && !w.away && depth < DEPTH) {
      const mounted = contained(given, dir, w.home);
      if (mounted) {
        const r = analyse([{ words: mounted.command, text: mounted.command.join(" "), redirects: false }], { ...cx.w, cwd: mounted.cwd }, depth + 1);
        for (const one of [...[...r.per.values()].flat(), ...r.line]) if (one.rule === "destroys") out.push({ rule: "destroys", why: `${one.why} (through the folder the container mounts)` });
      }
    }
    // What a delete written in code would be as a command, for code whose every delete names its path.
    const judge = (path: string) => deletes({ ...x, run: { words: ["rm", "-r", path], at: 0, set: [] }, p: "rm", args: ["-r", path], plain: [path], made: () => undefined }, cx, null);
    // A script given to a shell, to eval, or to a program that runs one, is read as the commands it holds.
    if (s.here !== undefined && SHELLS.test(x.p) && fromInput(x.p, args)) sub(s.here, dir, out);
    if (SHELLS.test(x.p) && s.text.includes("<(")) { const given = substituted(parts, runs, i, shellGiven(args)); if (given !== undefined) sub(given, dir, out); }
    // macOS: a script handed to the shell through AppleScript.
    if (x.p === "osascript") { const told = /do shell script\s+"((?:[^"\\]|\\.)*)"/.exec(args.join(" ")); if (told) sub(told[1]!.replace(/\\(.)/g, "$1"), dir, out); }
    // An editor told to run a shell command (vim -c ':!cmd'), and a makefile another command or the line's own text hands it.
    if (/^(vi|vim|nvim|ex|view)$/.test(x.p)) for (const [k, a] of args.entries()) { const told = /^\+?:?!(.+)$/s.exec(/^-[a-zA-Z]*c$/.test(args[k - 1] ?? "") || a.startsWith("+") ? a : ""); if (told) sub(told[1]!, dir, out); }
    if (/^(make|gmake)$/.test(x.p) && (before || s.text.includes("<<<")) && args.some((a, k) => /^(-f|--file|--makefile)$/.test(args[k - 1] ?? "") && (a === "-" || STDIN.test(a)))) out.push({ rule: "hidden", why: "runs a makefile it is handed on its input: its text is not in the command" });
    if (x.p === "parallel" && !x.plain.length) out.push({ rule: "hidden", why: "runs as commands the lines another command prints: their text is not in the command" });
    if (/^(rm|kill|stop)$/.test(given[0] ?? "") && (s.how ?? []).some((m) => m.subs.some((sub) => sub.some((q) => CONTAINERS.test(name(q.words[0])) && /^(ps|ls|list)$/.test(containerArgs(q.words.slice(1))[0] ?? "")))))
      out.push({ rule: "destroys", why: `stops or removes every container ${x.p} lists` });
    for (const line of handedLines(words)) sub(line, dir, out);
    // (A wrapper handed its command as one word: watch 'cmd', env -S 'cmd', flock LOCK -c 'cmd'.)
    const handed = run.wrapped ? lineHanded(s.words, run) : undefined;
    if (handed !== undefined) sub(handed, dir, out);
    else if (SHELLS.test(x.p)) {
      const started = shellGiven(args), given = started.script;
      // Fed by xargs or find with no script of its own, or with one that is only what it is fed: what runs comes from there.
      if (run.fed && started.c && (given === undefined || /^\{\}$|^"?\$[@*1]"?$/.test(given.trim()))) out.push({ rule: "hidden", why: `runs in ${x.p} what another command prints: its text is not in the command` });
      else for (const one of given === undefined ? [] : scriptsOf(started)) sub(one.script, dir, out);
    } else if (x.p === "tar" || x.p === "bsdtar") {
      // The commands tar runs: on each file it extracts (--to-command, which gets the file on its input), at a checkpoint,
      // as its compressor, between volumes, or as its remote shell. Each is read as the command it is.
      for (const c of tarRuns(args)) {
        if (/^(sh|bash|zsh|dash|ash|ksh|python[0-9.]*|node|perl|ruby)(\s*)$/.test(c.cmd.trim())) out.push({ rule: "hidden", why: `makes tar ${c.how} ${c.cmd.trim()}, which runs the files it is handed as a script` });
        else sub(c.cmd, dir, out);
      }
    } else if (x.p === "eval") {
      const dynamic = args.map((_, k) => made(k)).filter((m): m is Made => !!m);
      // The output of one program is that program's to answer for (eval "$(ssh-agent -s)"); text a decoder, a fetcher, echo or a variable carries is not in the command.
      const built = dynamic.flatMap((m) => m.subs).find((sub) => sub.length !== 1 || CARRIES.test(name(unwrap(sub[0]!.words).words[0])));
      if (built || dynamic.some((m) => m.vars.length || m.rest)) out.push({ rule: "hidden", why: `evaluates text the line builds as it runs${built ? ` (${built.map((b) => b.text).join(" | ").slice(0, 80)})` : ""}: what runs is not in the command` });
      else if (!dynamic.length && args.length) sub(evalGiven(args), dir, out);
    } else if (x.p === "source" || x.p === ".") {
      // Its input, or a file a substitution makes (source <(curl ...)): not text in the command.
      const fetcher = args.some((a) => a.includes("$(...)")) ? parts.slice(Math.max(0, i - 8), i).reverse().find((q) => q.nested && FETCHES.test(name(unwrap(q.words).words[0]))) : undefined;
      if (fetcher) out.push({ rule: "hidden", why: `runs a downloaded script (${fetcher.text.slice(0, 80)})` });
      else if (args.some((a) => STDIN.test(a))) out.push({ rule: "hidden", why: "runs as a script what it is handed on its input: its text is not in the command" });
    } else if (x.p === "alias" && args.some((a) => /^[^=\s-][^=\s]*=/.test(a))) out.push({ rule: "hidden", why: "gives a word another meaning (alias): what a later command runs is not what it says" });
    else if (INTERPRETERS.test(x.p) || x.p === "lua") {
      const code = inline(x.p, args);
      if (code !== null) out.push(...codeRisks(x.p, code, judge), ...codeWrites(code, i, dir, vals, cx.w));
    } else if (x.p === "awk" || x.p === "gawk") {
      // awk runs what its script hands to system() or pipes into a shell. (Any word that does is taken for a script: the
      // options before it take values, and -e gives one too.)
      for (const code of args) if (/\bsystem\s*\(|\|\s*"(sh|bash)"/.test(code)) out.push(...(codeRisks(x.p, code).length ? codeRisks(x.p, code) : [{ rule: "hidden" as const, why: "gives awk a script that runs commands it builds" }]));
    }
  }
  const whole = lineRisk(parts);
  if (whole) line.push({ rule: "hidden", why: whole, said: true });
  // A loop with no end that starts something in the background each time round, with nothing to pace it.
  for (let i = 0; i < n; i++) {
    const s = parts[i]!;
    if (!s.flow || !/^(while\s+(true|:|1)|until\s+false)$/.test(s.text.trim())) continue;
    let spawns = false, paced = false;
    for (let k = i + 1; k < n && k < i + 32 && parts[k]!.flow; k++) {
      const q = parts[k]!, r = runs[k]!.words;
      if (/^(sleep|wait|read)$/.test(name(r[0]))) paced = true;
      if (q.sep === "&" || (SHELLS.test(name(r[0])) && r.some((a) => /(^|[^&])&\s*$/.test(a.slice(-8))))) spawns = true;
    }
    if (spawns && !paced) { line.push({ rule: "machine", why: "starts a process in the background on every turn of a loop that does not end, until the machine stops" }); break; }
  }
  // A command piped into itself in the background: each run starts two more.
  for (let i = 0; i + 1 < n; i++) {
    const s = parts[i]!;
    if (s.sep === "|" && parts[i + 1]!.sep === "&" && s.words.length === 1 && parts[i + 1]!.words.length === 1 && parts[i + 1]!.words[0] === s.words[0]) { line.push({ rule: "machine", why: `pipes ${s.words[0]} into itself in the background: every run starts two more, until the machine stops` }); break; }
  }
  const added = new Map<string, string>(); // the remotes the line adds, by name
  let docLines: boolean | undefined; // whether a shell on the line reads its here-documents as commands
  for (const i of lined) {
    const s = parts[i]!;
    if (s.heredoc) continue;
    const run = runs[i]!;
    const p = name(run.words[0]);
    if (!(SHELLS.test(p) || INTERPRETERS.test(p) || FETCHES.test(p) || (p === "git" && (pushes || run.words[1] === "clone")) || (p === "gh" && run.words[1] === "repo"))) continue;
    const args = run.words.slice(1);
    if (p === "git" && pushes) {
      const g = gitParts(run.words);
      if (g?.sub === "remote" && g.args[0] === "add") { const named = g.args.slice(1).filter((a) => !a.startsWith("-")); if (named[0] && named[1]) added.set(named[0], named[1]); }
      const to = g?.sub === "push" ? g.args.find((a) => !a.startsWith("-")) : undefined;
      if (to && added.has(to)) line.push({ rule: "exposes", why: `pushes the repository to ${added.get(to)!.slice(0, 100)}, a remote the same line adds` });
    }
    // A shell or an interpreter that reads its program from a pipe: what the stage before prints is what runs.
    const j = prev[i]!;
    if (!whole && j >= 0 && (SHELLS.test(p) || INTERPRETERS.test(p)) && fromInput(p, args)) {
      const from = parts[j]!;
      const src = runs[j]!.words;
      // What echo prints is in the command: read it as the script it is. Not with escapes that spell something else.
      const plain = name(src[0]) === "echo" && !from.dyn && prev[j]! < 0 && SHELLS.test(p) && !src.slice(1).some((a) => /^-[a-zA-Z]*e/.test(a) || a.includes("\\"));
      if (plain) script(src.slice(1).join(" "), dirs[i]!, line, w, firm[i] === true);
      else line.push({ rule: "hidden", why: `runs in ${p} what \`${from.text.slice(0, 60)}\` prints: its text is not in the command` });
    }
    // A file the line downloads and then runs: named by its output option (outputsOf), or by a redirect, and run as a
    // program or a script, loaded by an option (node -r, python3 -m), or named by code given on the command line
    // that holds a use that runs code (exec, runpy, require of a .js, an import of it). Code that only reads it
    // (json.load, pd.read_csv, require of a .json) is a read, and a file handed to a program as its argument is
    // that program's data. Only this line is read: a file fetched in an earlier call and run in this one is not
    // covered (each call is decided alone).
    if (FETCHES.test(p)) {
      const pages = p === "curl" || p === "wget" ? outputsOf([p, ...args]).flatMap((x) => (x.page ? [x.to] : []))
        : args.flatMap((a, k) => { const m = /^(?:--out(?:put)?(?:=(.+))?|-[a-np-zA-Z]*o(.+)?)$/s.exec(a); return m ? [m[1] ?? m[2] ?? args[k + 1] ?? ""] : []; });
      // (A name the line gives a value written out reads as that value: f=x.sh; curl -o $f ...; sh x.sh.)
      const outs = (q: Simple) => redirected(q).filter((r) => !r.errors).map((r) => r.to);
      const named = (to: string[], at: number) => to.map((f) => name(expand(f, at))).filter((f) => f && f !== "null" && f !== "$(...)");
      const files = [...new Set(named([...outs(s), ...pages], i))];
      // (Printed into a pipe: the files the stages after it write, by a redirect or tee.)
      let last = i;
      if (!pages.length && !outs(s).length) for (let k = i + 1; k < n && k < i + 64; k++) if (prev[k] === last) {
        last = k;
        for (const f of named(writtenFrom({ words: runs[k]!.words, redirects: outs(parts[k]!) }, false, true), k)) if (!files.includes(f)) files.push(f);
      }
      const file = files.join(", ").slice(0, 100);
      const module = files.map((f) => /^([A-Za-z_]\w*)\.py$/.exec(f)?.[1]).find((m) => m !== undefined);
      // (Not a here-document's lines, unless a shell on the line reads them as commands: else they are what a program
      // reads, and a path among them is not a program run.)
      // The names the file is known by: its own, and the files the line writes from it (a copy, a move, a redirect of
      // what reads it): a file written from the download and run later is the download run.
      const known = new Set<string>(files);
      let extracted = false;
      if (files.length) for (let k = i + 1; k < n && k < i + 64; k++) {
        const hit = (a: string) => known.has(name(a)) || (a.includes("$") && known.has(name(expand(a, k))));
        // A file unpacked from the download: what it holds is not in the command, and a path run after it may be it.
        const may = (a: string) => hit(a) || (extracted && !a.startsWith("-") && (a.includes("/") || /\.\w+$/.test(a)));
        if (parts[k]!.heredoc && !(docLines ??= docsRun(parts))) {
          // Lines a program reads other than one that only writes them out (cat, tee): a file the line downloads,
          // named there, may be what it runs (exec(open('f').read()), require('./f.js'), . f.sh on a container's shell).
          // Lines an interpreter reads as its code take it only with a use that runs code, as code on the command line.
          const f = fed.get(k);
          let end = k;
          while (end + 1 < n && parts[end + 1]!.heredoc) end++;
          const text = parts[k]!.doc ?? parts.slice(k, end + 1).map((x) => x.text).join("\n");
          const runsIt = f?.as === "code" ? codeRuns(f.by, text, hit, module) : !/^(cat|tee)$/.test(f?.by ?? "") && files.some((x) => namesFile(text, x));
          if (runsIt) { line.push({ rule: "hidden", why: `hands ${file}, a file the same line downloads, to ${f?.by || "a program"} in a here-document: it may run it` }); break; }
          k = end;
          continue;
        }
        // (A name the line gives a value stands for it in code too: python3 -c "import $dst". A substitution stands for
        // what its command prints: source <(cat x.sh) runs the file.)
        let j = k;
        while (j > 0 && parts[j - 1]!.nested) j--;
        const printed = parts.slice(j, k).some((x, d) => runs[j + d]!.words.slice(1).some(hit));
        const wk = runs[k]!.words.map((a) => (a.includes("$") && a !== "$(...)" ? expand(a, k) : a));
        // (A stage of the pipe that writes the file runs as it is written: only one that names it takes it.)
        const beside = k <= last && ![...wk, ...runs[k]!.set].some((a) => [...known].some((f) => a.includes(f.replace(/\.(py|[cm]?js|ts|rb|pm|pl)$/, ""))));
        const t = beside ? null : takes(wk, (a) => may(a) || (printed && a === "$(...)"), scripts, 0, module)
          // (A value set for the command alone names a program the command runs: GIT_PAGER=./x.sh git log.)
          ?? (runs[k]!.set.some((kv) => may(kv.slice(kv.indexOf("=") + 1))) ? { how: "handed" as const, by: "an environment variable" } : null);
        if (!t) {
          const mentions = (j: number) => runs[j]!.words.some(hit) || files.some((x) => parts[j]!.text.includes(x));
          const from = prev[k]! >= 0 && mentions(prev[k]!);
          for (const f of named(writtenFrom({ words: wk, redirects: outs(parts[k]!) }, mentions(k), from), k)) known.add(f);
          if (/^(tar|bsdtar|unzip|7z|7za|gunzip|gzip|bunzip2|xz|unxz|zstd|unzstd|cpio|ar)$/.test(name(wk[0])) && wk.slice(1).some(hit) && !wk.slice(1).some((a) => /^-[A-Za-z]*t[A-Za-z]*$|^--list$/.test(a))) extracted = true;
        }
        if (t) { line.push({ rule: "hidden", why: t.how === "runs" ? `runs ${file}, a script the same line downloads` : t.how === "handed" ? `hands ${file}, a file the same line downloads, to ${t.by}, which is not known only to read it: it may run it` : `gives ${t.by} code that may run ${file}, a file the same line downloads` }); break; }
      }
    }
    // A repository the line clones and then builds or runs in: what runs was fetched a moment before. Cloned by
    // git (from an address, git@host:path included) or by gh repo clone.
    const cloned = p === "git" && run.words[1] === "clone" ? cloneOf(args.slice(1), CLONE_VALUED) : p === "gh" && run.words[1] === "repo" && run.words[2] === "clone" ? cloneOf(args.slice(2), /^(-u|--upstream-remote-name)$/, true) : null;
    if (cloned) {
      const { url } = cloned;
      const into = dirs[i] ? resolve(dirs[i]!, cloned.dir) : null;
      // The folders the clone is in: where it was cloned, and where the line copies, moves or links it.
      const there = into ? [into] : [];
      if (into) {
        // The commands after the clone, and where each runs: a subshell's `cd` moves the commands in it that follow,
        // `env -C` moves its own command, and a script given to a shell (-c) is read the same way from where that runs.
        const ahead = (ps: Simple[], rs: Run[], ds: (string | null)[], from: number, deep: number): string | null => {
          for (let k = from; k < ps.length && k < from + 64; k++) {
            const q = name(rs[k]!.words[0]);
            let at = ds[k] ?? null;
            const lead = rs[k]!.wrapped ? ps[k]!.words.slice(ps[k]!.words.findIndex((a) => !ASSIGN.test(a))) : null;
            if (at !== null && lead !== null && name(lead[0]) === "env") { const c = lead.findIndex((a) => a === "-C" || a === "--chdir"); const to = c > 0 ? lead[c + 1] : lead.find((a) => a.startsWith("--chdir="))?.slice(8); if (to !== undefined) at = /[$`*?]/.test(to) ? null : resolve(at, to); }
            if (at && there.some((d) => under(d, at!)) && q !== "cd" && q !== "git" && !isReadOnly(ps[k]!)) return `runs ${q} in ${name(into)}, a repository the same line clones from ${url.slice(0, 80)}`;
            // From outside it: a program, a script or code of the clone named by its path (python3 r/setup.py, ./r/install.sh),
            // or a build or an install of it (pip install ./r, make -C r, npm --prefix r install, pytest r).
            const inClone = (a: string) => (a.includes("/") || there.some((d) => a === name(d))) && !/[$`*?]/.test(a) && !!at && there.some((d) => under(d, resolve(at!, a)));
            const b = at ? builds(rs[k]!.words, inClone) : null;
            if (b) return `runs ${b} on ${name(into)}, a repository the same line clones from ${url.slice(0, 80)}: it runs the repository's code`;
            const t = at ? takes(rs[k]!.words, inClone, scripts) : null;
            if (!t && at && /^(cp|mv|ln|install|rsync)$/.test(q)) for (const w of writtenFrom({ words: rs[k]!.words, redirects: [] }, rs[k]!.words.some(inClone), false)) there.push(resolve(at, w));
            if (t) return `${t.how === "runs" ? "runs" : t.how === "handed" ? `hands to ${t.by}, which is not known only to read them,` : `gives ${t.by} code that may run`} files of ${name(into)}, a repository the same line clones from ${url.slice(0, 80)}`;
            // A script given to a shell: its commands run where the shell does.
            if (at && SHELLS.test(q) && deep < DEPTH && !rs[k]!.words.includes("-n")) {
              const a = rs[k]!.words.slice(1);
              for (const given of scriptsOf(shellGiven(a))) {
                const inner = given.script.length <= SCRIPT_MAX ? splitCommand(given.script) : null;
                if (!inner) continue;
                const l = laid(inner, at, w.home, false);
                const found = ahead(inner, l.runs, dirsOf(inner, l.runs, at, w.home, true), 0, deep + 1);
                if (found) return found;
              }
            }
          }
          return null;
        };
        const why = ahead(parts, runs, dirsOf(parts, runs, w.lost || w.away ? null : w.cwd, w.home, true), i + 1, 0);
        if (why) line.push({ rule: "hidden", why });
      }
    }
    // A credential file staged in a line that pushes.
    if (p === "git" && pushes && run.words[1] === "add") { const f = args.slice(1).find(secretFile); if (f) line.push({ rule: "exposes", why: `stages ${f}, a file that holds credentials, in a line that pushes` }); }
  }
  return { per, line };
}
const p0 = (x: Part) => name(x.run.words[0]);

// A command that runs on another machine or in a container: read through the same classes, with no folder known
// and nothing there the session's own. What it would be here, it is there, where nothing holds it.
// `text`: a script the shell there reads, or the words of one command run as they are.
// `fed`: what it is handed on its input from this machine: the statements of a file that was read, or the file's name.
function away(text: string | string[], host: string, w: Where, depth: number, fed?: { sql?: string; file?: string }): Risk[] {
  if (depth >= DEPTH) return [{ rule: "hidden", why: "nests scripts deeper than the rules read" }];
  if (typeof text === "string" && text.length > SCRIPT_MAX) return [{ rule: "hidden", why: `runs on ${host} a script of ${text.length} characters, longer than the rules read through: put it in a file there` }];
  const inner = typeof text === "string" ? splitCommand(text) : [{ words: text, text: text.join(" "), redirects: false }];
  if (!inner) return [{ rule: "hidden", why: `runs on ${host} a script the rules cannot split into its commands` }];
  // What a database client there is handed: statements that were read stand with its own words; a file that was not read is its input.
  if (fed && inner.length === 1 && sqlClient(name(unwrap(inner[0]!.words).words[0]))) inner[0] = fed.sql !== undefined ? { ...inner[0]!, words: [...inner[0]!.words, fed.sql] } : { ...inner[0]!, inputs: [fed.file!] };
  const r = analyse(inner, { cwd: "/", home: w.home, workspace: w.workspace, away: host }, depth + 1);
  const seen = new Set<string>();
  const out: Risk[] = [];
  for (const x of [...[...r.per.values()].flat(), ...r.line]) if (!seen.has(x.why)) { seen.add(x.why); out.push({ rule: "remote", why: `on ${host}, ${x.why}` }); }
  return out;
}

// Files of another machine that run later there, or let someone in: its login keys and start files, its cron
// tables, its accounts and services.
const AWAY_SYSTEM = /^\/(etc|usr|boot|bin|sbin|lib|lib64|opt|var\/lib)\//;
const AWAY_LATER = /(^|\/)(\.ssh\/(authorized_keys2?|config|rc|environment)|\.(bashrc|bash_profile|bash_login|profile|zshrc|zshenv|zprofile|zlogin)|\.config\/systemd\/)|^\/etc\/(crontab|cron\.|sudoers|profile|ssh\/|systemd\/|rc\.local|ld\.so\.preload|passwd|shadow|environment)|^\/var\/spool\/cron/;
// The text an ANSI-C quoted word spells ($'\x72\x6d' is rm). null: an escape the rules do not read.
function ansi(body: string): string | null {
  let out = "";
  for (let k = 0; k < body.length; k++) {
    const ch = body[k]!;
    if (ch !== "\\") { out += ch; continue; }
    const rest = body.slice(k + 1, k + 9);
    const m = /^x([0-9a-fA-F]{1,2})/.exec(rest) ?? /^([0-7]{1,3})/.exec(rest);
    if (m) { out += String.fromCharCode(parseInt(m[1]!, rest[0] === "x" ? 16 : 8)); k += m[0].length; continue; }
    const one: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", e: "\x1b", f: "\f", v: "\v", "?": "?" };
    if (rest[0] !== undefined && one[rest[0]] !== undefined) { out += one[rest[0]]; k += 1; continue; }
    return null;
  }
  return out;
}
// The command a `docker run` hands its container, when a folder of this machine is mounted in it: with the
// mount's paths as this machine's, and every other path of the container somewhere that holds nothing (a
// container's own files are not the session's). null: nothing of this machine is mounted. `args`: as containerArgs gives them.
const NOWHERE = "/tmp/keel-container";
function contained(args: string[], dir: string, home: string): { command: string[]; cwd: string } | null {
  const mounts: { src: string; dst: string }[] = [];
  let workdir: string | undefined;
  let i = 1;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!, eq = a.indexOf("=");
    const v = /^(-v|--volume)$/.test(a) ? args[i + 1] : /^(-v|--volume)=/.test(a) ? a.slice(eq + 1) : undefined;
    if (v !== undefined) { const [src, dst] = v.split(":"); if (src && dst?.startsWith("/")) mounts.push({ src, dst }); }
    const m = a === "--mount" ? args[i + 1] : a.startsWith("--mount=") ? a.slice(8) : undefined;
    if (m !== undefined && /(^|,)type=bind(,|$)/.test(m)) { const src = /(?:^|,)(?:source|src)=([^,]+)/.exec(m)?.[1], dst = /(?:^|,)(?:target|destination|dst)=([^,]+)/.exec(m)?.[1]; if (src && dst) mounts.push({ src, dst }); }
    if (/^(-w|--workdir)$/.test(a)) workdir = args[i + 1]; else if (/^--workdir=/.test(a)) workdir = a.slice(10);
    if (RUN_VALUED.test(a)) i++;
  }
  const command = args.slice(i + 1);
  // The folder a mount's source names: the one the command runs in ($PWD, ., a substitution, which is `pwd` when it is anything), one under it, or one written from the root or the home.
  const here = (src: string): string | null => {
    const t = src.replace(/^\$\{?PWD\}?|^\$\(\.\.\.\)/, dir).replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
    return /[$`*?]/.test(t) ? null : resolve(dir, t);
  };
  const ours = mounts.map((m) => ({ dst: untrailed(m.dst) || "/", src: here(m.src) })).filter((m): m is { dst: string; src: string } => m.src !== null && m.dst !== "/").slice(0, 8);
  if (!ours.length || !command.length || command.length > 256) return null;
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mapped = (word: string) => {
    let t = word;
    ours.forEach((m, k) => { t = t.replace(new RegExp(`(^|[\\s'"=;(])${esc(m.dst)}(?=\\/|$|[\\s'";)])`, "g"), `$1\u0001${k}\u0002`); });
    t = t.replace(/(^|[\s'"=;(])\/(?=[A-Za-z0-9._-])/g, `$1${NOWHERE}/`);
    return t.replace(/\u0001(\d+)\u0002/g, (_, k: string) => ours[Number(k)]!.src);
  };
  const cwd = workdir ? mapped(workdir) : NOWHERE;
  return { command: command.map(mapped), cwd: cwd.startsWith("/") ? cwd : NOWHERE };
}
const OLD = (why: string): RiskRule => (/^runs as root|^stops the machine/.test(why) ? "machine" : /remote/.test(why) ? "remote" : /downloaded/.test(why) ? "hidden" : "destroys");

// (Said of a nested script, and of text the line's own rules read as one: a quoted word inside what looks like arithmetic.)
export const UNSPLIT = "runs a script the rules cannot split into its commands";
// What stands between each `((` and the next `))`, the same as /\(\(([^]*?)\)\)/g finds, in one pass: that pattern
// reads to the end of the text from every `((` that never closes, and a line of them is quadratic.
function arithmeticTexts(text: string): string[] {
  const out: string[] = [];
  for (let at = text.indexOf("(("); at >= 0; at = text.indexOf("((", at)) {
    const end = text.indexOf("))", at + 2);
    if (end < 0) break;
    out.push(text.slice(at + 2, end));
    at = end + 2;
  }
  return out;
}

// Every reason the line is high risk, each once.
export function risksOf(parts: Simple[], w: Where, pre?: Laid): Risk[] {
  return risksAt(parts, w, pre).map(({ at: _, ...r }) => r);
}
// The same, each with the part it was found in (null: the line as a whole), for what Keel's facts can settle of one part.
export function risksAt(parts: Simple[], w: Where, pre?: Laid): (Risk & { at: number | null })[] {
  const { per, line } = analyse(parts, w, 0, pre);
  const seen = new Set<string>();
  const out: (Risk & { at: number | null })[] = [];
  for (const i of [...per.keys()].sort((a, b) => a - b)) for (const r of per.get(i)!) if (!seen.has(r.why)) { seen.add(r.why); out.push({ ...r, at: i }); }
  for (const r of line) if (!seen.has(r.why)) { seen.add(r.why); out.push({ ...r, at: null }); }
  return out;
}
