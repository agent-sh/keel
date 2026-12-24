import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTree } from "../../test/env.ts";
import { Store } from "../core/store.ts";
import { packagesFor } from "./before-run.ts";
import { bindCache, BUDGET_BYTES, evict, evictOf, foldersOf, MAX_AGE_MS, release, relinkOf } from "./package-cache.ts";

const GB = 1024 ** 3;
const day = 24 * 3600_000;

test("old entries go by age, and past the budget the ones used longest ago that do not fit", () => {
  const now = 100 * day;
  const e = (key: string, gb: number, daysAgo: number) => ({ key, bytes: gb * GB, used: now - daysAgo * day });
  // Within the budget and the age: nothing goes.
  expect(evictOf([e("a", 1, 0), e("b", 1, 1), e("c", 1, 2)], now, new Set())).toEqual([]);
  // Past the age: it goes, whatever room is left.
  expect(evictOf([e("a", 1, 0), e("old", 0.1, 4)], now, new Set())).toEqual(["old"]);
  // Over the budget: from the one used last down, an entry that does not fit with those kept goes.
  expect(evictOf([e("a", 1.5, 0), e("b", 1.5, 1), e("c", 1.5, 2), e("d", 0.5, 2.5)], now, new Set())).toEqual(["c"]);
  // One in use stays, and counts first.
  expect(evictOf([e("a", 1.5, 0), e("b", 1.5, 1), e("c", 1.5, 2)], now, new Set(["c"]))).toEqual(["b"]);
  expect(evictOf([e("a", 1, 0), e("held", 1, 5)], now, new Set(["held"]))).toEqual([]);
  // The one used last stays even alone over the budget (else it would install at every report), and old.
  expect(evictOf([e("huge", 9, 6), e("b", 1, 7)], now, new Set())).toEqual(["b"]);
  expect(BUDGET_BYTES).toBe(4 * GB);
  expect(MAX_AGE_MS).toBe(3 * day);
});

test("the packages folders an install made are the top ones of what git lists as untracked", () => {
  const listed = ["node_modules/", "packages/a/node_modules/", "a.test.ts", "packages/a/node_modules/x/node_modules/", "dist/", ""].join("\0");
  expect(foldersOf(listed)).toEqual(["node_modules", "packages/a/node_modules"]);
  expect(foldersOf("")).toEqual([]);
});

test("a link of the packages that leaves them points through the entry's root; one inside them stays", () => {
  const p = { folders: ["/s/w/node_modules", "/s/w/packages/a/node_modules"], lockDir: "/s/w", scratch: "/s", entry: "/c/k" };
  // A workspace package: through root, to the checkout that uses the entry now.
  expect(relinkOf("/s/w/node_modules/a", "../packages/a", p)).toBe("/c/k/root/packages/a");
  expect(relinkOf("/s/w/node_modules/@x/b", "../../vendor/b", p)).toBe("/c/k/root/vendor/b");
  // Within the packages folders: the same relative link works in the entry.
  expect(relinkOf("/s/w/node_modules/.bin/tsc", "../typescript/bin/tsc", p)).toBeUndefined();
  expect(relinkOf("/s/w/packages/a/node_modules/y", "../../../node_modules/y", p)).toBeUndefined();
  // Absolute: into the checkout's packages goes to the entry's copy, elsewhere in the checkout through root,
  // out of the checkout (a global store) stays.
  expect(relinkOf("/s/w/node_modules/y", "/s/w/node_modules/.store/y", p)).toBe("/c/k/tree/node_modules/.store/y");
  expect(relinkOf("/s/w/node_modules/a", "/s/w/packages/a", p)).toBe("/c/k/root/packages/a");
  expect(relinkOf("/s/w/node_modules/z", "/home/u/.store/z", p)).toBeUndefined();
});

// Checks beside two agents need the packages of one lockfile at once. `workspace`: the install links a package of the checkout.
async function twoRuns(workspace: boolean) {
  const root = tempTree("package-cache-");
  const store = new Store(join(root, "state"));
  await bindCache(store);
  let installs = 0;
  const run = async (name: string) => {
    const scratch = join(root, name);
    mkdirSync(join(scratch, "packages/a"), { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: scratch });
    writeFileSync(join(scratch, "package.json"), JSON.stringify({ dependencies: { x: "1" } }));
    writeFileSync(join(scratch, "bun.lock"), "lock");
    writeFileSync(join(scratch, "packages/a/index.js"), name);
    const got = await packagesFor({ scratch, checkDir: ".", sources: [], path: process.env.PATH!, common: root, again: false, how: "test" }, async (cwd) => {
      installs++;
      mkdirSync(join(cwd, "node_modules/x"), { recursive: true });
      writeFileSync(join(cwd, "node_modules/x/index.js"), "x");
      if (workspace) symlinkSync("../packages/a", join(cwd, "node_modules/a"));
      return { exit: 0 };
    });
    return { got, read: (p: string) => readFileSync(join(scratch, "node_modules", p, "index.js"), "utf8") };
  };
  return { run, installs: () => installs, end: () => store.db.close(),
    newer: () => store.db.run("INSERT INTO package_cache (key, repo, lock, state, dirs, bytes, made, used) VALUES ('newer', '', '', 'ok', '[]', 0, 0, ?)", [Date.now() + 1000]) };
}
const FAR = () => Date.now() + 2 * MAX_AGE_MS;

test("two runs of one lockfile at once: each reads its own workspace packages", async () => {
  const t = await twoRuns(true);
  try {
    const one = await t.run("one");
    const two = await t.run("two");
    expect([one.read("a"), two.read("a")]).toEqual(["one", "two"]);
    expect([one.read("x"), two.read("x")]).toEqual(["x", "x"]);
    expect(two.got.note).toContain("another run uses the kept ones");
    // The first one ended: the next run has the kept packages, pointed at its own checkout.
    release(one.got.held!);
    const three = await t.run("three");
    expect(three.read("a")).toBe("three");
    expect(t.installs()).toBe(2);
    release(three.got.held!);
  } finally { t.end(); }
});

test("two runs share kept packages with no link into a checkout, and they stay until both ended", async () => {
  const t = await twoRuns(false);
  try {
    const one = await t.run("one");
    const two = await t.run("two");
    expect(t.installs()).toBe(1);
    const entry = two.got.shown![0]!;
    release(one.got.held!);
    // (The entry used last never goes: this one is used after it.)
    t.newer();
    await evict(FAR());
    expect(existsSync(entry)).toBe(true);
    expect(two.read("x")).toBe("x");
    release(two.got.held!);
    await evict(FAR());
    expect(existsSync(entry)).toBe(false);
  } finally { t.end(); }
});
