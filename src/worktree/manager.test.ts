import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Store } from "../core/store.ts";
import { tempTree } from "../../test/env.ts";
import { summarizeChecks, Worktrees } from "./manager.ts";
import { setupHook } from "./setup.ts";

// Each test here runs git a dozen times or more, and on a busy disk one git
// command takes half a second: the 5 s default was passed in whole-suite runs.
setDefaultTimeout(20_000);

test("pull request checks in a few words", () => {
  expect(summarizeChecks([]).summary).toBe("none");
  expect(summarizeChecks([{ name: "a", conclusion: "SUCCESS" }, { name: "b", conclusion: "CANCELLED" }]).summary).toBe("passing");
  expect(summarizeChecks([{ name: "a", conclusion: "SUCCESS" }, { name: "b", status: "IN_PROGRESS" }]).summary).toBe("pending");
  const r = summarizeChecks([{ name: "a", conclusion: "FAILURE" }, { context: "ci/x", state: "PENDING" }]);
  expect(r.summary).toBe("failing");
  expect(r.rows.map((x) => x.status)).toEqual(["failed", "pending"]);
});

test("a worktree folder removed with git is not an empty branch", async () => {
  const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `wt-${process.pid}`);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
  try {
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a\n");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "init");
    const wts = new Worktrees(new Store(join(root, "state")), join(root, "wts"));
    const { wt } = await wts.create("s1", repo, "work", undefined);
    wts.adopt("s1", wt);
    writeFileSync(join(wt.path, "b"), "b\n");
    g(wt.path, "add", "-A");
    g(wt.path, "commit", "-qm", "work");
    g(repo, "worktree", "remove", wt.path);
    expect((await wts.status(wts.get("s1")!)).commits_ahead).toBe(1);
    const r = await wts.remove(wts.get("s1")!, false);
    expect(r.branch_deleted).toBe(false);
    expect(g(repo, "rev-list", "--count", `main..${wt.branch}`)).toBe("1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Parking keeps the working state as a commit on a ref of Keel's own. It is
// made under Keel's name: a machine with no git identity (a fresh home, a
// container) parks and restores a worktree like any other.
test("a worktree parks and comes back where git has no identity to commit under", async () => {
  const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `wt-park-${process.pid}`);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
  // No configured identity, and none guessed from the machine's name.
  const none: Record<string, string | undefined> = {
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.useConfigOnly", GIT_CONFIG_VALUE_0: "true",
    GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined, EMAIL: undefined,
  };
  const before = Object.fromEntries(Object.keys(none).map((k) => [k, process.env[k]]));
  try {
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a\n");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "init");
    const wts = new Worktrees(new Store(join(root, "state")), join(root, "wts"));
    const { wt } = await wts.create("s1", repo, "work", undefined);
    wts.adopt("s1", wt);
    writeFileSync(join(wt.path, "todo.md"), "not committed\n");
    for (const [k, v] of Object.entries(none)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    const parked = await wts.park(wts.get("s1")!);
    expect(parked.state).toBe("parked");
    expect(existsSync(wt.path)).toBe(false);
    const back = await wts.restore(parked);
    expect(back.state).toBe("active");
    expect(readFileSync(join(wt.path, "todo.md"), "utf8")).toBe("not committed\n");
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(root, { recursive: true, force: true });
  }
});

// A saved working state is a commit Keel makes for itself, under its own ref:
// the owner's when git has an identity, Keel's when it has none.
test("a parked worktree's saved state is the owner's commit, and Keel's where git has no identity", async () => {
  const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `wt-ident-${process.pid}`);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
  const kept = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_SYSTEM };
  // No identity from the machine: only what the repository itself says.
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";
  try {
    g(repo, "init", "-q", "-b", "main");
    g(repo, "config", "user.name", "The Owner");
    g(repo, "config", "user.email", "owner@example.test");
    writeFileSync(join(repo, "a"), "a\n");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "init");
    const wts = new Worktrees(new Store(join(root, "state")), join(root, "wts"));
    const author = async (session: string) => {
      const { wt } = await wts.create(session, repo, session, undefined);
      wts.adopt(session, wt);
      writeFileSync(join(wt.path, "b"), "b\n");
      const parked = await wts.park(wts.get(session)!);
      return g(repo, "log", "-1", "--format=%an <%ae>", parked.snapshot_ref!);
    };
    expect(await author("s1")).toBe("The Owner <owner@example.test>");
    g(repo, "config", "--unset", "user.name");
    g(repo, "config", "--unset", "user.email");
    g(repo, "config", "user.useConfigOnly", "true");
    expect(await author("s2")).toBe("Keel <keel@localhost>");
  } finally {
    for (const [k, v] of [["GIT_CONFIG_GLOBAL", kept.global], ["GIT_CONFIG_SYSTEM", kept.system]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
  }
});

test("the branches a worktree can start from: the default, local by recency, then remote, with who has one out", async () => {
  const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `wt-branches-${process.pid}`);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: date.next } }).trim();
  const date = { next: "2026-01-01T00:00:00Z" };
  const at = (d: string, f: () => string) => { date.next = d; return f(); };
  try {
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a\n");
    g(repo, "add", "-A");
    at("2026-01-01T00:00:00Z", () => g(repo, "commit", "-qm", "init"));
    // Each branch's tip is a commit of its own on a day of its own: old is the oldest, dev the newest.
    for (const [name, day] of [["old", "02"], ["dev", "03"]] as const) {
      g(repo, "checkout", "-q", "-b", name, "main");
      writeFileSync(join(repo, name), `${name}\n`);
      g(repo, "add", "-A");
      at(`2026-01-${day}T00:00:00Z`, () => g(repo, "commit", "-qm", name));
    }
    g(repo, "checkout", "-q", "main");
    // A remote-only branch, and one that a local branch stands for.
    g(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    g(repo, "update-ref", "refs/remotes/origin/feature", "HEAD");
    g(repo, "update-ref", "refs/remotes/origin/dev", "HEAD");
    g(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const store = new Store(join(root, "state"));
    const wts = new Worktrees(store, join(root, "wts"));
    const s = store.createSession({ workspace: repo, model: "m", title: "holds dev" });
    const made = await wts.create(s.id, repo, "holds", "dev");
    wts.adopt(s.id, made.wt);
    store.updateSession(s.id, { workspace: made.cwd });
    // The session works on a branch of its own: the list names it, a base it came from is not "out".
    const r = await wts.branches(repo);
    expect(r.default).toBe("main");
    expect(r.branches.filter((b) => b.kind === "local").map((b) => b.name).sort()).toEqual(["dev", "keel/holds-" + s.id.replace(/-/g, "").slice(-6), "main", "old"].sort());
    expect(r.branches.filter((b) => b.kind === "remote").map((b) => b.name)).toEqual(["origin/feature"]);
    expect(r.branches.find((b) => b.name === made.wt.branch)?.session?.title).toBe("holds dev");
    expect(r.branches.find((b) => b.name === "dev")?.session).toBe(null);
    const local = r.branches.filter((b) => b.kind === "local");
    expect(local.map((b) => b.name).filter((n) => ["old", "dev", "main"].includes(n))).toEqual(["dev", "old", "main"]);
    // A base of its own names the commit the worktree starts from.
    const from = await wts.create("s2", repo, "from dev", "dev");
    expect(from.wt.base).toBe("dev");
    await expect(wts.branches(join(root, "nowhere"))).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Nothing records a worktree until create returns: a step after `git worktree add` that throws must not
// leave the checkout or its branch behind.
test("a worktree whose .worktreeinclude copy fails is removed with its branch", async () => {
  const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `wt-fail-${process.pid}`);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
  try {
    g(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a\n");
    writeFileSync(join(repo, ".gitignore"), ".env*\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env*\n");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "init");
    // A listed file that cannot be copied: a link to nothing.
    symlinkSync(join(root, "missing"), join(repo, ".env.local"));
    const wts = new Worktrees(new Store(join(root, "state")), join(root, "wts"));
    const before = [g(repo, "worktree", "list"), g(repo, "branch", "--list", "keel/*")];
    const err = await wts.create("s1", repo, "work", undefined).then(() => null, (e: Error) => e);
    expect(err).not.toBeNull();
    expect(err!.message).toContain("were removed");
    expect([g(repo, "worktree", "list"), g(repo, "branch", "--list", "keel/*")]).toEqual(before);
    expect(readdirSync(join(root, "wts"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A repository with one commit and its worktrees, for the cases below.
function scratch(name: string) {
  const root = tempTree(`keel-wt-${name}-`);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
  g(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a"), "a\n");
  writeFileSync(join(repo, "b"), "b\n");
  g(repo, "add", "-A");
  g(repo, "commit", "-qm", "init");
  const store = new Store(join(root, "state"));
  const wts = new Worktrees(store, join(root, "wts"));
  const made = async (title: string) => {
    const s = store.createSession({ workspace: repo, model: "m", title });
    const { wt, cwd } = await wts.create(s.id, repo, title);
    wts.adopt(s.id, wt);
    return { s: store.updateSession(s.id, { workspace: cwd })!, w: () => wts.get(s.id)! };
  };
  const commit = (dir: string, file: string) => { writeFileSync(join(dir, file), `${file}\n`); g(dir, "add", "-A"); g(dir, "commit", "-qm", file); return g(dir, "rev-parse", "HEAD"); };
  // The refs, and the worktrees' HEADs, that hold a commit.
  const heldBy = (sha: string) => [...g(repo, "for-each-ref", "--contains", sha, "--format=%(refname)").split("\n").filter(Boolean),
    ...g(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("HEAD ")).map((l) => l.slice(5)).filter((h) => g(repo, "rev-list", h).split("\n").includes(sha))];
  return { root, repo, g, store, wts, made, commit, heldBy };
}

test("removing a worktree whose HEAD left its branch keeps the branch's commits", async () => {
  const t = scratch("off-branch");
  const x = await t.made("off");
  const sha = t.commit(x.w().path, "work");
  t.g(x.w().path, "checkout", "-q", "--detach", "main");
  expect((await t.wts.status(x.w())).commits_ahead).toBe(1);
  expect(await t.wts.remove(x.w(), false)).toMatchObject({ removed: false, branch_deleted: false });
  expect(await t.wts.remove(x.w(), true)).toMatchObject({ removed: true, branch_deleted: false });
  expect(t.heldBy(sha)).toEqual([`refs/heads/${x.w().branch}`]);
});

test("commits made on a detached HEAD outlive the worktree's removal, its park and its restore", async () => {
  const t = scratch("detached");
  for (const how of ["remove", "park"] as const) {
    const x = await t.made(how);
    t.g(x.w().path, "checkout", "-q", "--detach");
    const sha = t.commit(x.w().path, how);
    writeFileSync(join(x.w().path, "loose"), "not committed\n");
    if (how === "remove") expect((await t.wts.remove(x.w(), true)).snapshot_ref).toBeTruthy(); else await t.wts.park(x.w());
    expect(t.heldBy(sha)).toHaveLength(1);
    await t.wts.restore(x.w());
    expect(t.g(x.w().path, "rev-parse", "HEAD")).toBe(sha);
    expect(t.g(x.w().path, "status", "--porcelain")).toBe("?? loose");
  }
  // With nothing uncommitted there is a snapshot too.
  const y = await t.made("clean");
  t.g(y.w().path, "checkout", "-q", "--detach");
  const sha = t.commit(y.w().path, "clean");
  expect((await t.wts.remove(y.w(), true)).snapshot_ref).toBeTruthy();
  expect(t.heldBy(sha)).toHaveLength(1);
});

test("a handoff to the main checkout is refused while a detached HEAD holds commits no branch has", async () => {
  const t = scratch("to-main");
  const x = await t.made("back");
  t.g(x.w().path, "checkout", "-q", "--detach");
  t.commit(x.w().path, "work");
  await expect(t.wts.toMain(x.w(), x.s)).rejects.toThrow("holds 1 commit that no branch has");
  expect(existsSync(join(x.w().path, "work"))).toBe(true);
  t.g(x.w().path, "checkout", "-q", "-B", x.w().branch);
  await t.wts.toMain(x.w(), x.s);
  expect(existsSync(join(t.repo, "work"))).toBe(true);
});

test("a move to a worktree leaves alone what changes in the main checkout meanwhile, and its setup runs after it", async () => {
  const t = scratch("to-worktree");
  mkdirSync(join(t.repo, ".keel"));
  writeFileSync(join(t.repo, ".keel", "worktree.json"), JSON.stringify({ setup: ["echo ran > marker"] }));
  t.commit(t.repo, "c");
  expect(t.wts.setupPins.pin(t.repo, t.wts.setupPins.show(t.repo).sha256!)).toBeNull();
  writeFileSync(join(t.repo, "a"), "a edited\n");
  writeFileSync(join(t.repo, "b"), "b edited\n");
  writeFileSync(join(t.repo, "new*"), "new\n");
  rmSync(join(t.repo, "c"));
  const create = t.wts.create.bind(t.wts);
  t.wts.create = async (...a) => { const r = await create(...a); writeFileSync(join(t.repo, "late"), "late\n"); writeFileSync(join(t.repo, "b"), "b edited late\n"); return r; };
  const s = t.store.createSession({ workspace: t.repo, model: "m", title: "move" });
  const confine = setupHook.confine;
  setupHook.confine = () => ({});
  try {
    const r = await t.wts.toWorktree(s);
    expect(r.late).toEqual(["b", "late"]);
    expect(t.g(t.repo, "status", "--porcelain").split("\n").map((l) => l.trim())).toEqual(["M b", "?? late"]);
    expect(readFileSync(join(t.repo, "b"), "utf8")).toBe("b edited late\n");
    expect(["a", "b", "new*"].map((f) => readFileSync(join(r.wt.path, f), "utf8"))).toEqual(["a edited\n", "b edited\n", "new\n"]);
    expect([existsSync(join(r.wt.path, "c")), existsSync(join(t.repo, "c"))]).toEqual([false, true]);
    // Nothing slow stands between the saved state and the cleared checkout.
    expect(existsSync(join(r.wt.path, "marker"))).toBe(false);
    t.wts.adopt(s.id, r.wt);
    expect((await t.wts.settleSetup(s.id))?.setup).toMatchObject({ state: "ok" });
    expect(existsSync(join(r.wt.path, "marker"))).toBe(true);
  } finally { setupHook.confine = confine; }
});

test("the .worktreeinclude copy writes nothing through links the checkout holds, nor over its files", async () => {
  const t = scratch("carry");
  const out = join(t.root, "out");
  mkdirSync(out);
  writeFileSync(join(out, "file"), "ORIGINAL\n");
  // The head of another person: links where the owner's ignored files go, and a file of its own.
  t.g(t.repo, "checkout", "-q", "-b", "head");
  symlinkSync(join(out, "file"), join(t.repo, ".env"));
  symlinkSync(out, join(t.repo, "conf"));
  writeFileSync(join(t.repo, "own.key"), "theirs\n");
  t.g(t.repo, "add", "-A");
  t.g(t.repo, "commit", "-qm", "head");
  t.g(t.repo, "checkout", "-q", "main");
  writeFileSync(join(t.repo, ".worktreeinclude"), ".env\nconf/\nkeys/\n*.key\n");
  mkdirSync(join(t.repo, "conf"));
  mkdirSync(join(t.repo, "keys", "deep"), { recursive: true });
  for (const f of [".env", "conf/key", "own.key", "keys/deep/k"]) writeFileSync(join(t.repo, f), "SECRET\n");
  const said: string[][] = [];
  setupHook.notCopied = (_id, files) => said.push(files);
  try {
    const { wt } = await t.wts.create("s1", t.repo, "at head", "head");
    t.wts.adopt("s1", wt);
    expect(readdirSync(out)).toEqual(["file"]);
    expect(readFileSync(join(out, "file"), "utf8")).toBe("ORIGINAL\n");
    expect(readFileSync(join(wt.path, "own.key"), "utf8")).toBe("theirs\n");
    expect(readFileSync(join(wt.path, "keys/deep/k"), "utf8")).toBe("SECRET\n");
    expect(said).toEqual([[".env", "conf/key", "own.key"]]);
  } finally { setupHook.notCopied = undefined; }
});
