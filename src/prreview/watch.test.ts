// What the reviewer of a pull request is told: the base's instruction files, never the ones the head brings.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubStandin, TOKEN } from "../../test/e2e/fixtures/github-standin.ts";
import { ownEnv, tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { ErrorTracker } from "../core/errors.ts";
import { Store } from "../core/store.ts";
import { allHooks } from "../engine/hooks.ts";
import { instructionFiles, instructionFilter } from "../engine/turn.ts";
import { headHold } from "../safety/head-trust.ts";
import { sandboxStatus } from "../safety/sandbox.ts";
import { permissionRoutes } from "../server/routes/permissions.ts";
import { headsRef, trustRoutes } from "../server/routes/trust.ts";
import { skillFilter } from "../tools/skills.ts";
import { headHeld, setupHook } from "../worktree/setup.ts";
import { forgetToken } from "./github.ts";
import { PrWatcher, type Auto } from "./watch.ts";

setDefaultTimeout(30_000);
const hooksBefore = new Set(allHooks());
afterAll(() => {
  for (const h of [...allHooks()]) if (!hooksBefore.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
  instructionFilter.file = undefined; headHold.of = undefined; headHeld.of = undefined; setupHook.headTrusted = undefined; for (const k of Object.keys(skillFilter)) delete (skillFilter as any)[k];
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
