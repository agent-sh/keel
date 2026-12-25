// What the reviewer of a pull request is told: the base's instruction files, never the ones the head brings.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubStandin, TOKEN } from "../../test/e2e/fixtures/github-standin.ts";
import { ownEnv, tempTree } from "../../test/env.ts";
import { alertHook } from "../automation/core.ts";
import { Bus } from "../core/bus.ts";
import { ErrorTracker } from "../core/errors.ts";
import { Store } from "../core/store.ts";
import { allHooks } from "../engine/hooks.ts";
import { instructionFiles, instructionFilter } from "../engine/turn.ts";
import { headHold } from "../safety/head-trust.ts";
import { sandboxStatus } from "../safety/sandbox.ts";
import { gate, permissionRoutes, useGate } from "../server/routes/permissions.ts";
import { headsRef, trustRoutes } from "../server/routes/trust.ts";
import { skillFilter } from "../tools/skills.ts";
import { Worktrees } from "../worktree/manager.ts";
import { headHeld, setupHook } from "../worktree/setup.ts";
import { forgetToken } from "./github.ts";
import { PrWatcher, type Auto } from "./watch.ts";

setDefaultTimeout(30_000);
const hooksBefore = new Set(allHooks()), gateBefore = gate;
// The alerts module sets this hook when an earlier test file imported it, and no automation runs here.
const raiseBefore = alertHook.raise;
alertHook.raise = undefined;
afterAll(() => {
  alertHook.raise = raiseBefore;
  useGate(gateBefore);
  for (const h of [...allHooks()]) if (!hooksBefore.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
  instructionFilter.file = undefined; headHold.of = undefined; headHeld.of = headHeld.from = headHeld.carry = undefined; setupHook.headTrusted = undefined; for (const k of Object.keys(skillFilter)) delete (skillFilter as any)[k];
});

test.skipIf(!sandboxStatus().available)("a review's prompt holds the base's instruction files, not the head's", async () => {
  ownEnv({ KEEL_GITHUB_API: "http://127.0.0.1:9" }); // a stand-in's address: the clone address may be a folder
  const root = tempTree("keel-prreview-");
  const work = join(root, "work"), bare = join(root, "origin.git");
  mkdirSync(work);
  const g = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" }).trim();
  g(root, "init", "-q", "--bare", bare);
  g(work, "init", "-q", "-b", "main");
  const commit = (files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) writeFileSync(join(work, f), t); g(work, "add", "-A"); g(work, "commit", "-qm", "c"); };
  commit({ "AGENTS.md": "BASE-RULE\n" });
  g(work, "push", "-q", bare, "main");
  commit({ "AGENTS.md": "HEAD-RULE\n", "CLAUDE.md": "HEAD-NEW\n", "a.py": "x = 1\n" });
  g(work, "push", "-q", bare, "HEAD:refs/pull/3/head");
  const head = g(work, "rev-parse", "HEAD");

  const store = new Store(join(root, "state")), bus = new Bus();
  const prompts: string[] = [];
  const engine = { isRunning: () => false, send: (id: string) => { prompts.push(instructionFiles(store.session(id)!.workspace)); } };
  const providers = { defaultModel: async () => "m", resolve: async () => ({ provider: { id: "p" }, info: { id: "p:m", context: 100_000 } }) };
  const deps = { store, bus, errors: new ErrorTracker(store, bus), providers, workspace: work, engine } as any;
  permissionRoutes(deps);
  trustRoutes(deps);
  store.migrate("CREATE TABLE IF NOT EXISTS review_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"); // the review routes' own
  const w = new PrWatcher(deps);
  const pull = { number: 3, head, base: "main", title: "t", url: "", author: "stranger", clone_url: bare };
  store.db.query("INSERT INTO pr_heads (repo, number, head, data) VALUES ('acme/widgets', 3, ?, ?)").run(head, JSON.stringify(pull));
  const { review } = w.claim({ ...pull, repo: "acme/widgets" } as any, "opened");
  for (let i = 0; i < 400 && ["queued", "running"].includes(w.review(review.id)!.state) && !prompts.length; i++) await Bun.sleep(25);
  expect(w.review(review.id)).toMatchObject({ state: "running" });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("BASE-RULE");
  expect(prompts[0]).not.toContain("HEAD-");
  // A worktree made from the checkout holds the same files: held as it is, and no more the owner's to trust.
  const wts = new Worktrees(store, join(root, "wt")), from = store.session(w.review(review.id)!.session_id!)!;
  const { wt, cwd } = await wts.create("copy-aaaaaa", from.workspace, "part", undefined, from.id);
  const copy = store.createSession({ model: "m", workspace: cwd, title: "part" });
  wts.adopt(copy.id, wt);
  expect(instructionFiles(cwd)).toContain("BASE-RULE");
  expect(instructionFiles(cwd)).not.toContain("HEAD-");
  headsRef!.trust(copy.id);
  expect(headHold.of?.(cwd)).toMatchObject({ root: wt.path, number: 3 });
  expect(headsRef!.view(copy.id)).toBeNull();
  // The review says nothing of who wrote the commits: the same head in the owner's own checkout is not held for it.
  expect(await headHeld.from!(work, head)).toBeUndefined();
  // A newer head's review begins while this one's reviewer works: this one's checkout stays until its turn ends.
  commit({ "a.py": "x = 2\n" });
  g(work, "push", "-q", bare, "HEAD:refs/pull/3/head");
  const next = w.claim({ ...pull, head: g(work, "rev-parse", "HEAD"), repo: "acme/widgets" } as any, "updated").review;
  for (let i = 0; i < 400 && w.review(next.id)!.state !== "failed" && prompts.length < 2; i++) await Bun.sleep(25);
  const folder = (id: string) => store.session(w.review(id)!.session_id!)!.workspace;
  await Bun.sleep(200);
  expect([existsSync(folder(review.id)), existsSync(folder(next.id))]).toEqual([true, true]);
  await w.turnEnded(w.review(review.id)!.session_id!, "interrupted");
  for (let i = 0; i < 200 && existsSync(folder(review.id)); i++) await Bun.sleep(25);
  expect([existsSync(folder(review.id)), existsSync(folder(next.id))]).toEqual([false, true]);
  // The owner is asked nothing about it: no chip offers to trust the head under review.
  expect(headsRef!.view(w.review(review.id)!.session_id!)).toBeNull();
  w.stop();
});

// A watcher of acme/widgets over a stand-in of GitHub's API, whose reviews are claimed and not started.
async function polled(auto: Auto = "push") {
  const root = tempTree("keel-prpoll-"), gh = new GitHubStandin();
  ownEnv({ KEEL_GITHUB_API: await gh.start(), GH_TOKEN: TOKEN });
  afterAll(() => gh.stop());
  forgetToken();
  gh.repo("acme/widgets", "");
  const store = new Store(join(root, "state")), bus = new Bus();
  const w = new PrWatcher({ store, bus, errors: new ErrorTracker(store, bus), engine: { isRunning: () => true } } as any);
  (w as any).start = async () => {};
  w.watch("acme/widgets", { auto });
  w.stop(); // (its own timer: each poll here is asked for)
  const poll = async () => { await (w as any).poll(store.db.query("SELECT * FROM pr_watch").get()); return w.reviews().map((r) => [r.number, r.head[0]!, r.why]).reverse(); };
  const pull = (number: number, h: string, draft = false) => ({ number, head: h.repeat(40), title: "t", draft });
  const list = (...p: ReturnType<typeof pull>[]) => { gh.pulls.set("acme/widgets", p); };
  return { gh, w, store, poll, pull, list };
}

test("a draft marked ready with no push is reviewed; one that was open when the watch began is not", async () => {
  for (const auto of ["push", "open"] as const) {
    const { poll, pull, list } = await polled(auto);
    list(pull(1, "a", true));
    await poll(); // the first listing
    list(pull(1, "a", true), pull(2, "b", true));
    expect(await poll()).toEqual([]);
    list(pull(1, "a", true), pull(2, "c", true)); // a push to a draft
    expect(await poll()).toEqual([]);
    list(pull(1, "a"), pull(2, "c"));
    expect(await poll()).toEqual([[2, "c", "opened"]]);
    // Back to a draft, a push there, and ready again: a new head for "push", no new pull request for "open".
    list(pull(1, "a"), pull(2, "d", true));
    await poll();
    list(pull(1, "a"), pull(2, "d"));
    expect(await poll()).toEqual([[2, "c", "opened"], ...(auto === "push" ? [[2, "d", "updated"]] : [])] as any);
  }
});

test("a later page that fails loses nothing of the earlier ones: the next poll reads their new heads and comments", async () => {
  const { gh, poll, pull, list, store } = await polled();
  gh.pageSize = 1;
  list(pull(1, "a"), pull(2, "b"));
  await poll();
  // Page 1 (the newest pull request) has a new head while page 2 fails.
  list(pull(1, "a"), pull(2, "c"));
  gh.fail = /\/pulls\?.*&page=2/;
  expect(await poll()).toEqual([]);
  gh.fail = undefined;
  expect(await poll()).toEqual([[2, "c", "updated"]]);
  // The comments the same: the newest page holds one that asks nothing, the one that asks is on the page that fails.
  const says = (id: number, body: string) => ({ id, pr: 1, body, association: "OWNER" });
  gh.comments.set("acme/widgets", [says(1, "old")]);
  await poll();
  gh.comments.set("acme/widgets", [says(1, "old"), says(2, "@keel review"), says(3, "thanks")]);
  gh.fail = /\/comments\?.*&page=2/;
  expect(await poll()).toHaveLength(1);
  gh.fail = undefined;
  expect(await poll()).toEqual([[2, "c", "updated"], [1, "a", "asked"]]);
  // Nothing new: every request is a 304.
  const before = gh.log.length;
  await poll();
  expect(gh.log.slice(before).map((l) => l.status)).toEqual([304, 304, 304]);
  expect(store.db.query("SELECT error FROM pr_watch").get()).toEqual({ error: null });
});

test("a running review keeps its checkout when a newer head's begins, its pull request closes or the watch ends, until its turn ends", async () => {
  const { w, store, poll, pull, list } = await polled();
  const run = (number: number, h: string, state = "running") => {
    const { review } = w.claim({ ...pull(number, h), base: "main", url: "", author: "a", clone_url: "", repo: "acme/widgets" } as any, "opened");
    const wt = (w as any).wtDir(review) as string;
    mkdirSync(wt, { recursive: true });
    const s = store.createSession({ model: "m", workspace: wt, title: "r" });
    (w as any).save({ ...review, state, session_id: s.id });
    return { id: review.id, s: s.id, wt };
  };
  const gone = async (wt: string) => { for (let i = 0; i < 200 && existsSync(wt); i++) await Bun.sleep(10); return !existsSync(wt); };
  const settle = () => Bun.sleep(100);
  list(pull(1, "a"), pull(2, "b"), pull(3, "c"));
  await poll();
  const closed = run(1, "a"), read = run(2, "b", "draft"), older = run(3, "c");
  await Bun.sleep(2);
  const newer = run(3, "d");
  list(pull(3, "d"));
  await poll();
  expect(await gone(read.wt)).toBe(true); // a finished one's goes at once
  await settle();
  expect([closed.wt, older.wt, newer.wt].map(existsSync)).toEqual([true, true, true]);
  store.append(older.s, "assistant", { blocks: [{ type: "text", text: '{"findings":[],"overall_explanation":"fine","overall_correctness":"patch is correct"}' }] });
  await w.turnEnded(older.s, "end_turn");
  expect(w.review(older.id)!.state).toBe("draft");
  await w.turnEnded(closed.s, "interrupted");
  expect([await gone(older.wt), await gone(closed.wt)]).toEqual([true, true]);
  w.unwatch("acme/widgets");
  await settle();
  expect(existsSync(newer.wt)).toBe(true);
  await w.turnEnded(newer.s, "interrupted");
  expect(await gone(newer.wt)).toBe(true);
});

test("a review posted by itself is read for private words first: a hit keeps the draft with the words, and the owner may post it", async () => {
  const { w, gh, store, poll, pull, list } = await polled();
  if (!gate) permissionRoutes({ store, bus: new Bus(), errors: new ErrorTracker(store, new Bus()), engine: { isRunning: () => false } } as any);
  const before = gate!.publicSend;
  let seen = "public" as "public" | "private" | "unknown", asked = "";
  gate!.publicSend = { visibility: async (r) => { asked = `${r.host}/${r.path.join("/")}`; return seen; }, words: async () => ({ words: { terms: ["buildbox"], projects: [], homes: [], sentences: [] }, folders: new Map() }) };
  try {
    w.update("acme/widgets", { post: true });
    const review = async (number: number, h: string, title: string) => {
      list(...[...gh.pulls.get("acme/widgets")!, pull(number, h)] as any);
      await poll();
      const r = w.reviews().find((x) => x.number === number)!;
      const s = store.createSession({ model: "m", workspace: "/", title: "r" });
      (w as any).save({ ...r, state: "running", session_id: s.id }, { "a.py": [[1, 9]] });
      store.append(s.id, "assistant", { blocks: [{ type: "text", text: JSON.stringify({ findings: [{ file: "a.py", line: 2, title }], overall_explanation: "x", overall_correctness: "patch is incorrect" }) }] });
      await w.turnEnded(s.id, "end_turn");
      for (let i = 0; i < 200 && !(w.review(r.id)!.state === "posted" || w.review(r.id)!.post_error); i++) await Bun.sleep(10);
      return w.review(r.id)!;
    };
    await poll();
    const held = await review(1, "a", "Breaks on buildbox");
    expect(asked).toBe("127.0.0.1/acme/widgets");
    expect(held.state).toBe("draft");
    expect(held.post_error).toContain("the comment on a.py:1: a private host name or word (buildbox)");
    expect(gh.posted).toEqual([]);
    seen = "unknown";
    expect((await review(2, "b", "Breaks on buildbox")).state).toBe("draft");
    expect((await review(3, "c", "Divides by zero")).state).toBe("posted");
    seen = "private";
    expect((await review(4, "d", "Breaks on buildbox")).state).toBe("posted");
    // The owner read the draft and posts it.
    seen = "public";
    expect(await w.post(held.id, "owner")).toMatchObject({ state: "posted", posted_by: "owner" });
    expect(gh.posted.map((p) => p.number)).toEqual([3, 4, 1]);
  } finally { gate!.publicSend = before; }
});
