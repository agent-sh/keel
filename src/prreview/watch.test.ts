// What the reviewer of a pull request is told: the base's instruction files, never the ones the head brings.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { PrWatcher } from "./watch.ts";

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
