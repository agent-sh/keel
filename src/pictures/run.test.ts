// A head's run, and the one Take again starts in its place.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { bindPictures, byId, filesOf, ofHead, startFor } from "./run.ts";

const root = tempTree("keel-pictures-");
writeFileSync(join(root, "gitconfig"), "[user]\n\tname = t\n\temail = t@t\n");
ownEnv({ GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });

test("Take again gives the head's new run an id no run had, so no browser shows the old run's pictures for it", async () => {
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".keel"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, ".keel/pictures.json"), JSON.stringify({ run: "bun pic.mjs", pages: ["ui/"], specs: ["test/*.spec.ts"], sizes: ["390x844"], themes: ["light"] }));
  g("add", "-A"); g("commit", "-qm", "init");
  g("checkout", "-q", "-b", "keel/a");
  writeFileSync(join(repo, "notes.md"), "x\n"); // (no page file: the run is made and skipped, and no command runs)
  g("add", "-A"); g("commit", "-qm", "notes");
  await bindPictures({ store: new Store(join(root, "state")), bus: new Bus(), capture: (e) => { throw e; }, perm: () => undefined, confine: () => undefined });
  const first = (await startFor({ folder: repo, session_id: null }))!;
  expect(first.state).toBe("skipped");
  const file = join(filesOf(first.id, "after"), "x.png");
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "");
  const second = (await startFor({ folder: repo, session_id: null, again: true }))!;
  expect(second.id).toBeGreaterThan(first.id);
  expect(byId(first.id)).toBeUndefined();
  expect(ofHead(second.common, second.head)!.id).toBe(second.id);
  for (let i = 0; i < 200 && existsSync(file); i++) await Bun.sleep(10);
  expect(existsSync(file)).toBe(false);
});
