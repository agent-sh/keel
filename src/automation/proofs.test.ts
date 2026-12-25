// The checks of a goal's verification on real repositories: what is answered from the ledger, what is run and on
// what, what stops them, and what the verifier and the worker are told, with a stand-in engine for the model's turns.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTree } from "../../test/env.ts";
import { patchSettings } from "../admin/settings.ts";
import { bindBeside, NAMED_DIR } from "../checks/beside-run.ts";
import { bindLedger, keyOf, ofSession, onTree, record, repoOf, treeOf, unbindLedger } from "../checks/ledger.ts";
import { bindCache } from "../checks/package-cache.ts";
import { Bus } from "../core/bus.ts";
import { getConcealer, setConcealer } from "../core/conceal.ts";
import { Store } from "../core/store.ts";
import { allHooks } from "../engine/hooks.ts";
import { Gate } from "../safety/gate.ts";
import type { Mode } from "../safety/policy.ts";
import { sandboxStatus } from "../safety/sandbox.ts";
import { config as heavyConfig, pool } from "../tools/heavy.ts";
import "../server/routes/checks.ts"; // its settings
import { Worktrees } from "../worktree/manager.ts";
import * as activity from "./activity.ts";
import * as agents from "./agents.ts";
import { alertHook, setDeps } from "./core.ts";
import * as goals from "./goals.ts";
import { proofs, proofText, reds } from "./proofs.ts";
import { verifierSession } from "./verify.ts";
import * as waits from "./waits.ts";

const hooksAtStart = allHooks().length;
afterAll(() => { allHooks().length = hooksAtStart; unbindLedger(); });

const dir = tempTree("keel-proofs-");
const live = new Set<string>();
let store!: Store, gate!: Gate;
let judge: (text: string) => void = () => {};
const engine = {
  isRunning: (id: string) => live.has(id), isDraining: () => false, isHeld: () => false, holdQueue: () => {}, ownerResumes: () => {}, interrupt: async () => {}, idle: async () => {},
  send: (id: string, text: string, o: any) => { if (store.session(id)?.parent_id) live.add(id); return { event: store.append(id, "user", { text, ...o?.meta }) }; },
  ask: () => new Promise((res) => { judge = (text) => res({ blocks: [{ type: "text", text }], usage: {}, model_id: "m" }); }),
};
// A daemon on a state folder; called again, the daemon after a restart.
function boot() {
  store = new Store(join(dir, "state"));
  new Worktrees(store, join(dir, "worktrees"));
  setDeps({ store, bus: new Bus(), errors: { capture(_s: string, e: unknown) { throw e; } }, engine, providers: { resolve: async (id: string) => ({ info: { id } }) } } as any);
  activity.migrate(); agents.migrate(); waits.migrate(); goals.migrate();
  bindLedger(store);
  gate = new Gate(store, new Bus(), (_s, p) => p.sandbox !== "off" && sandboxStatus().available);
  bindBeside({
    store, capture: (e) => { throw e; }, perm: (id) => gate.perm(id), confine: (id, ws, tool, shown) => gate.confineFor(id, ws, tool, shown),
    agentOf: () => undefined, tellAgent: async () => false, tellParent: () => {}, unasked: (s, command, cwd) => gate.runsUnasked(s, command, cwd),
  });
}
boot();

const CHECKS = { unit: { run: "sh unit.sh" } };
function repo(files: Record<string, string>, checks: Record<string, unknown> = CHECKS, mode: Mode = "full-auto") {
  const top = mkdtempSync(join(dir, "repo-"));
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: top });
  mkdirSync(join(top, ".keel"));
  // (Content of this repository's own: the ledger is kept by tree.)
  for (const [f, text] of Object.entries({ ".keel/checks.json": JSON.stringify({ checks }), README: top, ...files })) writeFileSync(join(top, f), text);
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "first");
  const s = store.createSession({ model: "m", workspace: top, title: "t" });
  gate.setPerm(s.id, { mode, sandbox: "off" });
  const row = async (result: "pass" | "fail", o: Record<string, unknown> = {}) => {
    const r = repoOf(top)!, look = (await treeOf(r))!, now = Date.now();
    return record({ name: "unit", command: "sh unit.sh", dir: ".", repo: r.scope, tree: look.tree!, head: look.head, session_id: s.id, by: "agent", result, exit: result === "pass" ? 0 : 1, pass: null, fail: null, started: now - 10, ended: now, log: null, from_run: null, top, ...o } as any)!;
  };
  const prove = (signal = new AbortController().signal, until = Date.now() + 60_000, started = Date.now()) => proofs(store.session(s.id)!, 0, started, until, signal);
  return { top, s, git, row, prove, write: (f: string, text: string) => writeFileSync(join(top, f), text) };
}
const copies = () => { const d = join(store.stateDir, ...NAMED_DIR); return existsSync(d) ? readdirSync(d) : []; };
const until = async <T>(f: () => T): Promise<NonNullable<T>> => {
  for (let i = 0; i < 1000; i++) { const v = f(); if (v) return v; await Bun.sleep(5); }
  throw new Error("it never happened");
};
const mine = (id: string) => ofSession(id).filter((r) => r.by === "beside");

test("a check runs once on a copy of the uncommitted files, and a recorded pass runs nothing", async () => {
  const g = repo({ "unit.sh": 'echo made > left; [ "$(cat v)" = 1 ] || { echo "error: v is $(cat v)"; exit 1; }\n', v: "1\n" });
  g.write("v", "2\n");
  const started = Date.now();
  const red = await g.prove(undefined, undefined, started);
  expect(red!.checks).toEqual([expect.objectContaining({ name: "unit", result: "fail", by: "Keel", failure: ["error: v is 2"] })]);
  expect(proofText(red)).toContain("- unit (`sh unit.sh`): FAILED");
  expect(proofText(red)).toContain("    error: v is 2");
  expect(existsSync(join(g.top, "left"))).toBe(false);
  expect(copies()).toEqual([]);
  // This verification's own failure is not run again by a restart of it; another verification looks again.
  await g.prove(undefined, undefined, started);
  expect(mine(g.s.id)).toHaveLength(1);
  await Bun.sleep(5);
  await g.prove();
  expect(mine(g.s.id)).toHaveLength(2);
  g.write("v", "3\n");
  await g.row("pass");
  expect((await g.prove())!.checks).toEqual([expect.objectContaining({ result: "pass", by: "the worker" })]);
  expect(mine(g.s.id)).toHaveLength(2);
});

test("a failure the worker recorded is run once more: a pass on the same files says flaky", async () => {
  const g = repo({ "unit.sh": "exit 0\n" });
  await g.row("fail");
  await Bun.sleep(2);
  expect((await g.prove())!.checks).toEqual([expect.objectContaining({ result: "pass", by: "Keel", flaky: true })]);
});

test("in a mode that asks before the command nothing runs, and only what is recorded is told", async () => {
  const g = repo({ "unit.sh": "exit 0\n", "slow.sh": "exit 0\n" }, { unit: { run: "sh unit.sh" }, slow: { run: "sh slow.sh" } }, "ask");
  await g.row("fail");
  const got = (await g.prove())!.checks;
  expect(got).toEqual([
    expect.objectContaining({ name: "unit", result: "fail", why: expect.stringContaining("without asking") }),
    expect.objectContaining({ name: "slow", result: "not_run", why: expect.stringContaining("without asking") }),
  ]);
  expect(mine(g.s.id)).toEqual([]);
});

test.skipIf(!sandboxStatus().available)("a check runs in the goal session's sandbox: it writes in the copy and never in the owner's folder", async () => {
  const g = repo({ "unit.sh": 'echo 1 > here || exit 1; echo 1 > "$(cat README)/left" 2>/dev/null; [ -e "$(cat README)/unit.sh" ] && exit 1; exit 0\n' }, CHECKS, "auto-edits");
  gate.setPerm(g.s.id, { mode: "auto-edits", sandbox: "workspace-write" });
  expect((await g.prove())!.checks).toEqual([expect.objectContaining({ result: "pass", by: "Keel" })]);
  expect(readdirSync(g.top).sort()).toEqual([".git", ".keel", "README", "unit.sh"]);
});

test("a missing package is the copy's: not run, and no failure", async () => {
  const g = repo({ "unit.sh": "echo \"error: Cannot find module 'gone' from 'x.ts'\"; exit 1\n" });
  expect((await g.prove())!.checks).toEqual([expect.objectContaining({ result: "not_run", why: "it could not start in a copy of the files", failure: [expect.stringContaining("Cannot find module 'gone'")] })]);
  expect(mine(g.s.id).map((r) => r.result)).toEqual(["stopped"]);
});

test("a failed test stays a failure whatever the run's output mentions", async () => {
  const g = repo({ "unit.sh": "printf '(pass) prints command not found for a bad name\\nerror: expected 3, got 4\\n(fail) sums\\n\\n 1 pass\\n 1 fail\\n'; exit 1\n" });
  const got = await g.prove();
  expect(got!.checks).toEqual([expect.objectContaining({ result: "fail", failure: expect.arrayContaining(["error: expected 3, got 4"]) })]);
  expect(reds(got)).toHaveLength(1);
});

test("a failure of a runner whose summary says so, or of a plain script, stays one when a line ends in not found", async () => {
  const LOG = "GET /users/7: not found";
  const node = { "unit.test.mjs": `import test from "node:test"; import assert from "node:assert";\ntest("a", () => console.log("${LOG}\\nCannot find package 'gone'")); test("sums", () => assert.equal(2, 3));\n` };
  const cases: [Record<string, string>, string, string][] = [
    [node, "node --test unit.test.mjs", "1 pass, 1 fail"],
    [{ "unit.sh": `echo '${LOG}'; echo '1 of 12 routes failed'; exit 1\n` }, "sh unit.sh", ""],
  ];
  for (const [files, run, counts] of cases) {
    const got = await repo(files, { unit: { run } }).prove();
    expect(reds(got)).toHaveLength(1);
    expect(got!.checks[0]!.counts ?? "").toBe(counts);
  }
  const gone = await repo({ "unit.test.mjs": 'import "gone";\n' }, { unit: { run: "node --test unit.test.mjs" } }).prove();
  expect(gone!.checks).toEqual([expect.objectContaining({ result: "not_run", failure: [expect.stringContaining("Cannot find package 'gone'")] })]);
});

test("what a run that could not start printed is concealed, and stands with the output of the code under test", async () => {
  const was = getConcealer();
  setConcealer({ text: (s) => s.replaceAll("hunter2secret", "<hidden>"), pairs: () => [] });
  try {
    const g = repo({ "unit.sh": "echo 'sh: hunter2secret: command not found'; exit 1\n" });
    const text = proofText(await g.prove());
    expect(text).toContain("- unit (`sh unit.sh`): not run (it could not start in a copy of the files)\n    sh: <hidden>: command not found\n");
    expect(text).not.toContain("hunter2secret");
  } finally { setConcealer(was); }
});

test("a check known to take longer than the time left is not started, and one that runs past it is stopped", async () => {
  const g = repo({ "unit.sh": "exit 0\n", "slow.sh": "exec sleep 60\n" }, { unit: { run: "sh unit.sh" }, slow: { run: "sh slow.sh" } });
  await g.row("pass", { tree: "0".repeat(40), started: Date.now() - 600_000 });
  const got = (await g.prove(undefined, Date.now() + 1_500))!.checks;
  expect(got.map((c) => [c.name, c.result, c.why])).toEqual([["unit", "not_run", expect.stringContaining("about 600 s")], ["slow", "not_run", expect.stringContaining("stopped after")]]);
});

test("a check is limited by the time left alone, whatever its last run took", async () => {
  const g = repo({ "unit.sh": "exit 0\n" });
  await g.row("fail", { tree: "0".repeat(40) }); // a fast failure on other files
  const limits: number[] = [];
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = ((f: () => void, ms?: number, ...a: unknown[]) => { limits.push(ms ?? 0); return timer(f, ms, ...a); }) as typeof setTimeout;
  try { expect((await g.prove(undefined, Date.now() + 299_000))!.checks[0]!.result).toBe("pass"); } finally { globalThis.setTimeout = timer; }
  expect(limits.some((ms) => ms > 250_000 && ms <= 299_000)).toBe(true);
});

test("a check that no longer fits after the ones before it is not started, and what it takes is not forgotten", async () => {
  const g = repo({ "unit.sh": "sleep 2\n", "slow.sh": "exec sleep 60\n" }, { unit: { run: "sh unit.sh" }, slow: { run: "sh slow.sh" } });
  const slow = { name: "slow", command: "sh slow.sh", tree: "0".repeat(40), by: "owner" };
  await g.row("pass", { ...slow, started: Date.now() - 10_000 });
  await g.row("fail", { ...slow, result: "stopped", started: Date.now() - 100, ended: Date.now() + 1 }); // a newer run, cut short
  const got = (await g.prove(undefined, Date.now() + 11_500))!.checks;
  expect(got.map((c) => [c.name, c.result, c.why])).toEqual([["unit", "pass", undefined], ["slow", "not_run", expect.stringContaining("about 10 s, more than the time left")]]);
  expect(mine(g.s.id).map((r) => r.name)).toEqual(["unit"]);
});

test("a check that hung is not started again on the same files, and is on changed ones", async () => {
  const g = repo({ "unit.sh": "exec sleep 60\n" });
  await g.row("pass", { tree: "0".repeat(40) });
  const prove = async (ms: number) => (await g.prove(undefined, Date.now() + ms))!.checks[0]!;
  expect(await prove(3_000)).toMatchObject({ result: "not_run", why: expect.stringContaining("stopped after") });
  expect(await prove(1_500)).toMatchObject({ result: "not_run", why: expect.stringContaining("more than the time left") });
  g.write("unit.sh", "exit 0\n");
  expect(await prove(30_000)).toMatchObject({ result: "pass", by: "Keel" });
  // However long a stop on other files took, it does not hold these.
  const now = Date.now();
  g.write("unit.sh", "exit 0 # again\n");
  await g.row("fail", { result: "stopped", exit: null, tree: "1".repeat(40), started: now - 600_000, ended: now });
  expect(await prove(30_000)).toMatchObject({ result: "pass", by: "Keel" });
});

test("a stopped install of the packages is not kept as one that failed", async () => {
  await bindCache(store);
  const g = repo({ "unit.sh": "exit 0\n", ".gitignore": "node_modules\n", "package.json": JSON.stringify({ name: "p", dependencies: { dep: "file:./dep" }, scripts: { postinstall: "sleep 60" } }) });
  mkdirSync(join(g.top, "dep"));
  g.write("dep/package.json", JSON.stringify({ name: "dep", version: "1.0.0" }));
  expect(Bun.spawnSync(["bun", "install", "--ignore-scripts"], { cwd: g.top, stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  rmSync(join(g.top, "node_modules"), { recursive: true });
  const stop = new AbortController();
  const p = g.prove(stop.signal);
  await until(() => copies().some((n) => !n.endsWith(".tool") && existsSync(join(store.stateDir, ...NAMED_DIR, n, "node_modules"))));
  stop.abort();
  expect((await p)!.checks).toEqual([expect.objectContaining({ result: "not_run", why: expect.stringContaining("stopped") })]);
  expect(store.db.query("SELECT key FROM package_cache WHERE state = 'failed'").all()).toEqual([]);
});

test("a failure is told as the base's when others saw it there, never by the goal's own runs", async () => {
  const g = repo({ "unit.sh": "exit 1\n" });
  await g.row("fail"); // the worker's, on the base's tip
  g.write("new", "1\n");
  expect((await g.prove())!.checks[0]!.base_red).toBeUndefined();
  g.git("stash", "-u");
  await g.row("fail", { session_id: null, by: "owner" });
  g.write("new", "2\n");
  expect((await g.prove())!.checks[0]!.base_red).toBe(true);
});

test("an abort ends a check that runs and one that waits for its place", async () => {
  const g = repo({ "unit.sh": "exec sleep 60\n" });
  const running = new AbortController();
  const a = g.prove(running.signal);
  await until(() => copies().some((n) => n.endsWith(".tool")));
  running.abort();
  expect((await a)!.checks).toEqual([expect.objectContaining({ result: "not_run", why: expect.stringContaining("stopped") })]);
  const was = heavyConfig();
  expect(patchSettings({ heavy: { patterns: [{ pattern: "unit\\.sh", cores: 1, memory_mb: 0 }], slots: 1 } }).ok).toBe(true);
  const holder = pool.count({ session: "other", command: "sh unit.sh" })!;
  try {
    const queued = new AbortController();
    const b = g.prove(queued.signal);
    await until(() => pool.waits(g.s.id));
    queued.abort();
    expect((await b)!.checks).toEqual([expect.objectContaining({ result: "not_run", why: expect.stringContaining("stopped") })]);
  } finally { holder.release(); patchSettings({ heavy: { patterns: was.patterns, slots: was.slots } }); }
  expect(copies()).toEqual([]);
});

test("nothing is run with the setting off, or where no check is named", async () => {
  const g = repo({ "unit.sh": "exit 0\n" });
  expect(patchSettings({ checks: { verify_goals: false } }).ok).toBe(true);
  try { expect(await g.prove()).toBeUndefined(); } finally { patchSettings({ checks: { verify_goals: null } }); }
  expect(await repo({}, {}).prove()).toBeUndefined();
  expect(mine(g.s.id)).toEqual([]);
  expect(proofText(undefined)).toContain("no results");
});

// --- through the goal

// `check`: the goal's check of the turn, whose judge said met.
async function judged(s: { id: string }) {
  await goals.set(s.id, { objective: "ship it" });
  store.append(s.id, "turn_start", {});
  store.append(s.id, "turn_end", { reason: "end_turn", usage: {} });
  const check = goals.afterTurn(s.id, "end_turn");
  judge('{"verdict": "met", "reason": "it looks done"}');
  return { check };
}
const says = (child: string, text: string) => {
  store.append(child, "assistant", { blocks: [{ type: "text", text }], usage: {} });
  store.append(child, "turn_end", { reason: "end_turn", usage: {} });
  live.delete(child);
  for (const h of allHooks()) h.turnEnd?.(store.session(child)!, "end_turn");
};
const MET = '{"verdict": "met", "reason": "it holds", "evidence": ["a.ts:1"]}';
const kids = (id: string) => store.sessions().filter((x) => x.parent_id === id);
const verifier = (id: string) => until(() => { const c = goals.get(id)?.verifier_session; return c && live.has(c) ? c : undefined; });
const asked = (child: string) => store.events(child).filter((e) => e.kind === "user").map((e) => String(e.data.text));

test("a met with a failing check is asked once, also across a restart, and then stands with the failure on the goal", async () => {
  const g = repo({ "unit.sh": "echo 'error: broken'; exit 1\n" });
  await judged(g.s);
  const child = await verifier(g.s.id);
  expect(asked(child)[0]).toContain("error: broken");
  says(child, MET);
  await until(() => asked(child).length === 2);
  expect(asked(child)[1]).toContain("These checks fail on the files");
  // Its second answer is there when the next daemon starts.
  store.append(child, "assistant", { blocks: [{ type: "text", text: MET }], usage: {} });
  store.append(child, "turn_end", { reason: "end_turn", usage: {} });
  live.delete(child);
  boot();
  goals.recover();
  await until(() => goals.get(g.s.id)!.status === "achieved");
  expect(asked(child)).toHaveLength(2);
  expect(goals.get(g.s.id)!.verify_checks!.checks[0]).toMatchObject({ name: "unit", result: "fail" });
});

test("a not met tells the worker the failing check, and the next check of the goal starts without it", async () => {
  const g = repo({ "unit.sh": "echo 'error: broken'; exit 1\n" });
  const { check } = await judged(g.s);
  says(await verifier(g.s.id), '{"verdict": "not_met", "reason": "unit fails"}');
  await check;
  expect(asked(g.s.id).at(-1)).toContain("Keel ran the check unit (`sh unit.sh`): FAILED");
  expect(asked(g.s.id).at(-1)).toContain("error: broken");
  // The worker's next turn is judged on its own: a not met of the judge's carries no result of these files.
  store.append(g.s.id, "turn_start", {});
  store.append(g.s.id, "turn_end", { reason: "end_turn", usage: {} });
  const next = goals.afterTurn(g.s.id, "end_turn");
  judge('{"verdict": "not_met", "reason": "nothing ran"}');
  await next;
  expect(goals.get(g.s.id)).toMatchObject({ last_reason: "nothing ran", verify_checks: null });
});

test("files that change after the checks are said on a met", async () => {
  const g = repo({ "unit.sh": "exit 0\n" });
  const { check } = await judged(g.s);
  const child = await verifier(g.s.id);
  g.write("later", "1\n");
  says(child, MET);
  await check;
  expect(goals.get(g.s.id)).toMatchObject({ status: "achieved", status_reason: expect.stringContaining("files changed since") });
});

test("a goal cleared or paused while its checks run gets no verifier, and the checks stop", async () => {
  for (const end of [(id: string) => void goals.clear(id), (id: string) => void goals.patch(id, { status: "paused" })]) {
    const g = repo({ "unit.sh": "exec sleep 60\n" });
    const { check } = await judged(g.s);
    await until(() => copies().some((n) => n.endsWith(".tool")));
    end(g.s.id);
    await check;
    expect(kids(g.s.id)).toEqual([]);
    expect(copies()).toEqual([]);
    expect(goals.get(g.s.id)?.verifying ?? false).toBe(false);
  }
});

test("the goal's session archived or deleted stops its checks, and starts no verifier", async () => {
  const raise = alertHook.raise;
  alertHook.raise = () => {};
  try { for (const deleted of [false, true]) {
    const g = repo({ "unit.sh": "exec sleep 60\n" });
    const { check } = await judged(g.s);
    await until(() => copies().some((n) => n.endsWith(".tool")));
    const s = store.updateSession(g.s.id, { archived: true });
    if (deleted) store.deleteSession(g.s.id);
    verifierSession(s, deleted);
    await check;
    expect(kids(g.s.id)).toEqual([]);
    expect(copies()).toEqual([]);
  } } finally { alertHook.raise = raise; }
});

test("a pause taken back at once runs the checks again: what it stopped is no result", async () => {
  const g = repo({ "unit.sh": "exec sleep 60\n" });
  await judged(g.s);
  await until(() => copies().some((n) => n.endsWith(".tool")));
  const first = copies();
  await goals.patch(g.s.id, { status: "paused" });
  await goals.patch(g.s.id, { status: "pursuing" });
  await until(() => copies().some((n) => n.endsWith(".tool") && !first.includes(n)));
  expect(kids(g.s.id)).toEqual([]);
  await g.row("pass");
  await goals.patch(g.s.id, { status: "paused" });
  await goals.patch(g.s.id, { status: "pursuing" });
  await verifier(g.s.id);
  expect(kids(g.s.id)).toHaveLength(1);
  expect(goals.get(g.s.id)!.verify_checks!.checks).toEqual([expect.objectContaining({ result: "pass", by: "the worker" })]);
});

test("a restart while the checks run gives the goal one verifier, with what ran before from the ledger", async () => {
  const g = repo({ "unit.sh": "exit 0\n", "slow.sh": "[ -e go ] || exec sleep 60\n" }, { unit: { run: "sh unit.sh" }, slow: { run: "sh slow.sh" } });
  await judged(g.s);
  await until(() => mine(g.s.id).length === 1 && copies().some((n) => n.endsWith(".tool")));
  const row = store.db.query<{ data: string }, [string]>("SELECT data FROM goals WHERE session_id = ?").get(g.s.id)!.data;
  goals.clear(g.s.id); // (what ends the checks of the daemon that went down)
  await until(() => copies().length === 0);
  store.db.query("INSERT INTO goals (session_id, data) VALUES (?, ?)").run(g.s.id, row);
  g.write(".git/info/exclude", "go\n");
  await g.row("pass", { name: "slow", command: "sh slow.sh" });
  boot();
  goals.recover();
  const child = await verifier(g.s.id);
  expect(kids(g.s.id)).toHaveLength(1);
  expect(asked(child)[0]).toContain("- unit (`sh unit.sh`): passed");
  expect(mine(g.s.id).filter((r) => r.name === "unit")).toHaveLength(1);
  says(child, MET);
  await until(() => goals.get(g.s.id)!.status === "achieved");
  expect(onTree(keyOf(".", "sh unit.sh"), goals.get(g.s.id)!.verify_checks!.tree!)).toHaveLength(1);
});
