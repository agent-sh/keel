// The checks beside an agent on a real repository: which tests a step's change runs, who is told a red result
// and when the copy of the files goes, the run's view of the installed packages in the sandbox, and that a run
// Keel made by itself is never what says a check is red on the base too.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { Gate } from "../safety/gate.ts";
import { sandboxStatus } from "../safety/sandbox.ts";
import { Worktrees } from "../worktree/manager.ts";
import { afterCall, afterStep, afterTurn, bindBeside, laneOf } from "./beside-run.ts";
import { scratchName, BESIDE_DIR, type AgentState } from "./beside.ts";
import { bindLedger, keyOf, ofSession, record, repoOf, treeOf } from "./ledger.ts";
import { baseFor, beforeCall, dropCall } from "./runs.ts";
import { patchSettings } from "../admin/settings.ts";
import "../server/routes/checks.ts"; // registers the checks settings
import { config as heavyConfig, pool, type Slot } from "../tools/heavy.ts";

const dir = tempTree("keel-beside-run-");
const store = new Store(join(dir, "state"));
new Worktrees(store, join(dir, "worktrees")); // its table: the base is read from it
bindLedger(store);
// (What the automation adds to the sessions table when it starts: an agent's session names its parent.)
store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
const gate = new Gate(store, new Bus(), (_s, p) => p.sandbox !== "off" && sandboxStatus().available);

// Where each agent stands, and what it and its parent were told.
const state = new Map<string, AgentState>();
const toAgent: { id: string; text: string }[] = [];
const toParent: { id: string; cls: string; message: string }[] = [];
// `told`: the agents whose input store already holds a notice under the key a send names (an earlier daemon sent it).
const told = new Set<string>();
const captured: unknown[] = [];
bindBeside({
  store, capture: (e) => { captured.push(e); throw e; }, perm: (id) => gate.perm(id), confine: (id, ws, tool, shown) => gate.confineFor(id, ws, tool, shown),
  agentOf: (id) => state.get(id), unasked: (s, command, cwd) => gate.runsUnasked(s, command, cwd),
  tellAgent: async (id, text) => {
    if (state.get(id) !== "working") return false;
    if (told.has(id)) throw Object.assign(new Error("this send id was used for another message; send this one under a new id"), { status: 409 });
    toAgent.push({ id, text });
    return true;
  },
  tellParent: (id, cls, message) => void toParent.push({ id, cls, message }),
  windowMs: 0, gapMs: 0,
});

// A repository whose check runs its test files with `sh t.sh FILE...` (each a sh script that exits 1 to fail),
// and an agent's session in it, working.
function repo(files: Record<string, string>, extra: Record<string, unknown> = {}) {
  const top = mkdtempSync(join(dir, "repo-"));
  const g = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: top });
  g("init", "-q", "-b", "main");
  mkdirSync(join(top, ".keel"));
  writeFileSync(join(top, ".keel", "checks.json"), JSON.stringify({ checks: { unit: { run: "sh t.sh", args: true, tests: ["**/*.test.sh"], beside: true, ...extra } } }));
  writeFileSync(join(top, "t.sh"), 'f=0; for t in "$@"; do sh "$t" || f=1; done; exit $f\n');
  // (Content of this repository's own: the ledger is kept by tree, and another test's tree is not this one's.)
  writeFileSync(join(top, "README"), top);
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(top, f, ".."), { recursive: true }); writeFileSync(join(top, f), text); }
  g("add", "-A");
  g("commit", "-qm", "first");
  const parent = store.createSession({ model: "m:x", workspace: top, title: "parent" });
  const made = store.createSession({ model: "m:x", workspace: top, title: "agent" });
  store.db.query("UPDATE sessions SET parent_id = ? WHERE id = ?").run(parent.id, made.id);
  const session = store.session(made.id)!;
  if (session.parent_id !== parent.id) throw new Error("the agent's session has no parent");
  gate.setPerm(session.id, { mode: "full-auto", sandbox: "off" });
  state.set(session.id, "working");
  return { top, session, write: (f: string, text: string) => writeFileSync(join(top, f), text) };
}
const EDIT = { id: "c", tool: { kind: "edit" } } as any;
// One step of the agent that edited files, then (with `end`) the end of its turn.
const step = (s: { id: string }, end = false) => { const sess = store.session(s.id)!; afterCall(sess, EDIT); afterStep(sess); if (end) afterTurn(sess); };
// Until its lane has nothing running or waiting.
async function idle(id: string, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) { const l = laneOf(id); if (!l || (!l.running && l.first === null)) return; } // (gone: settled, and dropped)
  throw new Error("the lane did not settle");
}
const ran = (id: string) => ofSession(id).filter((r) => r.by === "beside").map((r) => r.command);
const copyOf = (id: string) => join(store.stateDir, ...BESIDE_DIR, scratchName(id));

test("a run takes the tests of the latest step's change, not of every change since the base", async () => {
  const { session, write } = repo({ "a/lib.sh": "x=1\n", "a/lib.test.sh": "exit 0\n", "b/lib.sh": "y=1\n", "b/lib.test.sh": "exit 0\n" });
  write("a/lib.sh", "x=2\n");
  step(session);
  await idle(session.id);
  write("b/lib.sh", "y=2\n");
  step(session);
  await idle(session.id);
  expect(ran(session.id)).toEqual(["sh t.sh ./a/lib.test.sh", "sh t.sh ./b/lib.test.sh"]);
});

test("a test that passed and reads nothing the step changed is not run again; one that imports the change is", async () => {
  // Each test exits 0 as a sh script; its import line is what the reach reads.
  const { session, write } = repo({ "c/lib.ts": "export const x = 1;\n", "c/a.test.ts": 'exit 0\nimport "./lib.ts";\n', "c/b.test.ts": "exit 0\n" }, { tests: ["**/*.test.ts"] });
  write("c/lib.ts", "export const x = 2;\n");
  step(session);
  await idle(session.id);
  write("c/lib.ts", "export const x = 3;\n");
  step(session);
  await idle(session.id);
  expect(ran(session.id)).toEqual(["sh t.sh ./c/a.test.ts ./c/b.test.ts", "sh t.sh ./c/a.test.ts"]);
});

test("a wide change runs the most direct of the tests it touches", async () => {
  const files: Record<string, string> = { "c/lib.sh": "x=1\n" };
  for (let i = 0; i < 30; i++) files[`c/t${String(i).padStart(2, "0")}.test.sh`] = "exit 0\n";
  const { session, write } = repo(files);
  write("c/lib.sh", "x=2\n");
  step(session);
  await idle(session.id);
  const [command] = ran(session.id);
  expect(command!.split(" ").filter((w) => w.endsWith(".test.sh"))).toHaveLength(20);
});

test("a red is told to the agent at work, to the parent of one that ended (no new work), and to nobody past the owner's stop", async () => {
  const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": '. ./lib.sh; [ "$x" = 1 ] || { echo "error: x is $x"; exit 1; }\n' });
  toAgent.length = toParent.length = 0;
  // At work: its next step reads it.
  write("lib.sh", "x=2\n");
  step(session);
  await idle(session.id);
  expect(toAgent.map((t) => t.id)).toEqual([session.id]);
  expect(toAgent[0]!.text).toContain("error: x is 2");
  // Ended before the run did: the session that started it is told; the agent is given nothing.
  state.set(session.id, "ended");
  write("lib.sh", "x=3\n");
  step(session, true);
  await idle(session.id);
  expect(toAgent).toHaveLength(1);
  expect(toParent).toEqual([{ id: session.id, cls: "unit", message: expect.stringContaining("unit failed after it ended") }]);
  expect(toParent[0]!.message).toContain("error: x is 3");
  // Stopped by the owner: nothing runs, and nobody is told.
  state.set(session.id, "held");
  const before = ran(session.id).length;
  write("lib.sh", "x=4\n");
  step(session, true);
  await idle(session.id);
  expect(ran(session.id)).toHaveLength(before);
  expect(toAgent).toHaveLength(1);
  expect(toParent).toHaveLength(1);
});

test("a red found while the agent waits on its own is told at its next step, or to its parent when it ends first", async () => {
  const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": '. ./lib.sh; [ "$x" = 1 ] || { echo "error: x is $x"; exit 1; }\n' });
  toAgent.length = toParent.length = 0;
  state.set(session.id, "parked");
  write("lib.sh", "x=2\n");
  step(session);
  await idle(session.id);
  expect(toAgent).toHaveLength(0);
  expect(laneOf(session.id)!.owed).not.toBeNull();
  // It works again: its next call is where it is told.
  state.set(session.id, "working");
  afterCall(store.session(session.id)!, { id: "r", tool: { kind: "read" } } as any);
  for (let i = 0; i < 100 && !toAgent.length; i++) await Bun.sleep(10);
  expect(toAgent.map((t) => t.text.includes("error: x is 2"))).toEqual([true]);
  expect(toParent).toHaveLength(0);
});

// The agent's own call of the check, on its way: what the shell tool gives beforeCall.
const own = (top: string, id: string, command: string) => ({ id, tool: { kind: "shell" }, input: { command }, ctx: { cwd: top } }) as any;

test("no run beside while the agent's own run of the check on these files is on its way, and one when it checks less", async () => {
  const { top, session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": "exit 0\n", "other.test.sh": "exit 0\n" });
  const sess = () => store.session(session.id)!;
  // Its own run of the whole check, begun on the files as they are: the run beside would be the same work.
  write("lib.sh", "x=2\n");
  await beforeCall(sess(), own(top, "c1", "sh t.sh"));
  step(session);
  await idle(session.id);
  expect(ran(session.id)).toEqual([]);
  dropCall(session.id, "c1");
  // Its run names only another test file: the files this change touches are not checked by it.
  write("lib.sh", "x=3\n");
  await beforeCall(sess(), own(top, "c2", "sh t.sh ./other.test.sh"));
  step(session);
  await idle(session.id);
  expect(ran(session.id)).toHaveLength(1);
  expect(ran(session.id)[0]).toContain("./lib.test.sh");
  dropCall(session.id, "c2");
});

test("nothing runs beside an agent that only reads (a goal's verifier): the files' faults are not its own", async () => {
  const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": "exit 1\n" });
  toAgent.length = toParent.length = 0;
  gate.setPerm(session.id, { mode: "read-only", sandbox: "off" });
  write("lib.sh", "x=2\n"); // the worker's change, in the folder both work in
  afterCall(store.session(session.id)!, { id: "s", tool: { kind: "shell" } } as any); // its shell call may have changed files, as any
  afterStep(store.session(session.id)!);
  expect(laneOf(session.id)).toBeUndefined();
  expect(toAgent).toHaveLength(0);
});

test("the copy of the files goes when the agent's turn ends with nothing running or waiting", async () => {
  const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": "exit 0\n" });
  write("lib.sh", "x=2\n");
  step(session); // runs within the turn
  await idle(session.id);
  expect(existsSync(copyOf(session.id))).toBe(true);
  afterTurn(store.session(session.id)!);
  for (let i = 0; i < 200 && existsSync(copyOf(session.id)); i++) await Bun.sleep(10);
  expect(existsSync(copyOf(session.id))).toBe(false);
});

// (Skipped where the sandbox, bubblewrap, cannot start: it is what hides a folder from the run.)
test.skipIf(!sandboxStatus().available)("in the sandbox the run reads the installed packages its copy links to, wherever they are", async () => {
  // The repository's packages folder is a link to a folder out of every place the session reaches.
  const pkgs = mkdtempSync(join(dir, "pkgs-"));
  writeFileSync(join(pkgs, "v"), "ok\n");
  const { top, session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": '[ "$(cat node_modules/v)" = ok ] || { echo "error: no packages"; exit 1; }\n' }, { inputs: ["node_modules"] });
  symlinkSync(pkgs, join(top, "node_modules"));
  gate.setPerm(session.id, { mode: "full-auto", sandbox: "workspace-write" });
  write("lib.sh", "x=2\n");
  step(session);
  await idle(session.id, 60_000);
  expect(ofSession(session.id).filter((r) => r.by === "beside").map((r) => r.result)).toEqual(["pass"]);
});

test("a run Keel made beside an agent is never what says a check is red on the base too", async () => {
  const { top, session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": "exit 0\n" });
  const r = repoOf(top)!;
  const base = (await treeOf(r))!;
  const row = (by: string, tree: string, result: "pass" | "fail") => record({ name: "unit", command: "sh t.sh ./lib.test.sh", dir: ".", repo: r.scope, tree, head: base.head, session_id: session.id, call_id: null, by, result, exit: result === "pass" ? 0 : 1, pass: null, fail: null, started: Date.now() - 10, ended: Date.now(), log: null, from_run: null, inputs: null, top: r.top } as any)!;
  // Keel's own run on the base's tree was red (its copy or its sandbox, not the base).
  row("beside", base.tree!, "fail");
  write("lib.sh", "x=2\n");
  const mine = row("session", (await treeOf(r))!.tree!, "fail");
  expect(await baseFor(mine, r)).not.toContain("red on");
  // The session's own run on the base is evidence.
  row("session", base.tree!, "fail");
  expect(await baseFor(mine, r)).toContain("red on");
  expect(keyOf(".", "sh t.sh ./lib.test.sh")).toBeTruthy();
});

// An agent's worktree of a repository whose main checkout holds the installed packages (the agent's has none: its
// folder is unlinked, as agents do), the check reading a file the packages hold.
function worktreeRepo(testText: string) {
  const main = mkdtempSync(join(dir, "main-"));
  const g = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd });
  g(main, "init", "-q", "-b", "main");
  mkdirSync(join(main, ".keel"));
  writeFileSync(join(main, ".keel", "checks.json"), JSON.stringify({ checks: { unit: { run: "sh t.sh", args: true, tests: ["**/*.test.sh"], beside: true, inputs: ["node_modules"] } } }));
  writeFileSync(join(main, "t.sh"), 'f=0; for t in "$@"; do sh "$t" || f=1; done; exit $f\n');
  writeFileSync(join(main, "package.json"), JSON.stringify({ devDependencies: { pkg: "1.0.0" } }));
  writeFileSync(join(main, "bun.lock"), `lock ${main}\n`);
  writeFileSync(join(main, ".gitignore"), "node_modules\n");
  writeFileSync(join(main, "lib.sh"), "x=1\n");
  writeFileSync(join(main, "lib.test.sh"), testText);
  g(main, "add", "-A");
  g(main, "commit", "-qm", "first");
  mkdirSync(join(main, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(main, "node_modules", "pkg", "ok"), "yes\n");
  const wt = join(dir, `wt-${scratchName(main)}`);
  g(main, "worktree", "add", "-q", "-b", "agent", wt);
  const parent = store.createSession({ model: "m:x", workspace: main, title: "parent" });
  const made = store.createSession({ model: "m:x", workspace: wt, title: "agent" });
  store.db.query("UPDATE sessions SET parent_id = ? WHERE id = ?").run(parent.id, made.id);
  const session = store.session(made.id)!;
  gate.setPerm(session.id, { mode: "full-auto", sandbox: "off" });
  state.set(session.id, "working");
  return { session, write: (f: string, text: string) => writeFileSync(join(wt, f), text), has: existsSync(join(wt, "node_modules")) };
}

test("a worktree with no installed packages is checked with the base's, and a check that needs them passes", async () => {
  const { session, write, has } = worktreeRepo('[ "$(cat node_modules/pkg/ok)" = yes ] || { echo "error: no packages"; exit 1; }\n');
  expect(has).toBe(false);
  toAgent.length = toParent.length = 0;
  write("lib.sh", "x=2\n");
  step(session);
  await idle(session.id);
  expect(ofSession(session.id).filter((r) => r.by === "beside").map((r) => r.result)).toEqual(["pass"]);
  expect(toAgent).toHaveLength(0);
});

test("a check that could not start for want of a package is the setup's: said once on the agent's timeline, never its red", async () => {
  const { session, write } = worktreeRepo("echo \"error: Cannot find module 'gone-package' from '/s/lib.ts'\"; exit 1\n");
  toAgent.length = toParent.length = 0;
  for (const x of ["2", "3"]) { write("lib.sh", `x=${x}\n`); step(session); await idle(session.id); }
  state.set(session.id, "ended");
  write("lib.sh", "x=4\n");
  step(session, true);
  await idle(session.id);
  expect(toAgent).toHaveLength(0);
  expect(toParent).toHaveLength(0);
  const rows = ofSession(session.id).filter((r) => r.by === "beside");
  expect(rows.map((r) => r.result)).toEqual(["stopped"]);
  const note = store.db.query<{ note: string }, [number]>("SELECT note FROM check_runs WHERE id = ?").get(rows[0]!.id)!.note;
  expect(note).toContain("Cannot find module 'gone-package'");
});

test("a run that waited for a heavy slot while the agent changed its files gives the slot back, and the newer files are checked in its place", async () => {
  const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": ". ./lib.sh; exit 0\n" });
  const was = heavyConfig();
  expect(patchSettings({ heavy: { patterns: [{ pattern: "t\\.sh", cores: 1, memory_mb: 0 }], slots: 1 } }).ok).toBe(true);
  // Another session's command of the pattern holds the only slot.
  const holder = pool.count({ session: "other", command: "sh t.sh hold" })!;
  const cancel = new AbortController();
  let blocker: Slot | "aborted" | undefined;
  const waitForSlotRequest = async () => {
    for (const end = Date.now() + 10_000; !pool.waits(session.id); await Bun.sleep(25)) if (Date.now() > end) throw new Error("the run beside never asked for a slot");
    return pool.waitingSince(session.id);
  };
  try {
    write("lib.sh", "x=2\n");
    step(session);
    const asked = await waitForSlotRequest();
    // The agent goes on while that run waits: its files now are not the ones the waiting run copied.
    write("lib.sh", "x=3\n");
    step(session);
    // The next check takes the slot the stale run gives back, keeping the replacement in line
    // long enough to read its place.
    const next = pool.take({ session: "next", who: "beside", command: "sh t.sh next", signal: cancel.signal });
    holder.release();
    blocker = await next;
    expect(blocker).toBeObject();
    expect(await waitForSlotRequest()).toBe(asked);
  } finally {
    cancel.abort();
    if (blocker && blocker !== "aborted") blocker.release();
    holder.release();
    try { await idle(session.id); }
    finally { patchSettings({ heavy: { patterns: was.patterns, slots: was.slots } }); }
  }
  // One run, on the files as they are now: the one that waited ran nothing.
  const rows = ofSession(session.id).filter((r) => r.by === "beside");
  expect(rows).toHaveLength(1);
  const look = await treeOf(repoOf(session.workspace)!);
  expect(rows[0]!.tree).toBe(look!.tree!);
});

test("a red of a tree the agent was already told of (its key is taken) is not told again, and is no failure", async () => {
  const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": '. ./lib.sh; [ "$x" = 1 ] || { echo "error: x is $x"; exit 1; }\n' });
  toAgent.length = toParent.length = captured.length = 0;
  told.add(session.id);
  try {
    write("lib.sh", "x=2\n");
    step(session);
    await idle(session.id);
    expect(ran(session.id)).toHaveLength(1);
    expect(captured).toEqual([]);
    expect(toAgent).toEqual([]);
    expect(toParent).toEqual([]);
  } finally { told.delete(session.id); }
});

test("a check on the owner's host whose link breaks midway did not run: no red is recorded or told", async () => {
  // Stand-ins: the host has room, takes the copy, and runs the check here. `link` is what the ssh of the check does.
  const bin = join(dir, "host-bin"), link = join(dir, "link");
  mkdirSync(bin);
  writeFileSync(join(bin, "rsync"), "#!/bin/bash\nexit 0\n");
  writeFileSync(join(bin, "ssh"), `#!/bin/bash\ncase "\${!#}" in *loadavg*) printf '0.00 0 0\\n64\\n'; exit 0 ;; esac\n[ "$(cat ${link})" = broken ] && { echo "running the tests"; exit 255; }\ncd ${dir} && mkdir -p host && cd host && HOME=$PWD exec bash -c "$(sed 's/^cd [^ ]*/cd ./' <<< "\${!#}")"\n`);
  for (const f of ["rsync", "ssh"]) chmodSync(join(bin, f), 0o755);
  ownEnv({ PATH: `${bin}:${process.env.PATH}` });
  mkdirSync(join(dir, "host"));
  writeFileSync(join(dir, "host", "t.sh"), "echo 'error: the check failed'; exit 3\n");
  const was = heavyConfig();
  expect(patchSettings({ heavy: { patterns: [{ pattern: "t\\.sh", cores: 1, memory_mb: 0 }], slots: 1 }, checks: { beside: { host: "stubhost" } } } as any).ok).toBe(true);
  const holder = pool.count({ session: "other", command: "sh t.sh hold" })!; // no room here: the check goes to the host
  try {
    for (const how of ["broken", "whole"]) {
      writeFileSync(link, how);
      const { session, write } = repo({ "lib.sh": "x=1\n", "lib.test.sh": ". ./lib.sh; exit 0\n" });
      toAgent.length = toParent.length = 0;
      write("lib.sh", "x=2\n");
      step(session);
      await idle(session.id);
      const rows = ofSession(session.id).filter((r) => r.by === "beside").map((r) => [r.result, r.exit]);
      expect([how, rows, toAgent.length + toParent.length]).toEqual(how === "broken" ? [how, [], 0] : [how, [["fail", 3]], 1]);
      if (how === "whole") expect(toAgent[0]!.text).not.toContain("@@keel-beside");
    }
  } finally {
    holder.release();
    patchSettings({ heavy: { patterns: was.patterns, slots: was.slots }, checks: { beside: { host: null } } } as any);
  }
});
