// The landing queue against real git: what it must never do to the owner's
// repository (land a tree no check passed on, move a checkout with work in
// it, push what did not land here, run the after step on another branch),
// who may queue which branch, and what a restart in the middle leaves.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownEnv } from "../../test/env.ts";
import { bindLedger, unbindLedger } from "../checks/ledger.ts";
import { Store } from "../core/store.ts";
import { Overlaps } from "../worktree/overlap-scan.ts";
import { Worktrees } from "../worktree/manager.ts";
import { LandingQueue, type QueueDeps } from "./queue.ts";

// Each case runs git a few dozen times and a check or two.
setDefaultTimeout(60_000);

const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `landing-${process.pid}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "gitconfig"), "[user]\n\tname = t\n\temail = t@t\n");
ownEnv({ GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
afterAll(() => { unbindLedger(); rmSync(root, { recursive: true, force: true }); });

const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
const tryG = (cwd: string, ...a: string[]) => { try { return g(cwd, ...a); } catch { return null; } };
let n = 0;

type Setup = { checks?: Record<string, unknown>; land?: Record<string, unknown>; files?: Record<string, string>; origin?: boolean };
function setup(o: Setup = {}) {
  const dir = join(root, `case-${++n}`);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".keel"), { recursive: true });
  g(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "notes.md"), Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  writeFileSync(join(repo, "marker.txt"), "main\n");
  writeFileSync(join(repo, "check.sh"), "true\n");
  for (const [f, t] of Object.entries(o.files ?? {})) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), t); }
  writeFileSync(join(repo, ".keel/checks.json"), JSON.stringify({ checks: o.checks ?? { test: "sh check.sh" }, land: { checks: Object.keys(o.checks ?? { test: 1 }), ...o.land } }));
  g(repo, "add", "-A");
  g(repo, "commit", "-qm", "init");
  if (o.origin) {
    g(dir, "init", "-q", "--bare", "origin.git");
    g(repo, "remote", "add", "origin", join(dir, "origin.git"));
    g(repo, "push", "-q", "origin", "main");
  }
  const store = new Store(join(dir, "state"));
  if (!store.columnExists("sessions", "parent_id")) store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT");
  new Worktrees(store, join(dir, "wt"));
  bindLedger(store);
  // (A landing schedules a forecast pass of its own; one that runs after the file removed its folders fails, and is no finding.)
  const ov = new Overlaps(store, { changed: () => {}, failed: () => {} });
  const session = (title: string, parent?: string) => {
    const s = store.createSession({ model: "scripted:stand-in", workspace: repo, title });
    if (parent) store.db.run("UPDATE sessions SET parent_id = ? WHERE id = ?", [parent, s.id]);
    return s.id;
  };
  const coord = session("coord");
  const told: { root: string; message: string }[] = [], owed: string[] = [];
  const deps: QueueDeps = {
    changed: () => {}, error: (e) => { throw e; },
    failed: (r, f) => told.push({ root: r, message: f.message }), owed: (s) => owed.push(s),
    confine: (a) => a, env: () => ({ PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" }),
    mayPush: () => undefined,
  };
  const q = new LandingQueue(store, ov, deps);
  // A branch from main that changes one line of notes.md, held by `holder`.
  const branch = (name: string, line: number, to: string, holder?: string) => {
    g(repo, "checkout", "-q", "-b", name, "main");
    writeFileSync(join(repo, "notes.md"), readFileSync(join(repo, "notes.md"), "utf8").replace(`line ${line}\n`, `${to}\n`));
    g(repo, "commit", "-qam", name);
    g(repo, "checkout", "-q", "main");
    if (holder) ov.committed(repo, name, holder);
  };
  const land = async (branches: string[], by: string | null = coord) => { const r = await q.add(repo, branches, by); await q.idle(repo); return r; };
  const rows = () => store.db.query<{ branch: string; state: string; why: string | null; landed: string | null }, []>("SELECT branch, state, why, landed FROM landing_queue ORDER BY pos").all();
  return { dir, repo, store, ov, q, deps, coord, session, told, owed, branch, land, rows, main: () => g(repo, "rev-parse", "main") };
}

// A check that writes into the tree it checks would pass on files the entry does not hold.
test("a check that changes the files it checks: the entry leaves, the base stays", async () => {
  const t = setup({ checks: { fmt: "sh fmt.sh", test: "sh check.sh" }, files: { "fmt.sh": "echo FORMATTED >> notes.md\n", "check.sh": "grep -q FORMATTED notes.md\n" } });
  const base = t.main();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  await t.land(["keel/a"]);
  expect(t.main()).toBe(base);
  expect(t.rows()[0]).toMatchObject({ state: "left" });
  expect(t.rows()[0]!.why).toContain("fmt changed the files it checked (notes.md)");
});

// This repository's own land block: its setup links the owner's packages at the base, and its first check gives each
// entry the ones its own lockfile names (scripts/packages.ts). The packages are folders, so nothing is fetched.
test("a branch that adds a dependency is checked with it, the next one without it, and the owner's packages stay", async () => {
  const top = join(import.meta.dir, "../..");
  const own = JSON.parse(readFileSync(join(top, ".keel/checks.json"), "utf8"));
  expect([own.land.checks[0], own.pairs.checks[0]]).toEqual(["packages", "packages"]);
  const lock = (deps: string[]) => JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "r", dependencies: Object.fromEntries(deps.map((d) => [d, `file:./${d}`])) } }, packages: Object.fromEntries(deps.map((d) => [d, [`${d}@file:${d}`, {}]])) });
  const manifest = (deps: string[]) => JSON.stringify({ name: "r", dependencies: Object.fromEntries(deps.map((d) => [d, `file:./${d}`])) });
  const folder = (d: string) => ({ [`${d}/package.json`]: JSON.stringify({ name: d, version: "1.0.0", main: "i.js" }), [`${d}/i.js`]: "" });
  const t = setup({
    checks: { packages: own.checks.packages, test: "bun use.ts" }, land: { setup: own.land.setup },
    files: { "scripts/packages.ts": readFileSync(join(top, "scripts/packages.ts"), "utf8"), "package.json": manifest(["depa"]), "bun.lock": lock(["depa"]), ...folder("depa"), "use.ts": 'require("depa");\n', ".gitignore": "node_modules\n" },
  });
  mkdirSync(join(t.repo, "node_modules"));
  const branch = (name: string, files: Record<string, string>) => {
    g(t.repo, "checkout", "-q", "-b", name, "main");
    for (const [f, x] of Object.entries(files)) { mkdirSync(dirname(join(t.repo, f)), { recursive: true }); writeFileSync(join(t.repo, f), x); }
    g(t.repo, "add", "-A"); g(t.repo, "commit", "-qm", name); g(t.repo, "checkout", "-q", "main");
    t.ov.committed(t.repo, name, t.session(name, t.coord));
  };
  // Red for its test, with depb installed; then one that uses depb and does not name it; then one that adds it whole.
  branch("keel/red", { "package.json": manifest(["depa", "depb"]), "bun.lock": lock(["depa", "depb"]), ...folder("depb"), "use.ts": 'require("depb"); throw new Error("red");\n' });
  branch("keel/unnamed", { "use.ts": 'require("depb");\n' });
  branch("keel/adds", { "package.json": manifest(["depa", "depb"]), "bun.lock": lock(["depa", "depb"]), ...folder("depb"), "use.ts": 'require("depa"); require("depb");\n' });
  await t.land(["keel/red", "keel/unnamed", "keel/adds"]);
  expect(t.rows().map((r) => [r.branch, r.state])).toEqual([["keel/red", "left"], ["keel/unnamed", "left"], ["keel/adds", "landed"]]);
  expect(t.rows()[1]!.why).toContain("depb");
  expect(readdirSync(join(t.repo, "node_modules"))).toEqual([]);
});

test("a checkout that has the base out with work in it is not moved, and the queue says so", async () => {
  const t = setup();
  const base = t.main();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  writeFileSync(join(t.repo, "marker.txt"), "owner's uncommitted edit\n");
  writeFileSync(join(t.repo, "staged.txt"), "owner's staged file\n");
  g(t.repo, "add", "staged.txt");
  await t.land(["keel/a"]);
  expect(t.main()).toBe(base);
  expect(readFileSync(join(t.repo, "marker.txt"), "utf8")).toBe("owner's uncommitted edit\n");
  expect(g(t.repo, "diff", "--cached", "--name-only")).toBe("staged.txt");
  expect(t.rows()[0]).toMatchObject({ state: "left" });
  expect(t.rows()[0]!.why).toContain("has uncommitted changes (2 files: marker.txt, staged.txt)");
  // Told to the session above the agent whose branch it is.
  expect(t.told.map((x) => x.root)).toEqual([t.coord]);
  expect(t.told[0]!.message).toContain("main was not moved: the checkout at");
});

// A session lands its own branches and its agents'; another session's, or one nobody holds, is the owner's to land.
test("who may queue which branch", async () => {
  const t = setup();
  const other = t.session("another lane");
  const mine = t.session("my agent", t.coord);
  const deeper = t.session("its agent", mine);
  t.branch("keel/other", 1, "x", other);
  t.branch("keel/mine", 2, "y", mine);
  t.branch("keel/deeper", 3, "z", deeper);
  t.branch("keel/nobody", 4, "w");
  const r = await t.q.add(t.repo, ["keel/other", "keel/mine", "keel/deeper", "keel/nobody"], t.coord);
  expect(r.queued.map((e) => e.branch)).toEqual(["keel/mine", "keel/deeper"]);
  expect(r.refused.map((x) => x.branch)).toEqual(["keel/other", "keel/nobody"]);
  expect(r.refused[0]!.why).toContain("another session holds it");
  expect(r.refused[1]!.why).toContain("no session holds it");
  // The owner may queue any.
  const o = await t.q.add(t.repo, ["keel/other", "keel/nobody"], null);
  expect(o.queued.map((e) => e.branch)).toEqual(["keel/other", "keel/nobody"]);
  await t.q.idle(t.repo);
});

// A commit reaches main between the pass's last look and its move: nothing moves and nothing is
// pushed then; the entry is built again on the new main, lands there, and only then is pushed.
test("the base moved under the pass: nothing is pushed before the base moved here", async () => {
  const t = setup({ origin: true, land: { push: "origin" } });
  const base = t.main();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  const was = (LandingQueue.prototype as any).moveBase;
  const seen: string[] = [];
  (LandingQueue.prototype as any).moveBase = async function (...a: unknown[]) {
    if (!seen.length) {
      writeFileSync(join(t.repo, "late.txt"), "late\n");
      g(t.repo, "add", "late.txt");
      g(t.repo, "commit", "-qm", "the owner commits on main meanwhile");
    }
    const r = await was.apply(this, a);
    seen.push(g(join(t.dir, "origin.git"), "rev-parse", "main"));
    return r;
  };
  try { await t.land(["keel/a"]); } finally { (LandingQueue.prototype as any).moveBase = was; }
  // At each move, origin was where it started: the push comes after.
  expect(seen).toEqual([base, base]);
  expect(t.rows()[0]!.state).toBe("landed");
  expect(g(t.repo, "log", "--format=%s", "main").split("\n")).toEqual(["keel/a", "the owner commits on main meanwhile", "init"]);
  expect(g(join(t.dir, "origin.git"), "rev-parse", "main")).toBe(t.main());
});

test("land.push names a remote: a path is refused and nothing is pushed there", async () => {
  const t = setup({ land: { push: "elsewhere" } });
  g(t.repo, "init", "-q", "--bare", "elsewhere");
  const base = t.main();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  await t.land(["keel/a"]);
  expect(tryG(join(t.repo, "elsewhere"), "rev-parse", "main")).toBeNull();
  expect(t.main()).toBe(base);
  expect(t.rows()[0]!.why).toContain("land.push names elsewhere, which is not a remote of the repository");
});

test("the after step runs on the landed tip, not on the branch the main checkout has out", async () => {
  const t = setup({ land: { after: "cat marker.txt >> \"$KEEL_LAND_REPO/../after.log\"; git rev-parse HEAD >> \"$KEEL_LAND_REPO/../after.log\"; echo keel-land-installed: page" } });
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  g(t.repo, "checkout", "-q", "-b", "feature", "main");
  writeFileSync(join(t.repo, "marker.txt"), "the owner's feature branch\n");
  g(t.repo, "commit", "-qam", "feature marker");
  expect(t.q.afterPins.pin(t.repo, t.q.afterPins.show(t.repo).sha256!)).toBeNull();
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.state).toBe("landed");
  expect(readFileSync(join(t.dir, "after.log"), "utf8")).toBe(`main\n${t.main()}\n`);
  // The install it said it made is kept with the batch: what the work board counts as running.
  expect(t.store.db.query("SELECT after_install FROM landing_batches").all()).toEqual([{ after_install: "page" }]);
  expect(g(t.repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
  expect(g(t.repo, "worktree", "list").split("\n")).toHaveLength(1);
});

// The after step runs in the owner's checkout after the base moved: only while his pin holds its command and the
// script of .keel/ it runs, as the landed commit has them. Held, the branches still land; the outcome says why.
test("the after step runs only while the owner's pin holds it and the script it runs", async () => {
  const t = setup({ land: { after: "bash .keel/after.sh" }, files: { ".keel/after.sh": 'echo "ran $KEEL_LANDED_BASE" >> "$KEEL_LAND_REPO/../after.log"\n' } });
  const log = join(t.dir, "after.log");
  const text = () => { const o = t.q.outcomeFor(t.coord)!; o.settle(); return o.text; };
  const a = t.session("a", t.coord);
  t.branch("keel/a", 1, "line 1 ALPHA", a);
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.state).toBe("landed");
  expect(existsSync(log)).toBe(false);
  expect(text()).toContain("The after-land step did not run: the owner has not trusted the after step and .keel/after.sh yet");
  expect(t.q.afterPins.show(t.repo)).toMatchObject({ state: "new", command: "bash .keel/after.sh", covers: [".keel/after.sh"] });
  expect(t.q.afterPins.pin(t.repo, "0".repeat(64))).toContain("no longer the one that was shown");
  expect(t.q.afterPins.pin(t.repo, t.q.afterPins.show(t.repo).sha256!)).toBeNull();
  t.branch("keel/b", 2, "line 2 BETA", a);
  await t.land(["keel/b"]);
  expect(readFileSync(log, "utf8")).toBe("ran main\n");
  expect(text()).toContain("The after-land step ran once (exit 0)");
  // A branch that changes the script lands, and the changed script does not run.
  g(t.repo, "checkout", "-q", "-b", "keel/c", "main");
  writeFileSync(join(t.repo, ".keel/after.sh"), 'echo changed >> "$KEEL_LAND_REPO/../after.log"\n');
  g(t.repo, "commit", "-qam", "keel/c");
  g(t.repo, "checkout", "-q", "main");
  t.ov.committed(t.repo, "keel/c", a);
  await t.land(["keel/c"]);
  expect(t.rows()[2]!.state).toBe("landed");
  expect(readFileSync(log, "utf8")).toBe("ran main\n");
  expect(text()).toContain("changed since the owner trusted them");
  expect(t.q.afterPins.show(t.repo).state).toBe("changed");
});

test("an after step whose script sits among more files than a pin covers is refused", () => {
  const command = "sh .keel/h/1.sh";
  const t = setup({ land: { after: command } });
  mkdirSync(join(t.repo, ".keel/h"));
  for (let i = 0; i < 501; i++) writeFileSync(join(t.repo, `.keel/h/${i}.sh`), "true\n");
  const s = t.q.afterPins.show(t.repo);
  expect([s.state, s.problems.join(" ")]).toEqual(["refused", expect.stringContaining("more than 500 files")]);
  expect(t.q.afterPins.pin(t.repo, s.sha256!)).toContain("more than 500 files");
  expect(t.q.afterPins.held(t.repo, command, t.repo, "")).toContain("more than 500 files");
});

// The rest of the land block is part of what the owner trusts: a landing that sends the push elsewhere holds the step.
test("a landing that moves land.push to another remote holds the after step until it is trusted again", async () => {
  const t = setup({ origin: true, land: { push: "origin", after: "bash .keel/after.sh" }, files: { ".keel/after.sh": 'echo "to $KEEL_LANDED_PUSHED" >> "$KEEL_LAND_REPO/../after.log"\n' } });
  g(t.dir, "init", "-q", "--bare", "mirror.git");
  g(t.repo, "remote", "add", "mirror", join(t.dir, "mirror.git"));
  const log = join(t.dir, "after.log");
  const a = t.session("a", t.coord);
  expect(t.q.afterPins.pin(t.repo, t.q.afterPins.show(t.repo).sha256!)).toBeNull();
  expect(t.q.afterPins.show(t.repo).land).toEqual({ push: "origin", checks: ["test: sh check.sh"] });
  // A branch that changes where the landing pushes: it lands (under the rules the base had), and the next batch,
  // which pushes to the new remote, does not run the step.
  g(t.repo, "checkout", "-q", "-b", "keel/m", "main");
  const file = JSON.parse(readFileSync(join(t.repo, ".keel/checks.json"), "utf8"));
  writeFileSync(join(t.repo, ".keel/checks.json"), JSON.stringify({ ...file, land: { ...file.land, push: "mirror" } }));
  g(t.repo, "commit", "-qam", "keel/m");
  g(t.repo, "checkout", "-q", "main");
  t.ov.committed(t.repo, "keel/m", a);
  await t.land(["keel/m"]);
  expect(readFileSync(log, "utf8")).toBe("to origin\n");
  t.branch("keel/n", 2, "line 2 BETA", a);
  await t.land(["keel/n"]);
  expect(t.rows().map((r) => r.state)).toEqual(["landed", "landed"]);
  expect(readFileSync(log, "utf8")).toBe("to origin\n");
  expect(t.q.afterPins.show(t.repo)).toMatchObject({ state: "changed", land: { push: "mirror" } });
});

// With no land.checks a landing runs every named check of the work tree: those are what the owner trusts then.
test("a landing that changes a check's command holds the after step where land.checks names none", async () => {
  const t = setup({ checks: { test: "sh check.sh" }, land: { checks: undefined, after: 'echo ran >> "$KEEL_LAND_REPO/../after.log"' } });
  const a = t.session("a", t.coord);
  expect(t.q.afterPins.show(t.repo).land).toEqual({ checks: ["test: sh check.sh"] });
  expect(t.q.afterPins.pin(t.repo, t.q.afterPins.show(t.repo).sha256!)).toBeNull();
  g(t.repo, "checkout", "-q", "-b", "keel/m", "main");
  const file = JSON.parse(readFileSync(join(t.repo, ".keel/checks.json"), "utf8"));
  writeFileSync(join(t.repo, ".keel/checks.json"), JSON.stringify({ ...file, checks: { test: "true" } }));
  g(t.repo, "commit", "-qam", "keel/m");
  g(t.repo, "checkout", "-q", "main");
  t.ov.committed(t.repo, "keel/m", a);
  await t.land(["keel/m"]);
  t.branch("keel/n", 2, "line 2 BETA", a);
  await t.land(["keel/n"]);
  expect(t.rows().map((r) => r.state)).toEqual(["landed", "landed"]);
  expect(readFileSync(join(t.dir, "after.log"), "utf8")).toBe("ran\n");
  expect(t.q.afterPins.show(t.repo)).toMatchObject({ state: "changed", land: { checks: ["test: true"] } });
});

// The queue's push goes to a public place under the owner's name: read as his own `git push` is, before the base
// moves, so an entry whose commits hold private words leaves with them (its agent amends it) and blocks nothing after it.
test("an entry whose push the private-words reading holds leaves with the words, and the rest land and push", async () => {
  const t = setup({ origin: true, land: { push: "origin", after: "bash .keel/after.sh" }, files: { ".keel/after.sh": 'echo "pushed=[$KEEL_LANDED_PUSHED]" >> "$KEEL_LAND_REPO/../after.log"\n' } });
  const log = join(t.dir, "after.log");
  const origin = () => g(t.repo, "ls-remote", "origin", "refs/heads/main").split("\t")[0]!;
  const asked: string[] = [];
  let broken = false;
  // A stand-in reader: words when what origin does not hold yet up to the pushed commit says SECRETNAME.
  t.deps.publicSend = async (repo, command, who) => {
    asked.push(`${repo === t.repo} ${command.replace(/[0-9a-f]{40}/, "TIP")} ${who === t.coord}`);
    if (broken) throw new Error("no answer");
    const tip = command.match(/[0-9a-f]{40}/)![0];
    return g(t.repo, "log", "-p", `${origin()}..${tip}`).includes("SECRETNAME") ? "This goes to a public place under your name and holds private words:\n- notes.md: SECRETNAME" : undefined;
  };
  expect(t.q.afterPins.pin(t.repo, t.q.afterPins.show(t.repo).sha256!)).toBeNull();
  const a = t.session("a", t.coord);
  t.branch("keel/a", 1, "line 1 SECRETNAME", a);
  t.branch("keel/b", 2, "line 2 BETA", a);
  await t.land(["keel/a", "keel/b"]);
  expect(asked[0]).toBe("true git push --porcelain origin TIP:refs/heads/main true");
  const rows = t.rows();
  expect(rows.find((r) => r.branch === "keel/a")).toMatchObject({ state: "left" });
  expect(rows.find((r) => r.branch === "keel/a")!.why).toContain("holds private words:\n- notes.md: SECRETNAME");
  expect(rows.find((r) => r.branch === "keel/b")!.state).toBe("landed");
  expect(g(t.repo, "log", "-p", "main")).not.toContain("SECRETNAME");
  expect(origin()).toBe(t.main());
  expect(readFileSync(log, "utf8")).toBe("pushed=[origin]\n");
  // A reading that fails on the base too: nothing an entry did is to blame; it lands, the push is not made, the step sees none.
  broken = true;
  const before = origin();
  t.branch("keel/c", 3, "line 3 GAMMA", a);
  await t.land(["keel/c"]);
  expect(t.rows().find((r) => r.branch === "keel/c")!.state).toBe("landed");
  expect(origin()).toBe(before);
  expect(t.main()).not.toBe(before);
  const o = t.q.outcomeFor(t.coord)!; o.settle();
  expect(o.text).toContain("It was not pushed to origin: the push could not be read for private words (no answer)");
  expect(readFileSync(log, "utf8")).toBe("pushed=[origin]\npushed=[]\n");
});

// A restart while the after step ran: the batch's entries are landed, the step never ended; the outcome says so.
test("a restart that cut a running after step is told", async () => {
  const t = setup({ land: { after: "true" } });
  expect(t.q.afterPins.pin(t.repo, t.q.afterPins.show(t.repo).sha256!)).toBeNull();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.state).toBe("landed");
  // As the store is when the daemon stopped while the step ran.
  t.store.db.query("UPDATE landing_batches SET after_exit = NULL, after_log = NULL").run();
  t.store.db.query("UPDATE landing_queue SET owed = 1").run();
  t.owed.length = 0;
  const q2 = new LandingQueue(t.store, t.ov, t.deps);
  await q2.recover();
  await q2.idle(t.repo);
  expect(t.owed).toContain(t.coord);
  expect(q2.outcomeFor(t.coord)?.text).toContain("The after-land step did not finish: the daemon stopped after the move");
});

test("a check past its time is stopped with every process it started", async () => {
  const flag = join(root, `orphan-${n + 1}`);
  const t = setup({ land: { timeout_minutes: 0.02 }, files: { "check.sh": `sh -c 'sleep 3; touch ${flag}' & sleep 30\n` } });
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.why).toContain("stopped after 2 s");
  await Bun.sleep(3500);
  expect(existsSync(flag)).toBe(false);
});

// A stop between the base's move and the rows' write: the next start reads the base, not the rows.
test("after a restart in the middle, an entry the base holds is landed and told", async () => {
  const t = setup();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.state).toBe("landed");
  t.store.db.query("UPDATE landing_queue SET state = 'checking', landed = NULL, owed = 0").run();
  t.owed.length = 0;
  const q2 = new LandingQueue(t.store, t.ov, t.deps);
  await q2.recover();
  await q2.idle(t.repo);
  expect(t.rows()[0]).toMatchObject({ state: "landed" });
  expect(t.owed).toContain(t.coord);
  expect(q2.outcomeFor(t.coord)?.text).toContain("Landed on main: keel/a");
  expect(g(t.repo, "log", "--format=%s", "main").split("\n")).toEqual(["keel/a", "init"]);
});

test("a commit made on a branch while it was checked did not land, and the outcome says so, also after a restart", async () => {
  // The check commits to the branch it checks, as its agent would meanwhile (only once: main moves no more).
  const t = setup({ files: { "check.sh": "cd \"$KEEL_LAND_REPO\" && git update-ref refs/heads/keel/a $(git commit-tree -p keel/a -m late 'keel/a^{tree}')\n" } });
  t.branch("keel/a", 1, "line 1 ALPHA", t.coord);
  t.branch("keel/b", 12, "line 12 BETA", t.coord);
  await t.land(["keel/a", "keel/b"]);
  expect(t.rows().map((r) => r.state)).toEqual(["landed", "landed"]);
  expect(g(t.repo, "log", "--format=%s", "main").split("\n")).not.toContain("late");
  const says = "- keel/a moved while it was checked: what came after the checked tip is not landed; queue it again.";
  expect(t.q.outcomeFor(t.coord)!.text).toContain(says);
  t.store.db.query("UPDATE landing_queue SET state = 'checking', landed = NULL, moved = 0, owed = 0").run();
  const q2 = new LandingQueue(t.store, t.ov, t.deps);
  await q2.recover();
  await q2.idle(t.repo);
  expect(q2.outcomeFor(t.coord)!.text).toContain(says);
});

test("a base that keeps moving while an entry is checked: it leaves after a few tries", async () => {
  // Each run of the check moves main.
  const t = setup({ files: { "check.sh": "cd \"$KEEL_LAND_REPO\" && date +%s%N >> moved.txt && git add moved.txt && git commit -qm moved\n" } });
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.state).toBe("left");
  expect(t.rows()[0]!.why).toContain("main moved while it was checked, 3 times");
});

test("a session whose commands have no network: the base moves here and is not pushed, and the outcome says so", async () => {
  const t = setup({ origin: true, land: { push: "origin" } });
  const base = t.main();
  t.deps.mayPush = () => "the session that queued it has no network in its sandbox";
  t.branch("keel/a", 1, "line 1 ALPHA", t.coord);
  await t.land(["keel/a"]);
  expect(t.rows()[0]!.state).toBe("landed");
  expect(g(join(t.dir, "origin.git"), "rev-parse", "main")).toBe(base);
  expect(t.q.outcomeFor(t.coord)?.text).toContain("It was not pushed to origin: the session that queued it has no network in its sandbox.");
});

// A branch that conflicts with the base goes to its own agent (src/landing/resolve.ts): a stand-in
// agent here, which rebases in its worktree or does not, and reports.
function withAgents(t: ReturnType<typeof setup>) {
  const sent: { to: string; text: string }[] = [];
  const agents = new Map<string, { ended: boolean; status: string; tasks: number; report: string }>();
  t.deps.agents = {
    who: (e) => (e.holder && t.store.session(e.holder)?.parent_id ? { agent: `ag-${e.holder}` } : undefined),
    send: async (e, to, text) => {
      const id = "agent" in to ? to.agent : "fresh";
      sent.push({ to: id, text });
      const a = agents.get(id) ?? { ended: true, status: "completed", tasks: 0, report: "" };
      agents.set(id, { ...a, ended: false, status: "running", tasks: a.tasks + 1 });
      return { agent: id, session: e.holder!, task: a.tasks + 1 };
    },
    state: (id) => agents.get(id),
  };
  const wts = new Worktrees(t.store, join(t.dir, "wt"));
  // The agent's worktree, with its branch out.
  const worktree = async (session: string, branch: string) => { const w = await wts.attach(session, t.repo, branch); wts.adopt(session, w.wt); return w.wt.path; };
  // Its turn ends with this report.
  const end = async (session: string, report = "Done.") => {
    const id = `ag-${session}`;
    agents.set(id, { ...agents.get(id)!, ended: true, status: "completed", report });
    await t.q.agentEnded(id);
    await t.q.idle(t.repo);
  };
  return { sent, worktree, end };
}

test("a conflict with the base: its agent gets a rebase task naming files and lines, and the rebased branch lands", async () => {
  const t = setup();
  const a = withAgents(t);
  const agent = t.session("delta", t.coord);
  t.branch("keel/d", 5, "line 5 DELTA", agent);
  const wt = await a.worktree(agent, "keel/d");
  writeFileSync(join(t.repo, "notes.md"), readFileSync(join(t.repo, "notes.md"), "utf8").replace("line 5\n", "line 5 MAIN\n"));
  g(t.repo, "commit", "-qam", "main changes line 5");
  const base = t.main();
  await t.land(["keel/d"]);
  // It did not leave: its agent has the task, and nobody was told of a failure.
  expect(t.rows()[0]).toMatchObject({ state: "resolving" });
  expect(t.told).toEqual([]);
  expect(a.sent).toHaveLength(1);
  const task = a.sent[0]!.text;
  expect(task).toContain(`your branch keel/d conflicts with main`);
  expect(task).toContain(`main is now at ${base.slice(0, 9)} (main changes line 5)`);
  expect(task).toContain(`stops at ${g(t.repo, "rev-parse", "keel/d").slice(0, 9)} (keel/d)`);
  expect(task).toContain("notes.md: main's lines 5");
  expect(task).toContain("1. git rebase main");
  // The queue's own rebase was given up in its own worktree: nothing of the agent's changed.
  expect(existsSync(join(wt, ".git"))).toBe(true);
  expect(g(wt, "status", "--porcelain")).toBe("");
  // The agent rebases, keeping both sides, and reports.
  expect(tryG(wt, "rebase", "main")).toBeNull();
  writeFileSync(join(wt, "notes.md"), readFileSync(join(wt, "notes.md"), "utf8").replace(/<<<<<<< [^\n]*\n[\s\S]*?>>>>>>> [^\n]*\n/, "line 5 MAIN DELTA\n"));
  g(wt, "add", "notes.md");
  execFileSync("git", ["rebase", "--continue"], { cwd: wt, env: { ...process.env, GIT_EDITOR: "true" } });
  await a.end(agent, "Rebased onto main, kept both.");
  expect(t.rows()[0]).toMatchObject({ state: "landed" });
  expect(g(t.repo, "log", "--format=%s", "main").split("\n")).toEqual(["keel/d", "main changes line 5", "init"]);
  expect(readFileSync(join(t.repo, "notes.md"), "utf8")).toContain("line 5 MAIN DELTA\n");
  expect(t.told).toEqual([]);
});

test("two failed tries go to the session that started the agent; a rebase in progress in its worktree is left as it is", async () => {
  const t = setup();
  const a = withAgents(t);
  const agent = t.session("delta", t.coord);
  t.branch("keel/d", 5, "line 5 DELTA", agent);
  const wt = await a.worktree(agent, "keel/d");
  writeFileSync(join(t.repo, "notes.md"), readFileSync(join(t.repo, "notes.md"), "utf8").replace("line 5\n", "line 5 MAIN\n"));
  g(t.repo, "commit", "-qam", "main changes line 5");
  await t.land(["keel/d"]);
  expect(a.sent).toHaveLength(1);
  // The agent starts the rebase and ends its turn in the middle of it.
  expect(tryG(wt, "rebase", "main")).toBeNull();
  const rebasing = join(t.repo, ".git/worktrees", g(wt, "rev-parse", "--git-dir").split("/").at(-1)!, "rebase-merge");
  expect(existsSync(rebasing)).toBe(true);
  await a.end(agent);
  // Another try: the task says the rebase in progress is left as it is, and the queue did not end it.
  expect(a.sent).toHaveLength(2);
  expect(a.sent[1]!.text).toContain("try 2 of 2");
  expect(a.sent[1]!.text).toContain("already in progress in your worktree, and Keel did not start it: it is left as it is");
  expect(existsSync(rebasing)).toBe(true);
  expect(t.rows()[0]).toMatchObject({ state: "resolving" });
  await a.end(agent);
  expect(existsSync(rebasing)).toBe(true);
  expect(t.rows()[0]).toMatchObject({ state: "left" });
  expect(t.rows()[0]!.why).toContain("its agent left a rebase or merge in progress, after 2 tries");
  expect(t.told.map((x) => x.root)).toEqual([t.coord]);
  expect(t.told[0]!.message).toContain("keel/d left the landing queue of main: it conflicts with main");
});

test("a conflict its agent calls substantive goes to the session that started it at once", async () => {
  const t = setup();
  const a = withAgents(t);
  const agent = t.session("delta", t.coord);
  t.branch("keel/d", 5, "line 5 DELTA", agent);
  writeFileSync(join(t.repo, "notes.md"), readFileSync(join(t.repo, "notes.md"), "utf8").replace("line 5\n", "line 5 MAIN\n"));
  g(t.repo, "commit", "-qam", "main changes line 5");
  await t.land(["keel/d"]);
  await a.end(agent, "Both sides set line 5.\nConflict: substantive: keep MAIN or DELTA on line 5?");
  expect(a.sent).toHaveLength(1);
  expect(t.rows()[0]).toMatchObject({ state: "left" });
  expect(t.told[0]!.message).toContain("its agent found the conflict substantive: keep MAIN or DELTA on line 5?");
});

// Two sessions queue in one step; one of them runs its commands in a sandbox with no network.
test("entries of sessions under different sandbox or network rules never share a pass", async () => {
  const t = setup({ origin: true, land: { push: "origin" } });
  const free = t.session("free"), boxed = t.session("boxed");
  const ran: string[] = [];
  t.deps.bounds = (id) => (id === boxed ? "boxed" : "");
  t.deps.mayPush = (id) => (id === boxed ? "no network" : undefined);
  t.deps.confine = (argv, id, folder) => { ran.push(`${g(folder, "log", "-1", "--format=%s")} ${id === boxed ? "boxed" : "free"}`); return argv; };
  t.branch("keel/a", 1, "line 1 ALPHA", free);
  t.branch("keel/b", 6, "line 6 BETA", boxed);
  t.branch("keel/c", 11, "line 11 GAMMA", free);
  await t.q.add(t.repo, ["keel/a"], free);
  await t.q.add(t.repo, ["keel/b"], boxed);
  await t.q.add(t.repo, ["keel/c"], free);
  await t.q.idle(t.repo);
  expect(ran).toEqual(["keel/a free", "keel/c free", "keel/b boxed"]);
  expect(t.rows().map((r) => r.state)).toEqual(["landed", "landed", "landed"]);
  // Pushed: what the free session's pass landed. The boxed one's commit is on the base here only.
  expect(g(t.repo, "log", "--format=%s", "-2", "main")).toBe("keel/b\nkeel/c");
  expect(g(join(t.dir, "origin.git"), "log", "--format=%s", "-2", "main")).toBe("keel/c\nkeel/a");
});

test("a pass writes no branch where the owner's git moves stacked branches with a rebase", async () => {
  const conf = join(root, "gitconfig"), was = readFileSync(conf, "utf8");
  writeFileSync(conf, `${was}[rebase]\n\tupdateRefs = true\n`);
  try {
    const t = setup({ files: { "check.sh": "exit 1\n" } });
    const a = t.session("a", t.coord);
    t.branch("keel/low", 1, "line 1 LOW", a);
    g(t.repo, "checkout", "-q", "-b", "keel/top", "keel/low");
    writeFileSync(join(t.repo, "top.txt"), "top\n");
    g(t.repo, "add", "top.txt");
    g(t.repo, "commit", "-qm", "top");
    g(t.repo, "checkout", "-q", "main");
    writeFileSync(join(t.repo, "marker.txt"), "moved on\n");
    g(t.repo, "commit", "-qam", "main moves");
    t.ov.committed(t.repo, "keel/top", a);
    const refs = () => g(t.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
    const before = refs();
    await t.land(["keel/top"]);
    expect(t.rows()[0]).toMatchObject({ state: "left" });
    expect(t.rows()[0]!.why).toContain("test");
    expect(refs()).toBe(before);
  } finally { writeFileSync(conf, was); }
});

// A branch queued in the first seconds after a start: its pass waits until what the earlier daemon left was read, so
// the recovery never takes it for a cut one.
test("a branch queued before the start's recovery ran is built once, after it, and lands", async () => {
  const t = setup({ files: { "check.sh": "echo run >> \"$KEEL_LAND_REPO/../runs.log\"; sleep 0.5\n" } });
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  const q = new LandingQueue(t.store, t.ov, t.deps);
  let recovered = false;
  const was = q.recover.bind(q);
  q.recover = async () => { expect(existsSync(join(t.dir, "runs.log"))).toBe(false); await was(); recovered = true; };
  q.recoverIn(400);
  await q.add(t.repo, ["keel/a"], t.coord);
  await q.idle(t.repo);
  expect(recovered).toBe(true);
  expect(t.rows()[0]).toMatchObject({ state: "landed" });
  expect(t.told).toEqual([]);
  expect(readFileSync(join(t.dir, "runs.log"), "utf8")).toBe("run\n");
});

// Removing is answered from the entry's state: while the pass still reads the base and its rules, it is queued.
test("an entry taken out as its pass begins stays out: nothing is built, landed or told", async () => {
  const t = setup();
  const base = t.main();
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  t.branch("keel/b", 6, "line 6 BETA", t.session("b", t.coord));
  const { queued } = await t.q.add(t.repo, ["keel/a", "keel/b"], t.coord);
  const was = (t.q as any).rulesOf.bind(t.q);
  let out: unknown;
  (t.q as any).rulesOf = async (...a: unknown[]) => { const r = await was(...a); out ??= t.q.remove(queued[0]!.id, t.coord); return r; };
  await t.q.idle(t.repo);
  expect(out).toMatchObject({ state: "removed" });
  expect(t.rows().map((r) => r.state)).toEqual(["removed", "landed"]);
  expect(g(t.repo, "log", "--format=%s", `${base}..main`)).toBe("keel/b");
  // Nor does a rule problem found meanwhile tell of it.
  t.branch("keel/c", 9, "line 9 GAMMA", t.coord);
  const c = (await t.q.add(t.repo, ["keel/c"], t.coord)).queued[0]!;
  (t.q as any).rulesOf = async () => { t.q.remove(c.id, t.coord); return undefined; };
  await t.q.idle(t.repo);
  expect(t.rows()[2]!.state).toBe("removed");
  expect(t.told).toEqual([]);
});

test("an entry taken out while its conflict is read again gets no rebase task", async () => {
  const t = setup();
  const a = withAgents(t);
  const agent = t.session("delta", t.coord);
  t.branch("keel/d", 5, "line 5 DELTA", agent);
  writeFileSync(join(t.repo, "notes.md"), readFileSync(join(t.repo, "notes.md"), "utf8").replace("line 5\n", "line 5 MAIN\n"));
  g(t.repo, "commit", "-qam", "main changes line 5");
  await t.land(["keel/d"]);
  expect(a.sent).toHaveLength(1);
  const was = (t.q as any).probe.bind(t.q);
  (t.q as any).probe = async (...x: unknown[]) => { const r = await was(...x); t.q.remove((t.q as any).store.db.query("SELECT id FROM landing_queue").get().id, t.coord); return r; };
  await a.end(agent);
  expect(a.sent).toHaveLength(1);
  expect(t.rows()[0]!.state).toBe("removed");
});

// The after step may stop the daemon that runs it: how the push went is told by the next one, also when it never ended.
test("how the push went is told after a stop during the after step, and a push a stop cut is told as not known", async () => {
  const t = setup({ origin: true, land: { push: "origin", after: "true" } });
  t.deps.mayPush = () => "no network";
  t.branch("keel/a", 1, "line 1 ALPHA", t.coord);
  // The store as the stop leaves it: taken while the step runs, laid back after the pass.
  let cut: { push: string } | undefined;
  (t.q as any).after = async () => { cut = t.store.db.query<{ push: string }, []>("SELECT push FROM landing_batches").get()!; return { exit: 0, log: "/l" }; };
  await t.land(["keel/a"]);
  const restart = async (push: string) => {
    t.store.db.query("UPDATE landing_batches SET push = ?, after_exit = NULL").run(push);
    const q = new LandingQueue(t.store, t.ov, t.deps);
    await q.recover();
    await q.idle(t.repo);
    return q.outcomeFor(t.coord)!.text;
  };
  const told = await restart(cut!.push);
  expect(told).toContain("It was not pushed to origin: no network.");
  expect(told).toContain("The after-land step did not finish");
  expect(await restart("origin")).toContain("Whether it was pushed to origin is not known: the daemon stopped after the move");
});

test("a branch that waits for the one ahead waits again when the base moved under that one, then gets its rebase task", async () => {
  // The first run of the check moves main.
  const t = setup({ files: { "check.sh": "[ -e \"$KEEL_LAND_REPO/../moved\" ] && exit 0; touch \"$KEEL_LAND_REPO/../moved\"; cd \"$KEEL_LAND_REPO\" && echo x > moved.txt && git add moved.txt && git commit -qm moved\n" } });
  const a = withAgents(t);
  t.branch("keel/a", 5, "line 5 ALPHA", t.session("a", t.coord));
  t.branch("keel/b", 5, "line 5 BETA", t.session("b", t.coord));
  await t.land(["keel/a", "keel/b"]);
  expect(t.rows().map((r) => [r.branch, r.state])).toEqual([["keel/a", "landed"], ["keel/b", "resolving"]]);
  expect(a.sent).toHaveLength(1);
  expect(a.sent[0]!.text).toContain("your branch keel/b conflicts with main");
  expect(t.told).toEqual([]);
});

test("a branch git refuses without a conflict leaves with git's words, and the rest land", async () => {
  const t = setup({ land: { method: "merge" } });
  t.branch("keel/a", 1, "line 1 ALPHA", t.session("a", t.coord));
  const o = t.session("o", t.coord);
  g(t.repo, "checkout", "-q", "--orphan", "keel/o");
  writeFileSync(join(t.repo, "marker.txt"), "another history\n");
  g(t.repo, "commit", "-qam", "keel/o");
  g(t.repo, "checkout", "-q", "main");
  t.ov.committed(t.repo, "keel/o", o);
  t.branch("keel/c", 6, "line 6 GAMMA", t.session("c", t.coord));
  await t.land(["keel/a", "keel/o", "keel/c"]);
  expect(t.rows().map((r) => r.state)).toEqual(["landed", "left", "landed"]);
  expect(t.rows()[1]!.why).toContain("git could not merge it onto main with keel/a ahead of it (fatal: refusing to merge unrelated histories)");
  expect(t.told).toHaveLength(1);
  expect(t.told[0]!.message).toContain("keel/o left the landing queue of main");
});

test("a conflict whose rebase git refuses leaves as a conflict, and the rest land", async () => {
  const t = setup({ land: { method: "merge" } });
  withAgents(t);
  t.branch("keel/d", 5, "line 5 DELTA", t.session("d", t.coord));
  writeFileSync(join(t.repo, "notes.md"), readFileSync(join(t.repo, "notes.md"), "utf8").replace("line 5\n", "line 5 MAIN\n"));
  g(t.repo, "commit", "-qam", "main changes line 5");
  t.branch("keel/e", 11, "line 11 EPSILON", t.session("e", t.coord));
  // (The forecast tries the rebase too when the branch is queued: that failure is only recorded, and the branch waits for a pass.)
  t.deps.error = () => {};
  (t.q as any).stopOf = async () => { throw new Error("git rebase: refused"); };
  await t.land(["keel/d", "keel/e"]);
  expect(t.rows().map((r) => r.state)).toEqual(["left", "landed"]);
  expect(t.rows()[0]!.why).toContain("it conflicts with main");
});
