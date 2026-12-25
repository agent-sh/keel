// Who wrote the head of a pull request a session starts at. A request from a fork can write any file of its
// tree, the instruction files, skills, hook file and check names a session reads as the repository's own, so
// the head is trusted only when its author is the owner or can write to the base repository (or the request
// is a branch of the repository itself). Anything else, and anything that cannot be read, is held:
//
// - the instruction files come from the base: the merge base's tree (the head's own are read as files, like
//   any other text in the tree, and are never added to the prompt);
// - the head's skills, hook file and check names do not load or run;
// - the owner trusts the head from the session's chip, and then it behaves as any repository's tree;
// - a worktree made from a held one (an agent's, a forked session's) holds the same files, so it is held as that
//   one is; the owner's trust is of one folder.
//
// A checkout Keel makes to review a pull request (src/prreview/watch.ts) is held whoever wrote it.
//
// The lookup asks the code host's own tool (`gh`, `glab`) for the request's author and whether it is a fork,
// then for the author's permission on the base repository. Pure parts are exported for the tests.
import { existsSync } from "node:fs";
import type { Store } from "../core/store.ts";
import { git, gitEnv, type GitOpts } from "../core/git.ts";
import { outputOf } from "../core/proc.ts";
import { isInstructionPath } from "./instruction-files.ts";
import type { Host } from "../worktree/pr-head.ts";

// "review": held as "held" is, with nothing for the owner to decide (HeadTrust.hold).
export type HeadState = "held" | "review" | "trusted" | "owner";
export type HeadRow = {
  path: string;            // the worktree: the root of the tree the files are read from
  session_id: string;
  number: number;
  host: Host;
  author: string | null;
  fork: number | null;     // 1 a fork, 0 a branch of the repository, null not known
  state: HeadState;
  why: string;
  base_ref: string | null;
  merge_base: string | null;
  head_commit: string;
  base_files: string;      // JSON: the base's instruction files, by path from the root
  decided: number;
  origin_had: string;      // the commits under the head that branches of origin held at the start, apart by spaces: the newest ones
  apart: string;           // for a copy made in a held tree at a commit with none of the head's under it (a branch of the owner's): that commit
};
type Entry = { commit: string; branch: string; how: string }; // one line of a reflog
export type Held = { root: string; session_id: string; number: number; why: string; base(path: string): string | null };

// What is asked of the host, as the lookup reads it.
export type Who = { known: boolean; author?: string; fork?: boolean; permission?: string; viewer?: string; baseRef?: string; note?: string };
export type Run = (bin: string, args: string[], cwd: string) => Promise<{ code: number; out: string }>;

const WRITES = new Set(["write", "maintain", "admin"]);
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\[bot\])?$/;

// Whether the head is trusted, and the sentence that says why (or why not).
export function judge(w: Who): { trusted: boolean; why: string } {
  if (!w.known) return { trusted: false, why: w.note || "who wrote the head could not be read" };
  const by = w.author ? ` by ${w.author}` : "";
  if (w.fork === false) return { trusted: true, why: `a branch of the repository itself${by}` };
  if (w.fork === undefined) return { trusted: false, why: "whether the request is from a fork could not be read" };
  if (w.viewer && w.author && w.viewer.toLowerCase() === w.author.toLowerCase()) return { trusted: true, why: "your own pull request from a fork" };
  if (w.permission && WRITES.has(w.permission.toLowerCase())) return { trusted: true, why: `a fork by ${w.author}, who can write to the repository (${w.permission.toLowerCase()})` };
  return { trusted: false, why: `a fork by ${w.author ?? "someone"}, who does not have write access to the repository${w.permission ? ` (${w.permission.toLowerCase()})` : ""}` };
}

const json = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };

// GitHub: gh pr view for the author and the fork, then the author's permission and the signed-in user.
async function github(run: Run, o: { named: string; cwd: string }): Promise<Who> {
  const gh = process.env.KEEL_GH_BIN || "gh";
  const v = await run(gh, ["pr", "view", o.named, "--json", "author,isCrossRepository,headRepositoryOwner,baseRefName,url"], o.cwd);
  const j = v.code === 0 ? json(v.out) : undefined;
  if (!j) return { known: false, note: "gh could not read the pull request, so who wrote its head is not known" };
  const author = typeof j.author?.login === "string" ? j.author.login : undefined;
  const fork = typeof j.isCrossRepository === "boolean" ? j.isCrossRepository : undefined;
  const baseRef = typeof j.baseRefName === "string" ? j.baseRefName : undefined;
  if (!author || !LOGIN.test(author) || fork === undefined) return { known: false, note: "gh did not say who wrote the head", baseRef };
  if (!fork) return { known: true, author, fork, baseRef };
  const repo = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/\d+/.exec(String(j.url ?? ""))?.[1];
  const [perm, me] = await Promise.all([
    repo ? run(gh, ["api", `repos/${repo}/collaborators/${author}/permission`], o.cwd) : Promise.resolve({ code: 1, out: "" }),
    run(gh, ["api", "user"], o.cwd),
  ]);
  const p = perm.code === 0 ? json(perm.out) : undefined;
  const u = me.code === 0 ? json(me.out) : undefined;
  return {
    known: true, author, fork, baseRef,
    ...(typeof (p?.role_name ?? p?.permission) === "string" ? { permission: p.role_name ?? p.permission } : {}),
    ...(typeof u?.login === "string" ? { viewer: u.login } : {}),
  };
}

// GitLab: glab mr view for the author and the projects, then the author's access level (30, a developer, writes).
async function gitlab(run: Run, o: { named: string; cwd: string }): Promise<Who> {
  const glab = process.env.KEEL_GLAB_BIN || "glab";
  const v = await run(glab, ["mr", "view", o.named, "-F", "json"], o.cwd);
  const j = v.code === 0 ? json(v.out) : undefined;
  if (!j) return { known: false, note: "glab could not read the merge request, so who wrote its head is not known" };
  const author = typeof j.author?.username === "string" ? j.author.username : undefined;
  const src = j.source_project_id, dst = j.target_project_id;
  const baseRef = typeof j.target_branch === "string" ? j.target_branch : undefined;
  if (!author || !LOGIN.test(author) || src === undefined || dst === undefined) return { known: false, note: "glab did not say who wrote the head", baseRef };
  if (src === dst) return { known: true, author, fork: false, baseRef };
  const id = j.author?.id;
  const [perm, me] = await Promise.all([
    Number.isSafeInteger(id) && Number.isSafeInteger(dst) ? run(glab, ["api", `projects/${dst}/members/all/${id}`], o.cwd) : Promise.resolve({ code: 1, out: "" }),
    run(glab, ["api", "user"], o.cwd),
  ]);
  const level = perm.code === 0 ? json(perm.out)?.access_level : undefined;
  const u = me.code === 0 ? json(me.out) : undefined;
  return {
    known: true, author, fork: true, baseRef,
    ...(typeof level === "number" ? { permission: level >= 30 ? "write" : "read" } : {}),
    ...(typeof u?.username === "string" ? { viewer: u.username } : {}),
  };
}

// `named`: what the owner gave (the number, or the address), which both tools take.
export async function whoWroteHead(run: Run, o: { host: Host; named: string; cwd: string; origin: string; hasHost: boolean }): Promise<Who> {
  try {
    // A repository on this machine has no host to ask; a test's stand-in tool is asked all the same.
    if (!o.hasHost && !(o.host === "github" ? process.env.KEEL_GH_BIN : process.env.KEEL_GLAB_BIN)) return { known: false, note: "origin is not on a code host this machine can ask who wrote the head" };
    return await (o.host === "gitlab" ? gitlab : github)(run, o);
  } catch (e) {
    return { known: false, note: `who wrote the head could not be read: ${(e as Error).message}` };
  }
}

// Each tool is asked with no prompt and a time limit; its own sign-in is what it uses.
export const runTool: Run = async (bin, args, cwd) => {
  try {
    const p = Bun.spawn([bin, ...args], { cwd, env: { ...gitEnv(cwd), GH_PROMPT_DISABLED: "1", GLAB_NO_PROMPT: "1", NO_COLOR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 20_000 });
    const { out, code } = await outputOf(p, { where: bin });
    return { code, out };
  } catch {
    return { code: 127, out: "" };
  }
};

const FILE_MAX = 200_000;
const FILES_MAX = 100;

// The registry the readers of a tree ask (the instruction filter, the hook file, the named checks, the gate):
// the head held at a path, if the path is in one.
export const headHold: { of?: (path: string) => Held | undefined } = {};

// (A row outlives its session: the branch and the folder it speaks of do too.)
const SCHEMA = `
CREATE TABLE IF NOT EXISTS head_trust (path TEXT PRIMARY KEY, session_id TEXT NOT NULL, number INTEGER NOT NULL, host TEXT NOT NULL,
  author TEXT, fork INTEGER, state TEXT NOT NULL, why TEXT NOT NULL, base_ref TEXT, merge_base TEXT, head_commit TEXT NOT NULL, base_files TEXT NOT NULL DEFAULT '{}', decided INTEGER NOT NULL, origin_had TEXT NOT NULL DEFAULT '', apart TEXT NOT NULL DEFAULT '');
`;
const COLUMNS = "path, session_id, number, host, author, fork, state, why, base_ref, merge_base, head_commit, base_files, decided, origin_had, apart";

export class HeadTrust {
  private rows = new Map<string, HeadRow>();
  private files = new Map<string, Record<string, string>>();

  constructor(private store: Store, private run: Run = runTool) {
    store.db.transaction(() => {
      store.migrate(SCHEMA);
      for (const c of ["origin_had", "apart"]) if (!store.columnExists("head_trust", c)) store.migrate(`ALTER TABLE head_trust ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
      // A table of an earlier build (its rows went with their session, or named the worktree they were made from) is made again with what it holds.
      if (store.db.query("PRAGMA foreign_key_list(head_trust)").all().length || store.columnExists("head_trust", "made_from"))
        store.migrate(`ALTER TABLE head_trust RENAME TO head_trust_old; ${SCHEMA} INSERT INTO head_trust (${COLUMNS}) SELECT ${COLUMNS} FROM head_trust_old; DROP TABLE head_trust_old`);
    })();
    for (const r of store.db.query<HeadRow, []>("SELECT * FROM head_trust").all()) this.rows.set(r.path, r);
    headHold.of = (p) => this.held(p);
  }

  // The tree's root when `path` is in one whose head is held.
  held(path: string): Held | undefined {
    const r = this.heldRow(path);
    return r && { root: r.path, session_id: r.session_id, number: r.number, why: r.why, base: (p) => this.baseText(r, p) };
  }
  private heldRow(path: string): HeadRow | undefined {
    for (const r of this.rows.values()) if ((r.state === "held" || r.state === "review") && (path === r.path || path.startsWith(r.path + "/"))) return r;
    return undefined;
  }

  private baseText(r: HeadRow, path: string): string | null {
    let files = this.files.get(r.path);
    if (!files) { files = json(r.base_files) ?? {}; this.files.set(r.path, files!); }
    return files![path.slice(r.path.length + 1)] ?? null;
  }

  // The row of the folder the session works in, whoever's session started it (the hold is the folder's, and that session
  // may be gone), else the session's own: the newest, as one that moved to the main checkout and out again has one for each.
  forSession(sessionId: string): HeadRow | undefined {
    const s = this.store.session(sessionId);
    let last: HeadRow | undefined;
    for (const r of this.rows.values()) {
      if (s && !s.machine && (s.workspace === r.path || s.workspace.startsWith(r.path + "/"))) return r;
      if (r.session_id === sessionId && (!last || r.decided >= last.decided)) last = r;
    }
    return last;
  }

  // The instruction files of the base's tree: every file a model family's chain loads (src/safety/instruction-files.ts), by path from the root.
  private async baseFiles(top: string, commit: string, o: GitOpts = { read: true }): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const list = (await git(top, ["ls-tree", "-r", "--name-only", "-z", commit], o)).out.split("\0").filter((f) => f && isInstructionPath(f)).slice(0, FILES_MAX);
    for (const f of list) {
      const r = await git(top, ["show", `${commit}:${f}`], o);
      if (r.code === 0) out[f] = r.out.slice(0, FILE_MAX);
    }
    return out;
  }

  // The commit the head and the base branch share. The branch the host names, as origin has it or as it is
  // here, else the branch origin points at, else the one the main checkout has out. Nothing is fetched.
  private async mergeBase(top: string, head: string, baseRef?: string): Promise<{ ref: string; commit: string } | null> {
    const first = async (...cands: (string | undefined)[]) => {
      for (const c of cands) {
        if (!c || !/^[\w./@-]+$/.test(c)) continue;
        const r = await git(top, ["merge-base", head, `${c}^{commit}`], { read: true });
        const commit = r.out.trim();
        if (r.code === 0 && commit) return { ref: c, commit };
      }
      return null;
    };
    const origin = (await git(top, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { read: true })).out.trim();
    const here = (await git(top, ["symbolic-ref", "--quiet", "--short", "HEAD"], { read: true })).out.trim();
    return first(baseRef && `origin/${baseRef}`, baseRef, origin, here);
  }

  // Decide the head of a session's worktree and keep the decision. A head that is not trusted keeps the base's
  // instruction files with the row.
  async record(o: { sessionId: string; path: string; top: string; number: number; host: Host; named: string; origin: string; hasHost: boolean; commit: string }): Promise<HeadRow> {
    const who = await whoWroteHead(this.run, { host: o.host, named: o.named, cwd: o.top, origin: o.origin, hasHost: o.hasHost });
    const v = judge(who);
    let base: { ref: string; commit: string } | null = null;
    let files: Record<string, string> = {};
    let had: string[] = [];
    if (!v.trusted) {
      had = await this.originHad(o.top, o.commit);
      base = await this.mergeBase(o.top, o.commit, who.baseRef);
      if (base) files = await this.baseFiles(o.top, base.commit);
    }
    return this.put({
      path: o.path, session_id: o.sessionId, number: o.number, host: o.host, author: who.author ?? null, fork: who.fork === undefined ? null : who.fork ? 1 : 0,
      state: v.trusted ? "trusted" : "held", why: v.why, base_ref: base?.ref ?? null, merge_base: base?.commit ?? null, head_commit: o.commit, base_files: JSON.stringify(files), decided: Date.now(), origin_had: had.join(" "), apart: "",
    });
  }

  // Hold a head whoever wrote it: a checkout Keel made to review it (src/prreview/watch.ts), where the head's files are
  // what is read, never what the reviewer is told. `git`: how the repository at `top` is read.
  async hold(o: { sessionId: string; path: string; top: string; number: number; author: string; commit: string; base: { ref: string; commit: string }; git: GitOpts }): Promise<HeadRow> {
    return this.put({
      path: o.path, session_id: o.sessionId, number: o.number, host: "github", author: o.author || null, fork: null, state: "review", why: "the head is under review, so its reviewer is given the base's files",
      base_ref: o.base.ref, merge_base: o.base.commit, head_commit: o.commit, base_files: JSON.stringify(await this.baseFiles(o.top, o.base.commit, o.git)), decided: Date.now(), origin_had: "", apart: "",
    });
  }

  private put(row: HeadRow): HeadRow {
    this.store.db.query(`INSERT INTO head_trust (${COLUMNS})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET session_id = excluded.session_id, number = excluded.number, host = excluded.host, author = excluded.author, fork = excluded.fork,
      state = excluded.state, why = excluded.why, base_ref = excluded.base_ref, merge_base = excluded.merge_base, head_commit = excluded.head_commit, base_files = excluded.base_files, decided = excluded.decided, origin_had = excluded.origin_had, apart = excluded.apart`)
      .run(row.path, row.session_id, row.number, row.host, row.author, row.fork, row.state, row.why, row.base_ref, row.merge_base, row.head_commit, row.base_files, row.decided, row.origin_had, row.apart);
    this.rows.set(row.path, row);
    this.files.delete(row.path);
    return row;
  }

  // The held tree whose head a new worktree at `commit` would carry, by its path (`apart`: see HeadRow). From inside a held
  // tree that is any commit but one of the base's own; from anywhere else, one that another held tree's branch holds or held, or that is
  // built on such a one, unless a tree whose head is trusted holds that too.
  async from(workspace: string, commit: string): Promise<{ path: string; apart?: string } | undefined> {
    const known = new Map<string, boolean>(); // (most rows share their base: each ref is asked about once)
    const within = async (ref: string) => {
      let is = known.get(ref);
      if (is === undefined) known.set(ref, (is = (await git(workspace, ["merge-base", "--is-ancestor", commit, `${ref}^{commit}`], { read: true })).code === 0));
      return is;
    };
    const some = async (refs: string[]) => { for (const r of refs) if (await within(r)) return true; return false; };
    // The base as it is now on origin and here, and as it was at the start: what the base holds is the repository's own.
    // So is what other branches of origin held then, and what origin's default branch holds now: a request on a branch that
    // was merged and deleted lands there.
    const main = await this.originDefault(workspace);
    const baseOf = (r: HeadRow) => [...(r.base_ref ? [r.base_ref, `refs/heads/${r.base_ref.replace(/^origin\//, "")}`] : []), ...(r.merge_base ? [r.merge_base] : []), ...r.origin_had.split(" ").filter(Boolean), ...main];
    let trust: Promise<string[]> | undefined;
    const trusted = () => (trust ??= Promise.all([...this.rows.values()].filter((t) => t.state === "trusted" || t.state === "owner").map((t) => this.tips(t))).then((t) => t.flat()));
    let logs: Promise<Map<string, Entry[]>> | undefined;
    const once = new Map<string, Promise<string[]>>();
    const had = (r: HeadRow) => {
      let h = once.get(r.path);
      if (!h) once.set(r.path, (h = this.branchesHad(r, workspace, (logs ??= this.branchLogs(workspace)), async () => [...baseOf(r), ...(await trusted())])));
      return h;
    };
    // Whether the commit is of a held head: under it or a branch of it, built on it, or on what its folder made.
    const ofHead = async (r: HeadRow) => !(r.apart && (await within(r.apart)))
      && ((await some([r.head_commit, ...this.branches(r).map((b) => `refs/heads/${b}`)])) || (await this.isUnder(workspace, commit, await had(r)))
        || (await this.builtOn(r, workspace, commit, baseOf(r), [...(await had(r)), ...(await this.madeIn(r))])).length > 0);
    const own = this.heldRow(workspace);
    for (const r of new Set([...(own ? [own] : []), ...this.rows.values()])) {
      // (A checkout made for a review speaks for what is made from inside it only: its hold says nothing of who wrote the commits.)
      if (r.state !== "held" && r !== own) continue;
      const base = baseOf(r);
      if (await some(base)) continue;
      if (r !== own) {
        const its = (await some(await this.tips(r))) || (await this.hadOut(r, workspace, commit, await had(r))) ? [commit] : await this.builtOn(r, workspace, commit, base, await had(r));
        if (!its.length) continue;
        if (!(await this.commits(workspace, "-1", ...its, "--not", ...(await trusted()))).length) continue;
        return { path: r.path };
      }
      for (const h of new Set([r, ...this.rows.values()])) if ((h === r || h.state === "held") && (await ofHead(h))) return { path: r.path };
      return { path: r.path, apart: commit };
    }
    return undefined;
  }

  // The branch origin points at, as origin has it; where that is not recorded here, its main or master.
  private async originDefault(workspace: string): Promise<string[]> {
    const lines = async (...args: string[]) => (await git(workspace, args, { read: true })).out.split("\n").filter(Boolean);
    const named = await lines("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
    return named.length ? named : (await lines("for-each-ref", "--format=%(refname)", "refs/remotes/origin/main", "refs/remotes/origin/master")).slice(0, 1);
  }

  // The newest commits under a head that branches of origin hold: a request built on another branch than its base has that
  // branch's commits under its head, and they are the repository's own. Read once, before anyone works on the head: a
  // branch pushed from the held folder later says nothing of who wrote it. Neither does a branch with the head itself, nor
  // a ref the owner's config fetches from anything but origin's branches (refs/pull/*).
  private async originHad(top: string, head: string): Promise<string[]> {
    const lines = async (...args: string[]) => (await git(top, args, { read: true })).out.split("\n").filter(Boolean);
    const others = (await lines("config", "--get-all", "remote.origin.fetch"))
      .filter((l) => l.includes(":") && !/^\+?refs\/heads\//.test(l)).map((l) => l.slice(l.indexOf(":") + 1).split("*"));
    const refs = (await lines("for-each-ref", "--format=%(refname)", "--no-contains", head, "refs/remotes/origin/"))
      .filter((ref) => !others.some(([pre, post]) => (post === undefined ? ref === pre : ref.startsWith(pre!) && ref.endsWith(post))));
    if (!refs.length) return [];
    const edge = (await lines("rev-list", "--boundary", head, "--not", ...refs)).filter((l) => l.startsWith("-")).map((l) => l.slice(1));
    return edge.length > 1 ? lines("merge-base", "--independent", ...edge) : edge;
  }

  // Where a tree's commits are found: the head it started at, what its folder has out, and its branch, which is there
  // when the folder is gone (an amended or rebased head is no longer under the first).
  private async tips(r: HeadRow): Promise<string[]> {
    const out = existsSync(r.path) ? (await git(r.path, ["rev-parse", "--verify", "HEAD"], { read: true })).out.trim() : "";
    return [r.head_commit, ...(out ? [out] : []), ...this.branches(r).map((b) => `refs/heads/${b}`)];
  }

  // Whether a held tree had the commit out before: one its folder made, that was pushed and then amended or rebased away, is
  // under none of the tips. The reflogs of its folder and of its branches say what was out. (Read for held trees only: what a
  // trusted tree once had out does not make it trusted.)
  private async hadOut(r: HeadRow, workspace: string, commit: string, had: string[]): Promise<boolean> {
    return this.isUnder(workspace, commit, [...(existsSync(r.path) ? (await this.log(r.path, "HEAD")).map((e) => e.commit) : []), ...had]);
  }
  // (Its merge base with all of them at once is the commit itself when any of them holds it.)
  private async isUnder(workspace: string, commit: string, of: string[]): Promise<boolean> {
    return of.length > 0 && (await git(workspace, ["merge-base", commit, ...new Set(of)], { read: true })).out.trim() === commit;
  }

  // The held head's commits under `commit`: another branch made on the head and worked on holds them, whether the held folder
  // is there or not. What the base holds by now is the repository's own, and so is what is built on it. (Not all the folder
  // had out: it may have had a branch of the owner's out, whose later work is not the head's.
  // Nor what a copy was started at when that is such a branch.)
  private async builtOn(r: HeadRow, workspace: string, commit: string, base: string[], had: string[]): Promise<string[]> {
    const made = await this.commits(workspace, "--no-walk", r.head_commit, ...this.branches(r).map((b) => `refs/heads/${b}`), ...new Set(had));
    if (!made.length) return []; // (another repository's)
    const under = new Set(await this.commits(workspace, commit, "--not", ...base, ...(r.apart ? [r.apart] : [])));
    return made.filter((c) => under.has(c));
  }

  // (A name or a commit this repository does not have counts for nothing.)
  private async commits(dir: string, ...of: string[]): Promise<string[]> {
    return (await git(dir, ["rev-list", "--ignore-missing", ...of, "--"], { read: true })).out.split("\n").filter(Boolean);
  }
  // A reflog, newest first.
  private async log(dir: string, of: string): Promise<Entry[]> {
    return (await git(dir, ["log", "-g", "--format=%H%x00%gD%x00%gs", of, "--"], { read: true })).out.split("\n").filter(Boolean)
      .map((l) => { const [commit, at, how] = l.split("\0"); return { commit: commit!, branch: at!.replace(/^(refs\/)?heads\/|@\{[^}]*\}$/g, ""), how: how ?? "" }; });
  }
  private async branchLogs(workspace: string): Promise<Map<string, Entry[]>> {
    const by = new Map<string, Entry[]>();
    for (const e of await this.log(workspace, "--branches")) by.get(e.branch)?.push(e) ?? by.set(e.branch, [e]);
    return by;
  }

  // What the head's branches had out, by their reflogs, which outlive the folder and go with a rename: its own branch, and
  // any other from where it had one of the head's commits out (made in the folder on the head, then amended or rebased).
  // Not what such a branch had before that, nor what is the base's or a trusted head's (`not`) or the owner's (`apart`).
  private async branchesHad(r: HeadRow, workspace: string, logs: Promise<Map<string, Entry[]>>, not: () => Promise<string[]>): Promise<string[]> {
    const left = new Map(await logs), names = new Set(this.branches(r));
    const out = [...names].flatMap((n) => (left.get(n) ?? []).map((e) => e.commit));
    for (const n of names) left.delete(n);
    const of = async (commits: string[], before: string[]) => {
      const some = new Set(await this.commits(workspace, ...commits, "--not", ...(await not()), ...(r.apart ? [r.apart] : []), ...before));
      return commits.filter((c) => some.has(c));
    };
    const heads = new Set(await of([r.head_commit, ...out], []));
    for (let more = true; more; ) {
      more = false;
      for (const [name, log] of left) {
        const from = log.some((e) => names.has(/^Branch: renamed refs\/heads\/(\S+) to /.exec(e.how)?.[1] ?? "")) ? log.length - 1 : log.findLastIndex((e) => heads.has(e.commit));
        if (from < 0) continue;
        // (Back at a commit it had before, what it takes after that is its own again, until it has the head's out once more.)
        const before = log.slice(from + 1).map((e) => e.commit), had = new Set(before), span: string[] = [];
        for (let k = from, on = true; k >= 0; k--) {
          const c = log[k]!.commit;
          if (heads.has(c)) on = true;
          else if (had.has(c)) on = false;
          if (on) span.push(c);
        }
        const its = await of(span, before);
        for (const c of its) heads.add(c);
        out.push(...its);
        names.add(name);
        left.delete(name);
        more = true;
      }
    }
    return out;
  }

  // The commits made in a tree's folder, on a branch or on none, for as long as it is there. (Not those it only had out.)
  private async madeIn(r: HeadRow): Promise<string[]> {
    return existsSync(r.path) ? (await this.log(r.path, "HEAD")).filter((e) => /^(commit|cherry-pick|am|revert)\b|\((pick|reword|edit|squash|fixup|continue)\)/.test(e.how)).map((e) => e.commit) : [];
  }

  private branches(r: HeadRow): string[] {
    return this.store.db.query<{ branch: string }, [string]>("SELECT branch FROM worktrees WHERE path = ?").all(r.path).map((w) => w.branch);
  }

  // A tree made from a held one is held as it is, until the owner trusts the head from a session in it (never, for a review's).
  carry(from: { path: string; apart?: string }, to: { path: string; sessionId: string; commit: string }) {
    const r = this.rows.get(from.path);
    if (r) this.put({ ...r, path: to.path, session_id: to.sessionId, state: r.state === "review" ? "review" : "held", head_commit: to.commit, apart: from.apart ?? r.apart, decided: Date.now() });
  }

  // The owner trusts the head of the session's folder: its files load as any repository's tree does.
  trust(sessionId: string) {
    const r = this.forSession(sessionId);
    if (r?.state === "held") this.put({ ...r, state: "owner", decided: Date.now() });
  }

  // What the page shows: nothing for a checkout made for a review, whose head is not the owner's to trust.
  view(sessionId: string) {
    const r = this.forSession(sessionId);
    return r && r.state !== "review" ? { held: r.state === "held", state: r.state, number: r.number, author: r.author, fork: r.fork === null ? null : r.fork === 1, why: r.why, base_ref: r.base_ref, merge_base: r.merge_base, head_commit: r.head_commit } : null;
  }
}
