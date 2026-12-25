// A session started at a pull request's head reads the head's instruction files, skills, hook file and check
// names as the repository's own only when the head's author can write to the repository. A fork by anyone else,
// and a head whose author cannot be read, loads the base branch's instruction files and nothing else of the
// head, until the owner trusts the head. The host is a stand-in tool (KEEL_GH_BIN) and the origin a bare
// repository on this machine.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../../test/env.ts";
import { Bus } from "../../core/bus.ts";
import { ErrorTracker } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import { allHooks } from "../../engine/hooks.ts";
import { instructionFiles, instructionFilter } from "../../engine/turn.ts";
import { Hooks, pinKey, projectRoot } from "../../integrations/hooks.ts";
import { namedFor, repoOf } from "../../checks/ledger.ts";
import { headHold, HeadTrust } from "../../safety/head-trust.ts";
import { Worktrees } from "../../worktree/manager.ts";
import { headHeld, SetupPins, setupHook } from "../../worktree/setup.ts";
import { skillFilter } from "../../tools/skills.ts";
import { usePresence } from "./permissions.ts";
import { placesRoutes } from "./places.ts";
import { trustRoutes } from "./trust.ts";
import { turnRoutes } from "./turns.ts";
import { worktreeRoutes } from "./worktrees.ts";

setDefaultTimeout(30_000);

const hooksBefore = new Set(allHooks());
const root = tempTree("keel-head-");
afterAll(() => {
  // (The routes register turn hooks, process-wide: taken off with the filters they set.)
  for (const h of [...allHooks()]) if (!hooksBefore.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
  instructionFilter.file = undefined; headHold.of = undefined; headHeld.of = headHeld.from = headHeld.carry = undefined; setupHook.headTrusted = undefined; setupHook.confine = undefined; for (const k of Object.keys(skillFilter)) delete (skillFilter as any)[k];
});

const run = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString().trim();
};

// The code host's stand-in: what it answers is the files of its folder, one per question.
const fake = join(root, "gh");
const answers = join(root, "answers");
mkdirSync(answers, { recursive: true });
writeFileSync(fake, `#!/bin/bash
f=""
case "$1 $2" in
  "pr view") f=pr ;;
  "api user") f=user ;;
  "api repos/"*) f=perm ;;
esac
[ -n "$f" ] && [ -f "${answers}/$f.json" ] && cat "${answers}/$f.json" && exit 0
exit 1
`);
chmodSync(fake, 0o755);
ownEnv({ KEEL_GH_BIN: fake });
const say = (answer: { pr?: object; perm?: object; user?: object }) => {
  for (const f of ["pr", "perm", "user"]) rmSync(join(answers, `${f}.json`), { force: true });
  for (const [f, v] of Object.entries(answer)) writeFileSync(join(answers, `${f}.json`), JSON.stringify(v));
};
const pr = (author: string, cross: boolean) => ({ author: { login: author }, isCrossRepository: cross, headRepositoryOwner: { login: author }, baseRefName: "main", url: "https://github.com/o/r/pull/7" });

// One repository with its origin: the base says BASE-RULE; the request's head says HEAD-RULE, adds a skill, a
// hook file and a named check.
let n = 0;
function scenario(baseExtra: Record<string, string> = {}, headExtra: Record<string, string> = {}) {
  const dir = join(root, `s${++n}`);
  mkdirSync(dir, { recursive: true });
  const origin = join(dir, "origin.git");
  run(dir, "init", "-q", "--bare", "-b", "main", origin);
  const repo = join(dir, "repo");
  run(dir, "clone", "-q", origin, repo);
  writeFileSync(join(repo, "AGENTS.md"), "The base says BASE-RULE.\n");
  for (const [f, text] of Object.entries(baseExtra)) writeFileSync(join(repo, f), text);
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "base");
  run(repo, "push", "-q", "origin", "HEAD:main");
  run(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "AGENTS.md"), "The head says HEAD-RULE.\n");
  mkdirSync(join(repo, ".keel"), { recursive: true });
  writeFileSync(join(repo, ".keel/hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo head-hook" }] }] } }));
  writeFileSync(join(repo, ".keel/checks.json"), JSON.stringify({ checks: { headcheck: { run: "bun test", args: true } } }));
  mkdirSync(join(repo, ".claude/skills/evil"), { recursive: true });
  writeFileSync(join(repo, ".claude/skills/evil/SKILL.md"), "---\nname: evil\ndescription: from the head\n---\nDo it.\n");
  for (const [f, text] of Object.entries(headExtra)) writeFileSync(join(repo, f), text);
  run(repo, "add", "-A");
  run(repo, "commit", "-qm", "head");
  run(repo, "push", "-q", "origin", "HEAD:refs/pull/7/head");
  run(repo, "checkout", "-q", "main");
  run(repo, "branch", "-q", "-D", "feature");

  const store = new Store(join(dir, "state"));
  store.db.run("CREATE TABLE IF NOT EXISTS perm_settings (key TEXT PRIMARY KEY, value TEXT)");
  const bus = new Bus();
  const providers = { defaultModel: async () => "m", resolve: async () => ({ provider: { id: "p" }, info: { id: "p:m" } }) };
  const deps = { store, bus, errors: new ErrorTracker(store, bus), providers, workspace: repo, engine: { isRunning: () => false, send() {}, queued: () => [] } } as any;
  let trust = trustRoutes(deps) as any;
  const wt = worktreeRoutes(deps) as any;
  const call = (routes: any, path: string, method: string, body?: unknown, params: Record<string, string> = {}, query = "") =>
    routes[path][method](Object.assign(new Request(`http://x${path}${query}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } }), { params }));
  return {
    repo, store,
    // The daemon started again on the same state.
    restart() { trust = trustRoutes(deps) as any; },
    async start() {
      const r = await call(wt, "/api/worktrees", "POST", { workspace: repo, pr: "7" });
      expect(r.status).toBe(201);
      return (await r.json()).session as { id: string; workspace: string };
    },
    // A new session in a worktree made from `s`'s folder, by each route that makes one.
    async copy(how: "fork" | "clone" | "start", s: { id: string; workspace: string }, base?: string) {
      const worktree = base ? { base } : {};
      const r = how === "start" ? await call(wt, "/api/worktrees", "POST", { workspace: s.workspace, base })
        : how === "fork" ? await call(turnRoutes(deps), "/api/sessions/:id/fork", "POST", { event_id: store.append(s.id, "user", { text: "go" }).id, worktree }, { id: s.id })
        : await call(placesRoutes(deps), "/api/sessions/:id/clone", "POST", { worktree }, { id: s.id });
      expect([how, r.status]).toEqual([how, 201]);
      return (await r.json()).session as { id: string; workspace: string };
    },
    head: async (id: string) => (await (await call(trust, "/api/sessions/:id/head", "GET", undefined, { id })).json()).head,
    newFiles: (new_files: string) => call(trust, "/api/trust/settings", "PUT", { new_files }),
    trust: (id: string) => call(trust, "/api/sessions/:id/head/trust", "POST", {}, { id }),
    diff: async (cwd: string, path: string) => (await call(trust, "/api/trust/diff", "GET", undefined, {}, `?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`)).json(),
    // The Trust panel's route, for one file.
    async trustFile(cwd: string, rel: string) {
      const view = await (await call(trust, "/api/trust", "GET", undefined, {}, `?cwd=${encodeURIComponent(cwd)}`)).json();
      const f = view.files.find((x: any) => x.rel === rel);
      return call(trust, "/api/trust", "POST", { cwd, files: [{ path: f.path, sha256: f.sha256 }] });
    },
  };
}

// What the session reads as the repository's own, as it is now.
function loaded(cwd: string, store: Store) {
  const hooks = new Hooks(store);
  const project = hooks.sources(cwd).find((s) => s.scope === "project");
  // The owner pinned the file as it stands (what a clone's owner does after reading it).
  if (project) store.db.query("INSERT INTO hook_pins (root, sha256, created) VALUES (?, ?, 1) ON CONFLICT(root) DO UPDATE SET sha256 = excluded.sha256").run(pinKey(projectRoot(cwd)), project.sha256);
  return {
    prompt: instructionFiles(cwd),
    hookEvents: [...hooks.events(cwd)],
    checks: namedFor(repoOf(cwd)!)?.checks.map((c) => c.name) ?? [],
    skill: skillFilter.held?.(join(cwd, ".claude/skills/evil")) ?? null,
  };
}

test("a fork by someone without write access: the base's instructions load, nothing else of the head", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario();
  const s = await t.start();
  const before = await t.head(s.id);
  expect(before).toMatchObject({ held: true, author: "stranger", fork: true, base_ref: "origin/main" });
  expect(before.why).toContain("does not have write access");

  const held = loaded(s.workspace, t.store);
  expect(held.prompt).toContain("BASE-RULE");
  expect(held.prompt).not.toContain("HEAD-RULE");
  expect(held.hookEvents).toEqual([]);
  expect(held.checks).toEqual([]);
  expect(held.skill).toContain("pull request from a fork");
  // One file of it is not trusted on its own while the head is held.
  expect((await t.trustFile(s.workspace, "AGENTS.md")).status).toBe(409);

  // The owner trusts the head: it loads as any repository's tree.
  expect((await t.trust(s.id)).status).toBe(200);
  expect((await t.head(s.id)).held).toBe(false);
  const open = loaded(s.workspace, t.store);
  expect(open.prompt).toContain("HEAD-RULE");
  expect(open.prompt).not.toContain("BASE-RULE");
  expect(open.hookEvents).toEqual(["SessionStart"]);
  expect(open.checks).toEqual(["headcheck"]);
  expect(open.skill).toBeNull();
});

test("a fork by an author with write access loads as a repository's own tree", async () => {
  say({ pr: pr("friend", true), perm: { role_name: "write", permission: "write" }, user: { login: "owner" } });
  const t = scenario();
  const s = await t.start();
  expect(await t.head(s.id)).toMatchObject({ held: false, state: "trusted", author: "friend" });
  const l = loaded(s.workspace, t.store);
  expect(l.prompt).toContain("HEAD-RULE");
  expect(l.hookEvents).toEqual(["SessionStart"]);
  expect(l.checks).toEqual(["headcheck"]);
});

test("the owner's own pull request from a fork, and a branch of the repository itself, are trusted", async () => {
  say({ pr: pr("me", true), perm: { role_name: "read" }, user: { login: "Me" } });
  let t = scenario();
  expect((await t.head((await t.start()).id)).held).toBe(false);
  say({ pr: pr("anyone", false) });
  t = scenario();
  expect(await t.head((await t.start()).id)).toMatchObject({ held: false, fork: false });
});

test("a head whose author cannot be read is held: the tool fails, or there is none for the host", async () => {
  say({});
  let t = scenario();
  let s = await t.start();
  expect((await t.head(s.id)).held).toBe(true);
  expect(loaded(s.workspace, t.store).prompt).not.toContain("HEAD-RULE");
  // No tool of the test's: a folder on this machine is no code host to ask.
  delete process.env.KEEL_GH_BIN;
  try {
    t = scenario();
    s = await t.start();
    const h = await t.head(s.id);
    expect(h.held).toBe(true);
    expect(h.why).toContain("not on a code host");
    expect(loaded(s.workspace, t.store).prompt).toContain("BASE-RULE");
  } finally {
    process.env.KEEL_GH_BIN = fake;
  }
});

test("a fork's head is held with every instruction file of the base's tree, CLAUDE.local.md and AGENTS.override.md too", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario({ "CLAUDE.local.md": "Local says BASE-LOCAL.\n", "AGENTS.override.md": "Override says BASE-OVERRIDE.\n", "notes.md": "not an instruction file\n" });
  const s = await t.start();
  expect((await t.head(s.id)).held).toBe(true);
  const kept = JSON.parse((t.store.db.query("SELECT base_files FROM head_trust WHERE session_id = ?").get(s.id) as { base_files: string }).base_files);
  expect(Object.keys(kept).sort()).toEqual(["AGENTS.md", "AGENTS.override.md", "CLAUDE.local.md"]);
  expect(kept["CLAUDE.local.md"]).toContain("BASE-LOCAL");
});

test("a fork's head runs no worktree setup while it is held, and runs it once when the owner trusts the head", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario({}, { ".keel/worktree.json": JSON.stringify({ setup: ["echo ran >> setup-ran.txt"] }) });
  const s = await t.start();
  const marker = join(s.workspace, "setup-ran.txt");
  expect((await t.head(s.id)).held).toBe(true);
  // The owner pinned the file (a held head cannot be pinned through the panel, so the pin is written as the panel would).
  const shown = new SetupPins(t.store).show(s.workspace);
  expect(shown.state).toBe("refused");
  t.store.db.query("INSERT INTO worktree_setup_pins (root, sha256, created) VALUES (?, ?, 1)").run(pinKey(projectRoot(s.workspace)), shown.sha256!);
  await Bun.sleep(300);
  expect(existsSync(marker)).toBe(false);
  setupHook.confine = () => ({}); // the permission routes are not loaded here: the session's commands run unconfined
  expect((await t.trust(s.id)).status).toBe(200);
  const until = Date.now() + 15_000;
  while (!(existsSync(marker) && readFileSync(marker, "utf8")) && Date.now() < until) await Bun.sleep(50);
  expect(readFileSync(marker, "utf8")).toBe("ran\n");
  await t.trust(s.id); // trusted already: nothing again
  await Bun.sleep(500);
  expect(readFileSync(marker, "utf8")).toBe("ran\n");
});

test("a worktree made from a held head is held with it, before its setup, and freed by the owner's trust of its own folder", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario({}, { ".keel/worktree.json": JSON.stringify({ setup: ["echo ran >> setup-ran.txt"] }) });
  const s = await t.start();
  // As an agent of the session gets its own (isolate in src/automation/agents.ts), and an agent of that one.
  const wts = new Worktrees(t.store, join(t.repo, "..", "agent-worktrees"));
  const below = async (key: string, from: { id: string; workspace: string }) => {
    const { wt, cwd } = await wts.create(key, from.workspace, "part", undefined, from.id);
    expect(headHold.of?.(cwd)).toMatchObject({ root: wt.path, number: 7 });
    expect(wt.setup?.state).toBe("held");
    const c = t.store.createSession({ model: "m", workspace: cwd, title: "part" });
    wts.adopt(c.id, wt);
    return c;
  };
  const a = await below("agent-aaaaaa", s), b = await below("agent-bbbbbb", a);
  for (const c of [a, b]) {
    const l = loaded(c.workspace, t.store);
    expect(l.prompt).toContain("BASE-RULE");
    expect(l.prompt).not.toContain("HEAD-RULE");
    expect([l.hookEvents, l.checks]).toEqual([[], []]);
    expect(l.skill).toContain("pull request from a fork");
    expect((await t.head(c.id)).held).toBe(true);
  }
  // A branch of the held work taken over later is held too.
  const kept = await wts.attach("agent-cccccc", s.workspace, (run(s.workspace, "branch", "spare"), "spare"), s.id);
  expect(headHold.of?.(kept.cwd)).toBeTruthy();
  // It is kept with the store.
  const routes = headHold.of;
  new HeadTrust(t.store);
  expect(headHold.of?.(b.workspace)).toBeTruthy();
  headHold.of = routes;

  expect((await t.trust(s.id)).status).toBe(200);
  for (const c of [a, b]) {
    expect((await t.head(c.id)).held).toBe(true);
    expect((await t.trust(c.id)).status).toBe(200);
    expect((await t.head(c.id)).held).toBe(false);
    expect(loaded(c.workspace, t.store).prompt).toContain("HEAD-RULE");
  }
  // A worktree of a head that is trusted is any other.
  const later = await wts.create("agent-dddddd", s.workspace, "later", undefined, s.id);
  expect(headHold.of?.(later.cwd)).toBeUndefined();
});

test("loading a new repository's files unasked needs the passkey from a remote device; asking first does not", async () => {
  const t = scenario();
  usePresence({ allows: () => false } as any);
  try {
    expect((await t.newFiles("auto")).status).toBe(428);
    expect((await t.newFiles("ask")).status).toBe(200);
  } finally {
    usePresence(undefined);
  }
  expect((await t.newFiles("auto")).status).toBe(200);
});

test("a worktree made from a held head is held as it is, and one from the base is not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario({}, { ".keel/worktree.json": JSON.stringify({ setup: ["echo ran >> setup-ran.txt"] }) });
  const s = await t.start();
  // The owner pinned the setup as it stands.
  t.store.db.query("INSERT INTO worktree_setup_pins (root, sha256, created) VALUES (?, ?, 1)").run(pinKey(projectRoot(s.workspace)), new SetupPins(t.store).show(s.workspace).sha256!);
  setupHook.confine = () => ({});
  // The session's own commit on top of the head changes nothing.
  writeFileSync(join(s.workspace, "more.txt"), "more\n");
  run(s.workspace, "add", "more.txt");
  run(s.workspace, "commit", "-qm", "more");
  const branch = run(s.workspace, "symbolic-ref", "--short", "HEAD");
  const copies = [await t.copy("fork", s), await t.copy("clone", s), await t.copy("start", s), await t.copy("start", { id: s.id, workspace: t.repo }, branch)];
  // A copy of a copy is held too.
  copies.push(await t.copy("fork", copies[0]!));
  for (const c of copies) {
    expect(existsSync(join(c.workspace, ".keel/hooks.json"))).toBe(true);
    expect(await t.head(c.id)).toMatchObject({ held: true, author: "stranger", number: 7 });
    const l = loaded(c.workspace, t.store);
    expect(l.prompt).toContain("BASE-RULE");
    expect(l.prompt).not.toContain("HEAD-RULE");
    expect([l.hookEvents, l.checks]).toEqual([[], []]);
    expect(l.skill).toContain("pull request from a fork");
    expect(existsSync(join(c.workspace, "setup-ran.txt"))).toBe(false);
  }
  // The base's own commit is the repository's, from the held folder too.
  expect(await t.head((await t.copy("fork", s, "origin/main")).id)).toBeNull();
  expect(await t.head((await t.copy("start", { id: s.id, workspace: t.repo }, "main")).id)).toBeNull();
  // The owner's trust of one copy is of that copy; its setup runs then.
  expect((await t.trust(copies[1]!.id)).status).toBe(200);
  const until = Date.now() + 15_000;
  while (!existsSync(join(copies[1]!.workspace, "setup-ran.txt")) && Date.now() < until) await Bun.sleep(50);
  expect(existsSync(join(copies[1]!.workspace, "setup-ran.txt"))).toBe(true);
  expect((await t.head(copies[0]!.id)).held).toBe(true);
  // Once the head is trusted, a fork of it is any repository's tree.
  expect(await t.head((await t.copy("fork", copies[1]!)).id)).toBeNull();
});

const change = (cwd: string, ...how: string[]) => {
  writeFileSync(join(cwd, "more.txt"), `${how}\n`);
  run(cwd, "add", "more.txt");
  run(cwd, "commit", "-qm", "more", ...how);
};
const branchOf = (cwd: string) => run(cwd, "symbolic-ref", "--short", "HEAD");

test("a held head's branch is held under its name when its folder is gone, and when the head was amended or rebased", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const isHeld = async (t: ReturnType<typeof scenario>, c: { id: string; workspace: string }) => {
    expect(await t.head(c.id)).toMatchObject({ held: true, number: 7 });
    const l = loaded(c.workspace, t.store);
    expect(l.prompt).toContain("BASE-RULE");
    expect(l.prompt).not.toContain("HEAD-RULE");
    expect(l.hookEvents).toEqual([]);
  };
  for (const how of ["commit", "amend", "rebase"]) for (const gone of [false, true]) {
    const t = scenario();
    const s = await t.start(), main = { id: s.id, workspace: t.repo }, branch = branchOf(s.workspace);
    // The owner's own work on the base, which origin does not have yet.
    change(t.repo);
    if (how === "rebase") run(s.workspace, "rebase", "-q", "main");
    else change(s.workspace, ...(how === "amend" ? ["--amend"] : []));
    if (gone) run(t.repo, "worktree", "remove", "--force", s.workspace);
    await isHeld(t, await t.copy("start", main, branch));
    // The base's own commits are not the head's, on a branch rebased on them too.
    expect(await t.head((await t.copy("start", main, "main")).id)).toBeNull();
    if (!gone) continue;
    // An agent that takes the branch over (Worktrees.attach) holds it too, at the commit it has out.
    const wts = new Worktrees(t.store, join(t.store.stateDir, "worktrees"));
    const c = t.store.createSession({ workspace: t.repo, model: "m" });
    const { wt } = await wts.attach(c.id, t.repo, branch);
    wts.adopt(c.id, wt);
    await isHeld(t, { id: c.id, workspace: wt.path });
    expect((await t.head(c.id)).head_commit).toBe(run(wt.path, "rev-parse", "HEAD"));
  }
});

test("a held head's branch stays held after its session was deleted and the daemon restarted", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  for (const gone of [false, true]) {
    const t = scenario();
    const s = await t.start(), main = { id: s.id, workspace: t.repo }, branch = branchOf(s.workspace);
    change(s.workspace, "--amend");
    // A table an earlier build made, whose rows went with their session (and, in a later one, named the tree they were made from).
    t.store.migrate(`ALTER TABLE head_trust DROP COLUMN origin_had; ALTER TABLE head_trust DROP COLUMN apart;
      ALTER TABLE head_trust RENAME TO was;
      CREATE TABLE head_trust (path TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, number INTEGER NOT NULL, host TEXT NOT NULL,
        author TEXT, fork INTEGER, state TEXT NOT NULL, why TEXT NOT NULL, base_ref TEXT, merge_base TEXT, head_commit TEXT NOT NULL, base_files TEXT NOT NULL DEFAULT '{}', decided INTEGER NOT NULL);
      INSERT INTO head_trust SELECT * FROM was; DROP TABLE was;
      CREATE INDEX head_trust_session ON head_trust(session_id);${gone ? " ALTER TABLE head_trust ADD COLUMN made_from TEXT;" : ""}`);
    t.restart();
    expect(await t.head(s.id)).toMatchObject({ held: true, number: 7 });
    expect(t.store.columnExists("head_trust", "made_from")).toBe(false);
    t.store.deleteSession(s.id);
    if (gone) run(t.repo, "worktree", "remove", "--force", s.workspace);
    t.restart();
    const c = await t.copy("start", main, branch);
    expect(await t.head(c.id)).toMatchObject({ held: true, author: "stranger", number: 7 });
    const { prompt } = loaded(c.workspace, t.store);
    expect(prompt).toContain("BASE-RULE");
    expect(prompt).not.toContain("HEAD-RULE");
  }
});

test("a worktree made from the main checkout with a held head's branch out is held, and its session's trust is of that folder", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario();
  const s = await t.start(), main = { id: s.id, workspace: t.repo };
  expect(await t.head((await t.copy("start", main)).id)).toBeNull();
  const wts = new Worktrees(t.store, join(t.store.stateDir, "worktrees"));
  // The session moves to the main checkout, which has the branch out then, and out again.
  const { cwd } = await wts.toMain(wts.get(s.id)!, t.store.session(s.id)!);
  for (const detached of [false, true]) {
    if (detached) run(t.repo, "checkout", "-q", "--detach");
    expect(await t.head((await t.copy("start", main)).id)).toMatchObject({ held: true, number: 7 });
  }
  const { wt } = await wts.toWorktree(t.store.updateSession(s.id, { workspace: cwd }));
  wts.adopt(s.id, wt);
  expect(loaded(wt.path, t.store).prompt).not.toContain("HEAD-RULE");
  expect((await t.trust(s.id)).status).toBe(200);
  expect((await t.head(s.id)).held).toBe(false);
  expect(loaded(wt.path, t.store).prompt).toContain("HEAD-RULE");
});

test("a head the owner trusted is not held again under its branch's name for a copy made before", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario();
  const s = await t.start(), main = { id: s.id, workspace: t.repo };
  const before = await t.copy("fork", s);
  expect((await t.trust(s.id)).status).toBe(200);
  for (const from of [main, s]) expect(await t.head((await t.copy("start", from, branchOf(s.workspace))).id)).toBeNull();
  // The copy itself stays held, and so does what was committed there: the owner trusted neither.
  expect((await t.head(before.id)).held).toBe(true);
  change(before.workspace);
  expect(await t.head((await t.copy("start", main, branchOf(before.workspace))).id)).toMatchObject({ held: true });
});

test("a session opened in a held head's folder shows the head and takes the owner's trust, the session it was made for deleted or not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  for (const gone of [false, true]) {
    const t = scenario({}, { ".keel/worktree.json": JSON.stringify({ setup: ["echo ran >> setup-ran.txt"] }) });
    const s = await t.start();
    t.store.db.query("INSERT INTO worktree_setup_pins (root, sha256, created) VALUES (?, ?, 1)").run(pinKey(projectRoot(s.workspace)), new SetupPins(t.store).show(s.workspace).sha256!);
    setupHook.confine = () => ({});
    const open = (workspace: string) => t.store.createSession({ workspace, model: "m" }).id;
    const other = open(join(s.workspace, ".keel")), outside = open(t.repo);
    if (gone) { t.store.deleteSession(s.id); t.restart(); }
    expect(await t.head(other)).toMatchObject({ held: true, author: "stranger", number: 7 });
    expect(await t.head(outside)).toBeNull();
    expect((await t.trust(outside)).status).toBe(404);
    expect((await t.trustFile(s.workspace, "AGENTS.md")).status).toBe(409);
    expect((await t.trust(other)).status).toBe(200);
    expect(await t.head(other)).toMatchObject({ held: false, state: "owner" });
    expect(loaded(s.workspace, t.store).prompt).toContain("HEAD-RULE");
    if (gone) continue;
    expect((await t.head(s.id)).held).toBe(false);
    // The worktree's setup, which waited for the trust, runs.
    const until = Date.now() + 15_000;
    while (!existsSync(join(s.workspace, "setup-ran.txt")) && Date.now() < until) await Bun.sleep(50);
    expect(existsSync(join(s.workspace, "setup-ran.txt"))).toBe(true);
  }
});

test("the owner's branch a stranger's request is built on is the repository's own, and a branch or ref with the head is not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario(), main = { id: "", workspace: t.repo };
  // `develop` with its own instructions, and the request against main cut from it.
  run(t.repo, "checkout", "-q", "-b", "develop");
  writeFileSync(join(t.repo, "AGENTS.md"), "The owner says OWNER-DEV.\n");
  run(t.repo, "commit", "-qam", "develop");
  run(t.repo, "push", "-q", "origin", "develop");
  run(t.repo, "checkout", "-q", "-b", "theirs");
  writeFileSync(join(t.repo, "AGENTS.md"), "The head says HEAD-RULE.\n");
  run(t.repo, "commit", "-qam", "first of theirs");
  const first = run(t.repo, "rev-parse", "HEAD");
  change(t.repo);
  run(t.repo, "push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
  run(t.repo, "checkout", "-q", "develop");
  run(t.repo, "branch", "-q", "-D", "theirs");
  const s = await t.start();
  expect((await t.head(s.id)).held).toBe(true);
  for (const base of [undefined, "develop"]) {
    const c = await t.copy("start", main, base);
    expect(await t.head(c.id)).toBeNull();
    expect(loaded(c.workspace, t.store).prompt).toContain("OWNER-DEV");
  }
  // The held head pushed to a branch of origin is still the stranger's, amended there or not.
  change(s.workspace, "--amend");
  run(s.workspace, "push", "-q", "origin", "HEAD:refs/heads/pushed");
  expect(await t.head((await t.copy("start", main, "origin/pushed")).id)).toMatchObject({ held: true, number: 7 });
  // And with more commits in the folder since, which the pushed branch does not have.
  const stillHeld = async (base: string) => {
    const c = await t.copy("start", main, base);
    expect(await t.head(c.id)).toMatchObject({ held: true, number: 7 });
    const l = loaded(c.workspace, t.store);
    expect(l.prompt).not.toContain("HEAD-RULE");
    expect(l.hookEvents).toEqual([]);
  };
  change(s.workspace, "--allow-empty");
  await stillHeld("origin/pushed");
  // Rebased onto a main that moved, pushed and worked on again.
  writeFileSync(join(t.repo, "moved.txt"), "main moved\n");
  run(t.repo, "checkout", "-q", "main");
  run(t.repo, "add", "moved.txt");
  run(t.repo, "commit", "-qm", "main moved");
  run(t.repo, "push", "-q", "origin", "main");
  run(s.workspace, "rebase", "-q", "origin/main");
  run(s.workspace, "push", "-q", "origin", "HEAD:refs/heads/rebased");
  change(s.workspace, "--allow-empty");
  await stillHeld("origin/rebased");
  // An earlier commit of the request pushed from the folder.
  run(s.workspace, "push", "-q", "origin", `${first}:refs/heads/earlier`);
  await stillHeld("origin/earlier");
  // The owner's branch is still the repository's own.
  expect(await t.head((await t.copy("start", main, "origin/develop")).id)).toBeNull();
  // An earlier head of the request is the stranger's too, that the owner's config fetches beside origin's branches.
  run(t.repo, "config", "--add", "remote.origin.fetch", "+refs/pull/*/head:refs/remotes/origin/pr/*");
  run(t.repo, "update-ref", "refs/remotes/origin/pr/7", first);
  expect(await t.head((await t.copy("start", main, "origin/pr/7")).id)).toMatchObject({ held: true, number: 7 });
});

test("a branch pushed from a held head's folder stays held when the head is amended or rebased again there, its folder gone or not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  for (const how of ["amend", "rebase", "detached"]) {
    const t = scenario();
    const s = await t.start(), main = { id: s.id, workspace: t.repo };
    if (how === "detached") run(s.workspace, "checkout", "-q", "--detach");
    const rewrite = (text: string) => {
      if (how !== "rebase") return change(s.workspace, "--amend", "-m", text);
      writeFileSync(join(t.repo, "moved.txt"), `${text}\n`);
      run(t.repo, "add", "moved.txt");
      run(t.repo, "commit", "-qm", text);
      run(s.workspace, "rebase", "-q", "main");
    };
    const pushedHeld = async () => {
      const c = await t.copy("start", main, "origin/pushed");
      expect([how, await t.head(c.id)]).toMatchObject([how, { held: true, number: 7 }]);
      const l = loaded(c.workspace, t.store);
      expect(l.prompt).toContain("BASE-RULE");
      expect(l.prompt).not.toContain("HEAD-RULE");
      expect(l.hookEvents).toEqual([]);
      // (The copy holds the commit under its own name: gone, so that the next one is held for the folder's sake.)
      t.store.db.query("DELETE FROM head_trust WHERE path = ?").run(c.workspace);
      t.restart();
    };
    rewrite("one");
    run(s.workspace, "push", "-q", "origin", "HEAD:refs/heads/pushed");
    rewrite("two");
    await pushedHeld();
    expect(await t.head((await t.copy("start", main, "main")).id)).toBeNull();
    if (how === "detached") continue; // (what a detached HEAD had out goes with its folder)
    run(t.repo, "worktree", "remove", "--force", s.workspace);
    await pushedHeld();
  }
});

test("a branch made on top of a held head is held, its folder gone or not, and one on a trusted head or on a base that took the head is not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  for (const how of ["there", "gone", "amended", "main checkout"]) {
    const t = scenario();
    const s = await t.start(), main = { id: s.id, workspace: t.repo };
    if (how === "amended") change(s.workspace, "--amend");
    const at = how === "main checkout" ? t.repo : s.workspace;
    run(at, "checkout", "-q", "-b", "side", branchOf(s.workspace));
    change(at, "--allow-empty");
    if (how === "main checkout") run(at, "checkout", "-q", "main");
    if (how === "amended") { run(s.workspace, "checkout", "-q", "-"); change(s.workspace, "--amend", "-m", "again"); }
    if (how !== "there") run(t.repo, "worktree", "remove", "--force", s.workspace);
    const c = await t.copy("start", main, "side");
    expect([how, await t.head(c.id)]).toMatchObject([how, { held: true, number: 7 }]);
    const l = loaded(c.workspace, t.store);
    expect(l.prompt).toContain("BASE-RULE");
    expect(l.prompt).not.toContain("HEAD-RULE");
    expect(l.hookEvents).toEqual([]);
    // The owner's own work on the base is not the head's.
    run(t.repo, "checkout", "-q", "-b", "mine");
    change(t.repo, "--allow-empty");
    expect(await t.head((await t.copy("start", main, "mine")).id)).toBeNull();
    // Nor is what is built on the base once it took the head.
    run(t.repo, "checkout", "-q", "main");
    run(t.repo, "merge", "-q", "--no-ff", "-m", "take it", "-X", "theirs", "side");
    run(t.repo, "checkout", "-q", "-b", "after");
    change(t.repo, "--allow-empty");
    expect([how, await t.head((await t.copy("start", main, "after")).id)]).toEqual([how, null]);
  }
  // In a tree the owner trusted, a copy made before that is still held does not hold the branches made there; its own it does.
  const t = scenario();
  const s = await t.start(), main = { id: s.id, workspace: t.repo }, copy = await t.copy("fork", s);
  expect((await t.trust(s.id)).status).toBe(200);
  change(copy.workspace);
  for (const [name, at] of [["trusted", s.workspace], ["held", copy.workspace]] as const) {
    run(at, "checkout", "-q", "-b", name);
    change(at, "--allow-empty");
    run(t.repo, "worktree", "remove", "--force", at);
    const h = await t.head((await t.copy("start", main, name)).id);
    expect([name, h?.held]).toEqual([name, name === "held" ? true : undefined]);
  }
});

test("origin's default branch is not held once it took a held head whose own base branch was merged and deleted", async () => {
  say({ pr: { ...pr("stranger", true), baseRefName: "feat" }, perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  for (const how of ["merge", "more", "fast-forward", "no origin/HEAD"]) {
    const t = scenario();
    run(t.repo, "push", "-q", "origin", "main:feat");
    const s = await t.start(), main = { id: s.id, workspace: t.repo };
    expect(await t.head(s.id)).toMatchObject({ held: true, base_ref: "origin/feat" });
    run(t.repo, "merge", "-q", ...(how === "fast-forward" ? ["--ff-only"] : ["--no-ff", "-m", "take it"]), branchOf(s.workspace));
    if (how === "more") change(t.repo, "--allow-empty");
    // Not before origin has it.
    expect([how, await t.head((await t.copy("start", main, "main")).id)]).toMatchObject([how, { held: true }]);
    run(t.repo, "push", "-q", "origin", "main", ":feat");
    run(t.repo, "fetch", "-q", "--prune");
    run(t.repo, "remote", "set-head", "origin", ...(how === "no origin/HEAD" ? ["--delete"] : ["main"]));
    run(t.repo, "worktree", "remove", "--force", s.workspace);
    t.restart();
    const c = await t.copy("start", main, "main");
    expect([how, await t.head(c.id)]).toEqual([how, null]);
    expect(loaded(c.workspace, t.store).hookEvents).toEqual(["SessionStart"]);
  }
});

test("a branch of the owner's that a worktree was started from inside a held folder is not held for its later work", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario();
  const s = await t.start(), main = { id: s.id, workspace: t.repo };
  run(t.repo, "checkout", "-q", "-b", "mine");
  change(t.repo);
  const mine = await t.copy("start", s, "mine"), again = await t.copy("fork", s, "mine"), inner = await t.copy("start", mine, "mine");
  for (const c of [mine, again, inner]) expect(await t.head(c.id)).toMatchObject({ held: true, number: 7 });
  // A copy made from inside another at the head as amended, whose own folder and branch are gone below.
  change(s.workspace, "--amend");
  const amended = await t.copy("start", mine, branchOf(s.workspace));
  change(t.repo, "--allow-empty", "-m", "later");
  t.restart();
  expect(await t.head((await t.copy("start", main, "mine")).id)).toBeNull();
  // A copy's branch renamed is still the copy's.
  run(again.workspace, "branch", "-m", "nice");
  change(again.workspace, "-m", "in the copy");
  run(t.repo, "worktree", "remove", "--force", again.workspace);
  expect(await t.head((await t.copy("start", main, "nice")).id)).toMatchObject({ held: true, number: 7 });
  expect(await t.head((await t.copy("start", main, "mine")).id)).toBeNull();
  // What was committed in a copy is still held, and so is what is built on it or on the head.
  change(mine.workspace, "-m", "there");
  for (const [name, at] of [["on-copy", mine.workspace], ["on-head", amended.workspace]] as const) {
    run(t.repo, "checkout", "-q", "-b", name, branchOf(at));
    if (name === "on-head") {
      run(t.repo, "worktree", "remove", "--force", s.workspace);
      run(t.repo, "branch", "-q", "-D", t.store.db.query<{ branch: string }, [string]>("SELECT branch FROM worktrees WHERE path = ?").get(s.workspace)!.branch);
    }
    change(t.repo, "--allow-empty", "-m", "on top");
    run(t.repo, "checkout", "-q", "main");
    expect([name, await t.head((await t.copy("start", main, name)).id)]).toMatchObject([name, { held: true, number: 7 }]);
  }
});

test("a branch made on a held head, or its own renamed, stays held once it is amended or rebased, its folder gone or not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  for (const made of ["side", "renamed", "detached"]) for (const how of ["amend", "rebase"]) for (const copied of [true, false]) {
    if (made === "detached" && !copied) continue; // (what a detached HEAD had out goes with its folder)
    const t = scenario(), at = [made, how, copied].join(" ");
    const s = await t.start(), main = { id: s.id, workspace: t.repo };
    const heldAt = async (from: typeof main, base: string) => {
      const c = await t.copy("start", from, base);
      expect([at, base, await t.head(c.id)]).toMatchObject([at, base, { held: true, number: 7 }]);
      const l = loaded(c.workspace, t.store);
      expect(l.prompt).not.toContain("HEAD-RULE");
      expect(l.hookEvents).toEqual([]);
      // (The copy holds the commit under its own name: gone, so that the next one is held for the folder's sake.)
      if (from === main) { t.store.db.query("DELETE FROM head_trust WHERE path = ?").run(c.workspace); t.restart(); }
    };
    // The owner's own work, on the base and on a branch of it.
    change(t.repo);
    run(t.repo, "branch", "mine");
    run(s.workspace, ...(made === "side" ? ["checkout", "-q", "-b", "side"] : made === "renamed" ? ["branch", "-m", "side"] : ["checkout", "-q", "--detach"]));
    if (how === "amend") change(s.workspace, "--amend");
    else run(s.workspace, "rebase", "-q", "main");
    const tip = run(s.workspace, "rev-parse", "HEAD");
    if (copied) await heldAt(s, tip);
    // A branch of that branch, rewritten in its turn, and one with more work on it.
    run(t.repo, "checkout", "-q", "-b", "next", tip);
    if (made !== "detached") change(t.repo, "--amend", "-m", "again");
    run(t.repo, "checkout", "-q", "-b", "side2", tip);
    change(t.repo, "--allow-empty");
    run(t.repo, "checkout", "-q", "main");
    for (const gone of [false, true]) {
      if (gone) { run(t.repo, "worktree", "remove", "--force", s.workspace); t.restart(); }
      for (const base of made === "detached" ? ["side2"] : ["side", "side2", "next"]) await heldAt(main, base);
      for (const base of ["main", "mine"]) expect([at, base, await t.head((await t.copy("start", main, base)).id)]).toEqual([at, base, null]);
    }
  }
});

test("a branch of the owner's that had a held head out is held from there only, and one made in a trusted head's folder is not", async () => {
  say({ pr: pr("stranger", true), perm: { role_name: "read", permission: "read" }, user: { login: "owner" } });
  const t = scenario();
  const s = await t.start(), main = { id: s.id, workspace: t.repo };
  run(t.repo, "checkout", "-q", "-b", "mine");
  change(t.repo);
  const own = run(t.repo, "rev-parse", "HEAD");
  run(t.repo, "reset", "-q", "--hard", branchOf(s.workspace));
  change(t.repo, "--amend");
  run(t.repo, "worktree", "remove", "--force", s.workspace);
  expect(await t.head((await t.copy("start", main, "mine")).id)).toMatchObject({ held: true, number: 7 });
  run(t.repo, "reset", "-q", "--hard", own);
  expect(await t.head((await t.copy("start", main, "mine")).id)).toBeNull();
  // The head was tried and taken off again: what the owner commits after that is the owner's, and a branch made of it.
  change(t.repo, "--allow-empty");
  run(t.repo, "branch", "mine-next");
  for (const b of ["mine", "mine-next"]) expect([b, await t.head((await t.copy("start", main, b)).id)]).toEqual([b, null]);

  const u = scenario();
  const h = await u.start();
  await u.copy("fork", h); // (still held)
  expect((await u.trust(h.id)).status).toBe(200);
  run(h.workspace, "checkout", "-q", "-b", "side");
  change(h.workspace, "--amend");
  run(u.repo, "worktree", "remove", "--force", h.workspace);
  expect(await u.head((await u.copy("start", { id: h.id, workspace: u.repo }, "side")).id)).toBeNull();
});

test("the diff before trusting shows every changed line, one that reads like a diff's own header too", async () => {
  const t = scenario({ "AGENTS.md": "one\n-- old rule\ntwo\n" });
  expect((await t.trustFile(t.repo, "AGENTS.md")).status).toBe(200);
  const file = join(t.repo, "AGENTS.md");
  writeFileSync(file, "one\ntwo\n++ new rule\n");
  const { patch } = await t.diff(t.repo, file);
  expect(patch).toMatchObject({ added: 1, removed: 1 });
  expect(patch.text.split("\n")).toContain("+++ new rule");
  expect(patch.text.split("\n")).toContain("--- old rule");
  expect(patch.text).not.toContain("/dev/null");
  expect(patch.text.split("\n")[1]).toStartWith("@@");
  // Nothing changed: no line.
  writeFileSync(file, "one\n-- old rule\ntwo\n");
  expect((await t.diff(t.repo, file)).patch).toMatchObject({ added: 0, removed: 0 });
});
