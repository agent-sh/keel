// The model's waits, agents and notices run with no card (they act only on what Keel keeps for the session),
// so what each refuses is the whole of its permission.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { Gate } from "../safety/gate.ts";
import { sandboxStatus } from "../safety/sandbox.ts";
import { hasCallEnv, setCallEnv } from "../tools/jobs.ts";
import { setDeps } from "./core.ts";
import * as activity from "./activity.ts";
import * as loops from "./loops.ts";
import * as waits from "./waits.ts";
import { automationTools, bindWait, portNext } from "./tools.ts";

const store = new Store(mkdtempSync(join(tmpdir(), "keel-auto-")));
// The fleet's column, before the first read of a session (a read prepared before it would not see it).
if (!store.columnExists("sessions", "machine")) store.migrate("ALTER TABLE sessions ADD COLUMN machine TEXT");
const engine = { isRunning: () => false, isDraining: () => false, send: (id: string, text: string, o: any) => ({ event: store.append(id, "user", { text, ...o?.meta }) }) };
setDeps({ store, bus: new Bus(), errors: { capture() {} }, engine, providers: { current: () => [] } } as any);
loops.migrate();
waits.migrate();
activity.migrate();
const s = store.createSession({ model: "m", workspace: "/", title: "t" });
const ctx = { sessionId: s.id, cwd: "/", signal: new AbortController().signal, spillDir: "/", seen: new Map() };
const tool = (name: string) => automationTools.find((t) => t.name === name)!;
const text = (o: { content: unknown }) => String(o.content);

test("an http wait follows web fetch's address rules", async () => {
  const r = await tool("WaitFor").run({ kind: "http", url: "http://127.0.0.1:3000/health" }, ctx);
  expect(r.is_error).toBe(true);
  expect(text(r)).toContain("no process of this session listens on 3000 yet");
  const priv = await tool("WaitFor").run({ kind: "http", url: "http://10.0.0.5:3000/health" }, ctx);
  expect(text(priv)).toContain("local or private address");
});

test("a wait on a background command's output file that no command of the session has is refused", async () => {
  const spill = mkdtempSync(join(tmpdir(), "keel-spill-"));
  const own = { ...ctx, spillDir: spill };
  const r = await tool("WaitFor").run({ kind: "file", path: join(spill, "jobs", "b1made-up.log"), contains: "done" }, own);
  expect(r.is_error).toBe(true);
  expect(text(r)).toContain("wakes this session by itself when it ends: it needs no wait");
  expect(text(r)).toContain('plus ".exit"');
  mkdirSync(join(spill, "jobs"));
  writeFileSync(join(spill, "jobs", "b1real.log"), "");
  const real = await tool("WaitFor").run({ kind: "log", path: join(spill, "jobs", "b1real.log"), match: "^done" }, own);
  expect(real.is_error).toBeFalsy();
  // The exit file of a command that runs: written when it ends, so the wait is the wake for its end.
  const exit = await tool("WaitFor").run({ kind: "file", path: join(spill, "jobs", "b1real.log.exit") }, own);
  expect(exit.is_error).toBeFalsy();
  const noExit = await tool("WaitFor").run({ kind: "file", path: join(spill, "jobs", "b1made-up.log.exit") }, own);
  expect(noExit.is_error).toBe(true);
  const elsewhere = await tool("WaitFor").run({ kind: "file", path: join(spill, "later.log") }, own);
  expect(elsewhere.is_error).toBeFalsy();
  for (const w of waits.list(s.id)) waits.cancel(w.id, s.id);
});

test("the same wait asked again before it fired is the one already set, with the later deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-twin-"));
  const log = join(dir, "rv.log");
  writeFileSync(log, "");
  const first = await tool("WaitFor").run({ kind: "log", path: log, match: "Summary:", timeout_seconds: 600 }, ctx);
  const again = await tool("WaitFor").run({ kind: "log", path: log, match: "Summary:", timeout_seconds: 1800 }, ctx);
  const active = waits.list(s.id, 0).filter((w) => w.status === "active");
  expect(active.length).toBe(1);
  expect(text(again)).toContain(`wait ${active[0]!.id}`);
  expect(text(again)).toContain("no second one was set");
  expect(text(first)).toContain(active[0]!.id);
  expect(active[0]!.deadline - Date.now()).toBeGreaterThan(1700_000);
  // Another condition, or a timer, is a wait of its own.
  await tool("WaitFor").run({ kind: "log", path: log, match: "FAILED" }, ctx);
  await tool("WaitFor").run({ kind: "timer", seconds: 60 }, ctx);
  await tool("WaitFor").run({ kind: "timer", seconds: 60 }, ctx);
  expect(waits.list(s.id, 0).filter((w) => w.status === "active").length).toBe(4);
  for (const w of waits.list(s.id)) waits.cancel(w.id, s.id);
});

// A session whose commands run on another machine: its jobs and their exit files are there, and a wait
// here checks this disk. It is not told to wait on an exit file, nor refused by what this disk lacks.
test("a session on another machine is not told to wait for a file of its machine here", async () => {
  const far = store.createSession({ model: "m", workspace: "/", title: "far" });
  store.db.run("UPDATE sessions SET machine = 'm2' WHERE id = ?", [far.id]);
  const spill = mkdtempSync(join(tmpdir(), "keel-spill-"));
  const own = { ...ctx, sessionId: far.id, spillDir: spill };
  const r = await tool("WaitFor").run({ kind: "process", pid: 0 }, own);
  expect(r.is_error).toBe(true);
  expect(text(r)).toContain("does not wake it when it ends");
  expect(text(r)).toContain("runs on the session's machine, whose files and processes a wait here does not see: wait there with a command in the shell tool");
  expect(text(r)).not.toContain(".exit");
  const near = await tool("WaitFor").run({ kind: "process", pid: 0 }, ctx);
  expect(text(near)).toContain("wakes this session by itself when it ends");
  expect(text(near)).toContain('plus ".exit"');
  // A file wait of such a session is refused for where its files are, not as a command it does not have.
  const there = await tool("WaitFor").run({ kind: "file", path: join(spill, "jobs", "b1there.log.exit") }, own);
  expect(text(there)).not.toContain("output file of no background command");
  for (const w of waits.list(far.id)) waits.cancel(w.id, far.id);
});

// Models sent pid 0 or 1 with a few seconds' timeout as a pause, and their own command's log path
// with no pid: the wait they meant is set, and the result says so.
test("a process wait with no process to wait on is set as the wait the call meant", async () => {
  const spill = mkdtempSync(join(tmpdir(), "keel-spill-"));
  const own = { ...ctx, spillDir: spill };
  const pause = await tool("WaitFor").run({ kind: "process", pid: 1, timeout_seconds: 5, note: "noop" }, own);
  expect(pause.is_error).toBeFalsy();
  expect(text(pause)).toContain("Scheduled timer wait");
  expect(text(pause)).toContain('pid 1 is no process: set a pause of 5 s instead. For a pause, use kind "timer" with seconds.');
  mkdirSync(join(spill, "jobs"));
  const log = join(spill, "jobs", "b1run.log");
  writeFileSync(log, "");
  const path = await tool("WaitFor").run({ kind: "process", path: log, timeout_seconds: 1800, note: "remote run" }, own);
  expect(path.is_error).toBeFalsy();
  expect(text(path)).toContain("Scheduled file wait");
  expect(text(path)).toContain("waited for the end of your background command b1run (its exit file) instead");
  expect(waits.list(s.id).some((w) => w.kind === "file" && (w.spec as any).path === `${log}.exit`)).toBe(true);
  // What names nothing to reframe stays a refusal that says what to use.
  const other = await tool("WaitFor").run({ kind: "process", path: join(spill, "out.txt") }, own);
  expect(other.is_error).toBe(true);
  expect(text(other)).toContain('To wait for that file, use kind "file"');
  const none = await tool("WaitFor").run({ kind: "process", pid: 0 }, own);
  expect(none.is_error).toBe(true);
  for (const w of waits.list(s.id)) waits.cancel(w.id, s.id);
});

// A pid with a kind that takes none is ignored.
test("a pid given with another kind is ignored", async () => {
  const r = await tool("WaitFor").run({ kind: "timer", seconds: 30, pid: 1 }, ctx);
  expect(r.is_error).toBeFalsy();
  expect(text(r)).toContain("Scheduled timer wait");
  for (const w of waits.list(s.id)) waits.cancel(w.id, s.id);
});

// A loopback http wait is answered with the exact other way, per family.
test("a local http wait names the monitor call that does it", async () => {
  const r = await tool("WaitFor").run({ kind: "http", url: "http://127.0.0.1:48555/api/health" }, ctx);
  expect(r.is_error).toBe(true);
  expect(text(r)).toContain("no process of this session listens on 48555 yet: start the server, then wait, or use Monitor with curl");
  expect(text(r)).toContain('command: "until curl -fsS -o /dev/null http://127.0.0.1:48555/api/health;');
  const other = await tool("wait_for").run({ kind: "http", url: "http://10.0.0.5/x" }, ctx);
  expect(text(other)).toContain("monitor (command:");
});

// The refusal says the exact next call: start the server when none runs, else wait on its log for the line that says it is up.
test("a wait on a port nothing listens on says the next call", async () => {
  const none = await tool("WaitFor").run({ kind: "http", url: "http://127.0.0.1:48556/api/health" }, ctx);
  expect(text(none)).toContain('No background command of this session is running. Start the server with the shell tool\'s run_in_background');
  expect(text(none)).toContain('WaitFor with kind "http" and url http://127.0.0.1:48556/api/health');
  const url = "http://127.0.0.1:3000/x";
  const up = portNext("wait_for", url, [{ id: "b7", log: "/s/jobs/b7.log" }], [5173, 3000]);
  expect(up).toContain("Your background command b7 is running and its processes listen on 5173: is that the port you meant?");
  expect(up).toContain('wait_for with kind "log", path "/s/jobs/b7.log", match "listening|ready|started|up"');
  expect(portNext("WaitFor", url, [{ id: "b7", log: "/s/jobs/b7.log" }], [])).toContain("nothing of it listens yet");
});

// A server the session started is its own: a port its process listens on. A port a command only names is not.
test("an http wait on a loopback port a process of the session listens on is set", async () => {
  const { startJob, stopJob } = await import("../tools/jobs.ts");
  const dir = mkdtempSync(join(tmpdir(), "keel-job-"));
  const port = 48777;
  const job = startJob({ sessionId: s.id, command: `exec bun -e 'Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch: () => new Response("ok") }); setInterval(() => {}, 1000)' # ${port + 1}`, cwd: dir, logDir: join(dir, "jobs"), background: true });
  const was = { ...bindWait };
  Object.assign(bindWait, { young: 300 });
  try {
    const refused = await tool("WaitFor").run({ kind: "http", url: `http://127.0.0.1:${port + 1}/health` }, ctx);
    expect(refused.is_error).toBe(true);
    expect(text(refused)).toContain(`no process of this session listens on ${port + 1} yet`);
    let ok: any;
    for (let i = 0; i < 100; i++) {
      ok = await tool("WaitFor").run({ kind: "http", url: `http://127.0.0.1:${port}/health` }, ctx);
      if (!ok.is_error) break;
      await Bun.sleep(100);
    }
    expect(ok.is_error).toBeFalsy();
    expect(text(ok)).toContain("Scheduled http wait");
  } finally {
    Object.assign(bindWait, was);
    await stopJob(job);
    for (const w of waits.list(s.id)) waits.cancel(w.id, s.id);
  }
});

// A dev server started seconds ago has not bound its port when the wait is asked for.
test("an http wait waits for a server the session just started to bind its port, and is refused at once when none was started", async () => {
  const { startJob, stopJob } = await import("../tools/jobs.ts");
  const dir = mkdtempSync(join(tmpdir(), "keel-job-"));
  const port = 48781;
  const was = { ...bindWait };
  Object.assign(bindWait, { every: 50, marks: 200 });
  const job = startJob({ sessionId: s.id, command: `sleep 1; exec bun -e 'Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch: () => new Response("ok") }); setInterval(() => {}, 1000)'`, cwd: dir, logDir: join(dir, "jobs"), background: true });
  try {
    const ok = await tool("WaitFor").run({ kind: "http", url: `http://127.0.0.1:${port}/health` }, ctx);
    expect(ok.is_error).toBeFalsy();
    expect(text(ok)).toContain("Scheduled http wait");
    // A port the new command never binds is refused when the time is up.
    Object.assign(bindWait, { young: Date.now() - job.started + 300 });
    const refused = await tool("WaitFor").run({ kind: "http", url: `http://127.0.0.1:${port + 1}/health` }, ctx);
    expect(text(refused)).toContain(`no process of this session listens on ${port + 1} yet`);
    // A command that started long ago is not waited for.
    Object.assign(bindWait, { young: -1 });
    const t = Date.now();
    expect((await tool("WaitFor").run({ kind: "http", url: `http://127.0.0.1:${port + 2}/health` }, ctx)).is_error).toBe(true);
    expect(Date.now() - t).toBeLessThan(1000);
  } finally {
    Object.assign(bindWait, was);
    await stopJob(job);
    for (const w of waits.list(s.id)) waits.cancel(w.id, s.id);
  }
});

// The ways a server is started that left the wait refused at once: behind a gate that takes a while, after a build,
// and detached from the command's own group and session (setsid nohup, which the shell's end leaves behind).
// Reserve an OS-assigned port in the process that will serve it. Picking a free
// port and releasing it before the gate let another process take it; then
// the wait could stay for the whole minute on another fixture's live job.
const SERVER = `
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import TCPServer
from sys import argv
from time import monotonic, sleep

class OK(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()

with TCPServer(("127.0.0.1", 0), OK, bind_and_activate=False) as server:
    server.server_bind()
    Path("port.new").write_text(str(server.server_address[1]))
    Path("port.new").rename("port")
    until = monotonic() + 20
    while not Path("go").exists():
        if monotonic() >= until:
            raise TimeoutError("the test did not ask the server to listen")
        sleep(0.025)
    sleep(float(argv[1]))
    server.server_activate()
    server.timeout = 0.25
    until = monotonic() + 60
    while monotonic() < until:
        server.handle_request()
`;
async function startedLike(name: string, command: string, gap = 0) {
  const { startJob, stopJob } = await import("../tools/jobs.ts");
  const dir = mkdtempSync(join(tmpdir(), "keel-form-"));
  writeFileSync(join(dir, "server.py"), SERVER);
  const { id } = store.createSession({ model: "m", workspace: dir, title: name });
  const job = startJob({ sessionId: id, command, cwd: dir, logDir: join(dir, "jobs"), background: true });
  try {
    let port = "";
    for (const until = performance.now() + 10_000; !port && performance.now() < until;) {
      port = await Bun.file(join(dir, "port")).text().catch(() => "");
      if (!port) await Bun.sleep(25);
    }
    if (!port) throw new Error(`${name}: the server did not reserve a port: ${await Bun.file(job.log).text().catch(() => "")}`);
    if (gap) await Bun.sleep(gap);
    const waiting = tool("WaitFor").run({ kind: "http", url: `http://127.0.0.1:${port}/health` }, { ...ctx, sessionId: id });
    writeFileSync(join(dir, "go"), "");
    expect(text(await waiting), name).toContain("Scheduled http wait");
  } finally {
    await stopJob(job);
    for (const w of waits.list(id)) waits.cancel(w.id, id);
  }
}
const waitFixture = process.platform === "linux" && Bun.which("python3") && Bun.which("setsid") && Bun.which("nohup");
test.skipIf(!waitFixture)(`an http wait waits while a command the session started in the last minute still runs, whatever its start form${waitFixture ? "" : " (needs Linux /proc, python3, setsid and nohup)"}`, async () => {
  // Side by side: each form waits on its own port for its own server to bind, so the test takes as long as the
  // slowest form (the gate), not the sum of them, and a loaded machine stretches one wait, not four in a row.
  const forms = await Promise.allSettled([
    // A gate (waitfor --capacity) or a build that holds the server back for longer than the old ten seconds.
    startedLike("gated", "exec python3 server.py 13"),
    // Asked for after a while, with the server still to come.
    startedLike("later", "exec python3 server.py 1.5", 1500),
    // Detached: the shell ends at once and the server, in a session of its own, keeps running.
    startedLike("setsid", "setsid nohup python3 server.py 0 &"),
    startedLike("gated setsid", "setsid nohup python3 server.py 2 &"),
  ]);
  const failed = forms.flatMap((f) => f.status === "rejected" ? [f.reason] : []);
  if (failed.length) throw new AggregateError(failed, "HTTP wait fixtures failed");
}, 60_000);

test("CronDelete deletes the model's own scheduled tasks, not the owner's", async () => {
  const mine = loops.create({ session_id: s.id, schedule: "10m", prompt: "check", created_by: "model" }).loop;
  const owners = loops.create({ session_id: s.id, schedule: "10m", prompt: "report", created_by: "owner" }).loop;
  expect((await tool("CronDelete").run({ id: owners.id }, ctx)).is_error).toBe(true);
  expect(loops.get(owners.id)).toBeTruthy();
  expect((await tool("CronDelete").run({ id: mine.id }, ctx)).is_error).toBeFalsy();
});

test("CronCreate offers no gate, and a gate sent anyway is refused with the owner's way, the loop not made", async () => {
  expect(JSON.stringify(tool("CronCreate").input_schema)).not.toContain("gate");
  const n = loops.list().length;
  const r = await tool("CronCreate").run({ cron: "10m", prompt: "check", gate: "git status" }, ctx);
  expect(r.is_error).toBe(true);
  expect(text(r)).toContain("A check command for a loop is set by the owner, in the Loops panel; this loop runs its prompt each time.");
  expect(loops.list()).toHaveLength(n);
  expect((await tool("CronCreate").run({ cron: "10m", prompt: "check" }, ctx)).is_error).toBeFalsy();
});

ownEnv({ ANTHROPIC_API_KEY: "planted-value" });
// A monitor of `command` as the Monitor tool starts it, once it ended: what it delivered or said at its end.
async function monitored(command: string, more: Record<string, unknown> = {}) {
  const r = await tool("Monitor").run({ command }, { ...ctx, ...more } as typeof ctx);
  expect(r.is_error).toBeFalsy();
  const id = /Monitor (\S+) started/.exec(text(r))![1]!;
  for (let i = 0; i < 250 && waits.get(id)!.status === "active"; i++) await Bun.sleep(20);
  return waits.get(id)!;
}

test("a monitor's command gets the environment of a session's command, with no provider key", async () => {
  const w = await monitored('echo "key=[$ANTHROPIC_API_KEY] session=$KEEL_SESSION"');
  expect(w.tail).toEqual([`key=[] session=${s.id}`]);
});

test("a monitor's command runs in the confinement its call was let through with, with the variables set for the call", async () => {
  const wrapped: string[][] = [];
  setCallEnv(s.id, "call-mon", { FOR_CALL: "guard" });
  const w = await monitored('echo "$WRAPPED $FOR_CALL"', { callId: "call-mon", wrapSpawn: (argv: string[]) => (wrapped.push(argv), ["env", "WRAPPED=1", ...argv]) });
  expect(wrapped).toEqual([["bash", "-c", 'echo "$WRAPPED $FOR_CALL"']]);
  expect(w.tail).toEqual(["1 guard"]);
  expect(hasCallEnv(s.id, "call-mon")).toBe(false);
});

test.skipIf(!sandboxStatus().available)("the gate's sandbox holds a monitor's command to the session's folder (needs a sandbox)", async () => {
  const g = new Gate(store, new Bus(), () => true);
  const workspace = tempTree("keel-mon-"), outside = join(tempTree("keel-mon-out-"), "wrote");
  const own = store.createSession({ model: "m", workspace, title: "t" });
  g.setPerm(own.id, { mode: "auto-edits", sandbox: "workspace-write", network: false });
  const mine = { ...ctx, sessionId: own.id, cwd: workspace, spillDir: join(workspace, "spill") };
  const command = `echo in > inside; echo out > ${outside}; true`;
  const r = await g.beforeTool(own, { id: "c1", tool: tool("Monitor"), input: { command }, ctx: mine } as any);
  expect(typeof (r as any)?.ctx?.wrapSpawn).toBe("function");
  await monitored(command, { ...mine, ...(r as any).ctx });
  expect(existsSync(join(workspace, "inside"))).toBe(true);
  expect(existsSync(outside)).toBe(false);
  // Cancelled, it stops with everything in its sandbox.
  const beat = "while :; do date +%N > beat; sleep 0.1; done";
  const again = await g.beforeTool(own, { id: "c2", tool: tool("Monitor"), input: { command: beat }, ctx: mine } as any);
  await tool("Monitor").run({ command: beat }, { ...mine, ...(again as any).ctx });
  const read = () => (existsSync(join(workspace, "beat")) ? readFileSync(join(workspace, "beat"), "utf8") : "");
  for (let i = 0; i < 250 && !read(); i++) await Bun.sleep(20);
  for (const w of waits.list(own.id, 0)) waits.cancel(w.id, own.id);
  await Bun.sleep(300);
  const last = read();
  await Bun.sleep(400);
  expect(last).not.toBe("");
  expect(read()).toBe(last);
});
