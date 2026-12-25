// A loop's runs across a daemon restart, with a stand-in engine and a clock
// the test sets: a turn cut at a chosen point and a restart on the same state
// folder cannot be made to happen on cue from the page.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { getConcealer, setConcealer } from "../core/conceal.ts";
import { Store } from "../core/store.ts";
import { alertHook, deliver, flush, isPending, lostAtExit, SEND_AGAIN, setDeps } from "./core.ts";
import * as pace from "./pace.ts";
import * as activity from "./activity.ts";
import * as loops from "./loops.ts";

let store!: Store;
const running = new Set<string>();
const sent: { id: string; text: string }[] = [];
const engine = {
  isRunning: (id: string) => running.has(id),
  send: (id: string, text: string, o: any) => {
    sent.push({ id, text });
    running.add(id);
    return { event: store.append(id, "user", { text, ...o?.meta }) };
  },
};
// A daemon on a state folder; called again on the same folder, the daemon after a restart.
function boot(dir: string) {
  running.clear();
  store = new Store(dir);
  setDeps({ store, bus: new Bus(), errors: { capture() {} }, engine, providers: { current: () => [] } } as any);
  activity.migrate();
  loops.migrate();
}
const fresh = () => boot(mkdtempSync(join(tmpdir(), "keel-loops-")));
const restart = () => { const dir = store.stateDir; store.db.close(); boot(dir); loops.recover(); };
const session = () => store.createSession({ model: "m", workspace: "/", title: "t" });
const usage = (n: number) => ({ input: n, output: 0, cache_read: 0, cache_write: 0 });
const step = (id: string, tokens: number) => {
  store.append(id, "turn_start", {});
  store.append(id, "assistant", { blocks: [{ type: "text", text: "working" }], usage: usage(tokens) });
};
// The turn ends by itself: the engine's end, then the turn-end hook.
const end = (id: string, reason = "end_turn") => {
  store.append(id, "turn_end", { reason });
  running.delete(id);
  loops.onTurnEnd(id, reason);
  flush(id);
};
// What the engine's recovery does with a cut turn it continues.
const continued = (id: string, crashed: boolean) => {
  if (crashed) store.append(id, "turn_end", { reason: "restart", crashed: true });
  store.append(id, "user", { text: "[harness] The daemon restarted during your previous turn. Continue where it left off.", origin: "restart" });
  running.add(id);
  step(id, 7);
  end(id);
};
const started = (loopId: string) => loops.runs(loopId).filter((r) => r.started_ms);
const skipped = (loopId: string) => loops.runs(loopId).filter((r) => r.skip_reason).map((r) => r.skip_reason);
const at = (ms: number) => setSystemTime(new Date(ms));
afterEach(() => { setSystemTime(); sent.length = 0; });

test("recovery reconciles archive and restore without replaying archived slots or resuming a manual pause", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  const { loop: off } = loops.create({ session_id: s.id, schedule: "1m", prompt: "already paused" });
  const { loop: expires } = loops.create({ session_id: s.id, schedule: "1m", until_ms: loop.next_ms! + 1, prompt: "expires while archived" });
  loops.update(off.id, { enabled: false });
  store.updateSession(s.id, { archived: true });
  at(loop.next_ms!);
  restart();
  loops.tick();
  at(loop.next_ms! + 60_000);
  loops.tick();

  expect(skipped(loop.id)).toEqual([]);
  expect(sent).toHaveLength(0);
  expect(loops.get(loop.id)).toMatchObject({ enabled: false, next_ms: null, disabled_reason: "paused because the session was archived" });
  expect(loops.get(off.id)).toMatchObject({ enabled: false, disabled_reason: "paused" });

  // Restore stored just before a crash, without its session frame.
  store.updateSession(s.id, { archived: false });
  restart();
  loops.tick();
  expect(sent).toHaveLength(0);
  expect(loops.get(loop.id)).toMatchObject({ enabled: true, next_ms: Date.now() + 60_000, disabled_reason: null });
  expect(loops.get(off.id)).toMatchObject({ enabled: false, disabled_reason: "paused" });
  expect(loops.get(expires.id)).toMatchObject({ enabled: false, disabled_reason: "expired" });
});

for (const how of ["a graceful stop", "a crash"] as const) {
  test(`a loop run cut by ${how} closes once as ok when the engine continues its turn`, () => {
    fresh();
    const s = session();
    const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
    loops.runNow(loop.id);
    step(s.id, 5);
    if (how === "a graceful stop") {
      // The turn is parked: its end is stored and the turn-end hook runs with "restart".
      store.append(s.id, "turn_end", { reason: "restart" });
      loops.onTurnEnd(s.id, "restart");
    } else store.db.run("UPDATE sessions SET phase = 'working' WHERE id = ?", [s.id]);
    restart();
    expect(started(loop.id)).toMatchObject([{ ended_ms: null, outcome: null }]);
    expect(loops.get(loop.id)).toMatchObject({ fails: 0, runs: 1, last_status: "running" });

    // Its next time comes before the engine has continued the turn: no second run starts.
    at(loops.get(loop.id)!.next_ms! + 1000);
    loops.tick();
    expect(sent).toHaveLength(1);
    expect(skipped(loop.id)).toEqual(["the previous run was still going"]);

    continued(s.id, how === "a crash");
    expect(started(loop.id)).toMatchObject([{ outcome: "ok", ok: true, detail: "end_turn", usage: { calls: 2, input: 12 }, note: expect.stringContaining("Resumed after a daemon restart.") }]);
    expect(loops.get(loop.id)).toMatchObject({ fails: 0, runs: 1, last_status: "ok", enabled: true });
  });
}

test("a cut loop turn the engine holds closes its run with the reason, and no other run starts before that", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  const other = loops.create({ session_id: s.id, schedule: "1m", prompt: "tock" }).loop;
  loops.runNow(loop.id);
  step(s.id, 5);
  store.append(s.id, "turn_end", { reason: "restart" });
  loops.onTurnEnd(s.id, "restart");
  restart();

  // Both loops come due while the cut turn waits for the engine: neither starts a turn over it.
  at(Math.max(loops.get(loop.id)!.next_ms!, loops.get(other.id)!.next_ms!) + 1000);
  loops.tick();
  expect(sent).toHaveLength(1);
  expect(started(other.id)).toHaveLength(0);

  const why = "This turn was continued after a daemon restart 3 times in a row, so it was not continued again.";
  store.append(s.id, "note", { kind: "restart", text: why });
  loops.onCutTurnHeld(s.id, why);
  expect(started(loop.id)).toMatchObject([{ outcome: "incomplete", ok: false, detail: why }]);
  expect(loops.get(loop.id)).toMatchObject({ fails: 1, last_status: "incomplete" });
  // The session is free now: the prompt that waited goes, as one new run.
  expect(sent.map((x) => x.text)).toEqual(["tick", "tock"]);
  expect(started(other.id)).toMatchObject([{ ended_ms: null }]);
});

test("a run whose turn had ended when the daemon went down is settled with how it ended", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  loops.runNow(loop.id);
  step(s.id, 5);
  store.append(s.id, "turn_end", { reason: "end_turn" }); // the daemon stops before the turn-end hook runs
  restart();
  expect(started(loop.id)).toMatchObject([{ outcome: "ok", detail: "end_turn" }]);
  expect(loops.get(loop.id)).toMatchObject({ fails: 0, last_status: "ok" });
});

test("a parked turn the engine neither continues nor holds is not waited for past the engine's time to decide", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  const other = loops.create({ session_id: s.id, schedule: "1m", prompt: "tock" }).loop;
  loops.runNow(loop.id);
  step(s.id, 5);
  store.append(s.id, "turn_end", { reason: "restart" });
  loops.onTurnEnd(s.id, "restart");
  restart();
  const boot = Date.now();
  // While the engine may still decide: the other loop's prompt waits, the cut run stays open.
  at(boot + 61_000);
  loops.tick();
  expect(sent).toHaveLength(1);
  expect(started(loop.id)).toMatchObject([{ ended_ms: null }]);
  expect(started(other.id)).toHaveLength(0);
  // Past that time nothing was decided: the cut run closes as not finished and the prompt that waited goes.
  at(boot + 5 * 60_000 + 1000);
  loops.tick();
  expect(started(loop.id).at(-1)).toMatchObject({ outcome: "incomplete", detail: expect.stringContaining("not resumed") });
  expect(sent.map((x) => x.text)).toEqual(["tick", "tock"]);
  expect(started(other.id)).toMatchObject([{ ended_ms: null }]);
});

test("a self-paced loop whose run stays open across a restart is not armed again until that run ends", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "auto", prompt: "tick" });
  loops.tick();
  step(s.id, 5);
  store.append(s.id, "turn_end", { reason: "restart" });
  loops.onTurnEnd(s.id, "restart");
  restart();
  expect(loops.get(loop.id)!.next_ms ?? null).toBeNull();
  at(Date.now() + 61_000);
  loops.tick();
  expect(skipped(loop.id)).toEqual([]);
  continued(s.id, false);
  expect(started(loop.id)).toMatchObject([{ outcome: "ok" }]);
  expect(loops.get(loop.id)!.next_ms).toBeGreaterThan(Date.now());
});

// --- a webhook request that waits

const hook = (o: Partial<loops.CreateInput> = {}) => {
  fresh();
  const s = session();
  const { loop, hook_key } = loops.create({ session_id: s.id, schedule: "webhook", prompt: "handle it", ...o });
  return { s, loop, key: hook_key! };
};

const dropped: [string, Partial<loops.CreateInput>, (id: string, t0: number) => void, RegExp][] = [
  ["paused", {}, (id) => void loops.update(id, { enabled: false }), /paused/],
  ["expired", { until_ms: Date.now() + 60_000 }, (_id, t0) => at(t0 + 61_000), /expired/],
  ["out of runs", { max_runs: 1 }, () => {}, /had run its runs/],
];
for (const [state, input, change, reason] of dropped) {
  test(`a webhook request that waited behind a run is not run, on record, once the loop is ${state}`, () => {
    const t0 = Date.now();
    at(t0);
    const { s, loop, key } = hook(input);
    loops.webhook(key, '{"n":1}');
    step(s.id, 5);
    loops.webhook(key, '{"n":2}'); // waits behind the run
    change(loop.id, t0);
    end(s.id);
    // Later, and after a restart: still nothing.
    at(t0 + 3600_000);
    loops.tick();
    restart();
    loops.tick();
    expect(sent.map((x) => x.text)).toEqual([expect.stringContaining('n\\":1')]);
    expect(started(loop.id)).toHaveLength(1);
    expect(skipped(loop.id)).toEqual([expect.stringMatching(reason)]);
  });
}

test("a webhook request that waited survives a restart and runs once, no sooner than the minimum interval", () => {
  const t0 = Date.now();
  at(t0);
  const { s, loop, key } = hook({ min_interval_seconds: 60 });
  loops.webhook(key, '{"n":1}');
  step(s.id, 5);
  at(t0 + 5_000);
  loops.webhook(key, '{"n":2}'); // waits behind the run
  at(t0 + 8_000);
  end(s.id); // the run ended 8 s after it began: the next may start at 60 s
  expect(sent).toHaveLength(1);
  restart();
  at(t0 + 30_000);
  loops.tick();
  expect(sent).toHaveLength(1);
  at(t0 + 60_500);
  loops.tick();
  expect(sent.map((x) => x.text)).toEqual([expect.stringContaining('n\\":1'), expect.stringContaining('n\\":2')]);
  step(s.id, 5);
  end(s.id);
  // Once: later ticks and another restart start nothing more.
  at(t0 + 600_000);
  loops.tick();
  restart();
  loops.tick();
  expect(sent).toHaveLength(2);
  expect(started(loop.id)).toMatchObject([{ outcome: "ok" }, { outcome: "ok" }]);
  expect(skipped(loop.id)).toEqual([]);
  expect(loops.get(loop.id)).toMatchObject({ runs: 2, next_ms: null, enabled: true });
});

test("an edit of a webhook loop keeps the time its waiting request goes", () => {
  const t0 = Date.now();
  at(t0);
  const { s, loop, key } = hook({ min_interval_seconds: 60 });
  loops.webhook(key, '{"n":1}');
  step(s.id, 5);
  end(s.id);
  at(t0 + 5_000);
  loops.webhook(key, '{"n":2}'); // waits for the minimum interval
  expect(loops.get(loop.id)!.next_ms).toBe(t0 + 60_000);
  loops.update(loop.id, { schedule: "webhook", name: "Renamed" });
  expect(loops.get(loop.id)).toMatchObject({ name: "Renamed", next_ms: t0 + 60_000 });
  at(t0 + 60_500);
  loops.tick();
  expect(sent.map((x) => x.text)).toEqual([expect.stringContaining('n\\":1'), expect.stringContaining('n\\":2')]);
});

test("a calendar loop whose saved schedule the parser now refuses is turned off with the reason, once", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "0 9 * * *", prompt: "tick" });
  store.db.run("UPDATE loops SET schedule = '*/2/3 * * * *', next_ms = ? WHERE id = ?", [Date.now() - 1000, loop.id]);
  expect(loops.get(loop.id)!.next_runs).toEqual([]);
  const alerts: string[][] = [];
  alertHook.raise = (kind, _session, title, body) => void alerts.push([kind, title, body]);
  try {
    loops.tick();
    loops.tick();
  } finally {
    alertHook.raise = undefined;
  }
  expect(loops.get(loop.id)).toMatchObject({ enabled: false, next_ms: null, disabled_reason: expect.stringContaining("not valid") });
  expect(sent).toHaveLength(0);
  // The owner is told, once: an activity row and an alert.
  expect(alerts).toEqual([["loop_failed", expect.stringContaining("tick"), expect.stringContaining("*/2/3")]]);
  const rows = store.db.query<{ text: string }, [string]>("SELECT text FROM activity WHERE session_id = ? AND kind = 'loop'").all(s.id);
  expect(rows.map((r) => r.text)).toEqual([expect.stringContaining("turned off")]);
});

// A time that passed while nothing ticked (the daemon was down, or the
// machine slept under it) is run once when ticks come back, and the run says
// it is a catch-up: for which time, how late, and how many later times it
// stands for. The times in between start no runs of their own.
test("a time missed while the daemon was down or the machine slept runs once, marked as catch-up", () => {
  const t0 = Date.UTC(2026, 0, 5, 8, 0, 0);
  at(t0);
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1h", prompt: "tick" });
  expect(loops.get(loop.id)!.next_ms).toBe(t0 + 3_600_000);

  // Down over the 9:00, 10:00, 11:00 and 12:00 times; back at 12:10.
  at(t0 + 4 * 3_600_000 + 600_000);
  restart();
  loops.tick();
  loops.tick();
  expect(sent).toHaveLength(1);
  const [run] = started(loop.id);
  expect(run).toMatchObject({ due_ms: t0 + 3_600_000 });
  expect(run!.note).toMatch(/^Catch-up for .+, 190 min late \(.+\)\. The 3 later times it missed are not run separately\.$/);
  // An interval counts on from the run, not from the times it missed.
  const second = t0 + 5 * 3_600_000 + 600_000;
  expect(loops.get(loop.id)!.next_ms).toBe(second);
  step(s.id, 5);
  end(s.id);
  expect(activity.list({ session_id: s.id }).items.map((a) => a.text).filter((t) => t.includes("started a run"))).toEqual([expect.stringContaining("(Catch-up for")]);

  // The machine sleeps over that time only, with the daemon up: one run, and no later time to name.
  at(second + 20 * 60_000);
  loops.tick();
  expect(sent).toHaveLength(2);
  expect(started(loop.id).find((r) => r.due_ms === second)!.note).toMatch(/^Catch-up for .+, 20 min late \(.+\)\.$/);
  step(s.id, 5);
  end(s.id);

  // A run on time is no catch-up, and nothing else started meanwhile.
  const third = loops.get(loop.id)!.next_ms!;
  expect(third).toBe(second + 20 * 60_000 + 3_600_000);
  at(third + 500);
  loops.tick();
  expect(sent).toHaveLength(3);
  expect(started(loop.id).find((r) => r.due_ms === third)!.note).toBeNull();
  expect(loops.runs(loop.id)).toHaveLength(3);
  step(s.id, 5);
  end(s.id);

  // A calendar loop: every day at 9:00 UTC, missed on three days. One run for
  // the first, and the two later ones named.
  const daily = loops.create({ session_id: session().id, schedule: "0 9 * * *", tz: "UTC", prompt: "daily" }).loop;
  const first = loops.get(daily.id)!.next_ms!;
  at(first + 2 * 86_400_000 + 30 * 60_000);
  restart();
  loops.tick();
  loops.tick();
  const runs = started(daily.id);
  expect(runs).toHaveLength(1);
  expect(runs[0]!.note).toMatch(/^Catch-up for .+, 2910 min late \(.+\)\. The 2 later times it missed are not run separately\.$/);
  expect(loops.get(daily.id)!.next_ms).toBe(first + 3 * 86_400_000);
});

// --- how long a model's loop lasts, and the line that says it ended

const DAY = 86400_000;
// What the daemon says in the session's scope while the body runs.
const said = (body: () => void) => {
  const lines: string[] = [];
  const was = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try { body(); } finally { console.log = was; }
  return lines.filter((l) => l.startsWith("[loop]"));
};

test("a loop the model makes lasts 30 days, and its end is said once in the session", () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1h", prompt: "look", name: "nightly", created_by: "model" });
  expect(loop.until_ms).toBe(t0 + 30 * DAY);
  // A longer end the model asks for is cut to the 30 days; the owner's own loop keeps what it asked.
  expect(loops.create({ session_id: s.id, schedule: "1h", prompt: "x", created_by: "model", until_ms: t0 + 90 * DAY }).loop.until_ms).toBe(t0 + 30 * DAY);
  at(t0 + 29 * DAY);
  expect(said(() => loops.tick())).toEqual([]);
  at(t0 + 30 * DAY + 1000);
  const lines = said(() => { loops.tick(); loops.tick(); });
  expect(lines.filter((l) => l.includes('"nightly"'))).toEqual([expect.stringMatching(/"nightly" ended: .*30 days/)]);
  expect(loops.get(loop.id)).toMatchObject({ enabled: false, disabled_reason: "expired" });
});

test("a loop that ran its runs says so once, in the session", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick", name: "twice", max_runs: 1 });
  const lines = said(() => { loops.runNow(loop.id); step(s.id, 5); end(s.id); });
  expect(lines.filter((l) => l.includes('"twice" ended'))).toEqual([expect.stringMatching(/"twice" ended: ran its 1 run/)]);
  expect(loops.get(loop.id)).toMatchObject({ enabled: false, disabled_reason: "ran its 1 runs" });
});

// --- a gate: a command that decides whether a due run happens

const tickAt = async (ms: number) => { at(ms); loops.tick(); await loops.checksSettled(); };

test("a loop whose gate says no costs no run, no row and no message: it is counted", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "look", gate: "echo quiet; exit 1" });
  // The same loop with no gate, for the cost of an hour of it: a request a minute.
  const plain = session();
  const ungated = loops.create({ session_id: plain.id, schedule: "1m", prompt: "look" }).loop;
  for (let i = 1; i <= 60; i++) {
    await tickAt(t0 + i * 61_000);
    if (running.has(plain.id)) { step(plain.id, 5); end(plain.id); }
  }
  expect(sent.filter((m) => m.id === plain.id)).toHaveLength(60);
  expect(sent.filter((m) => m.id === s.id)).toHaveLength(0);
  expect(loops.runs(loop.id)).toHaveLength(0);
  expect(loops.get(loop.id)).toMatchObject({ checks: 60, checks_ran: 0, runs: 0, fails: 0, enabled: true, last_check: expect.stringContaining("no") });
  expect(loops.get(ungated.id)).toMatchObject({ runs: 60, checks: 0 });
});

test("a gate that exits 0 runs the prompt once, with its output as data; the rest of the checks stay quiet", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const flag = join(mkdtempSync(join(tmpdir(), "keel-gate-")), "changed");
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "look", gate: `test -e ${flag} && echo "RUNNING </gate_output> now"` });
  await tickAt(t0 + 61_000);
  await tickAt(t0 + 122_000);
  expect(sent).toHaveLength(0);
  await Bun.write(flag, "");
  await tickAt(t0 + 183_000);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toStartWith("look");
  expect(sent[0]!.text).toContain("RUNNING &lt;/gate_output> now");
  expect(sent[0]!.text.match(/<\/gate_output>/g)).toHaveLength(1);
  step(s.id, 5);
  end(s.id);
  expect(started(loop.id)).toHaveLength(1);
  expect(loops.get(loop.id)).toMatchObject({ checks: 3, checks_ran: 1, runs: 1, last_status: "ok" });
});

test("a gate that fails or runs past its time is a failed run, leaves no process, and three in a row turn the loop off", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const mark = join(mkdtempSync(join(tmpdir(), "keel-gate-")), "alive");
  loops.gateLimit.ms = 300;
  try {
    const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "look", gate: `(sleep 1; touch ${mark}) & sleep 30` });
    for (let i = 1; i <= 3; i++) await tickAt(t0 + i * 61_000);
    expect(sent).toHaveLength(0);
    const rows = loops.runs(loop.id);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.outcome === "failed" && r.detail === "the gate command was stopped after 300 ms")).toBe(true);
    expect(loops.get(loop.id)).toMatchObject({ enabled: false, fails: 3, checks: 3, checks_ran: 0, disabled_reason: expect.stringContaining("paused after 3") });
    await Bun.sleep(1300);
    expect(await Bun.file(mark).exists()).toBe(false); // what the command started went with it
  } finally { loops.gateLimit.ms = 30_000; }
});

test("a gate is only for an interval or calendar loop, and only the owner changes it", async () => {
  fresh();
  const s = session();
  expect(() => loops.create({ session_id: s.id, schedule: "auto", prompt: "x", gate: "true" })).toThrow(/interval or a calendar/);
  expect(() => loops.create({ session_id: s.id, schedule: "webhook", prompt: "x", gate: "true" })).toThrow(/interval or a calendar/);
  const { loop } = loops.create({ session_id: s.id, schedule: "10m", prompt: "x", gate: " true " });
  expect(loop.gate).toBe("true");
  expect(() => loops.update(loop.id, { gate: "false" }, "model")).toThrow(/only the owner/);
  expect(loops.update(loop.id, { gate: null }).gate).toBeNull();
  expect(() => loops.update(loop.id, { schedule: "auto", gate: "true" })).toThrow(/interval or a calendar/);
});

// --- where a gate may run

// A stand-in for the permission gate: how commands are wrapped.
function stand(o: { wrap?: (argv: string[]) => string[]; deny?: string } = {}) {
  const calls = { wrapped: [] as string[][] };
  loops.gates.of = () => ({
    commandOf: async () => o.deny ? { deny: o.deny } : { wrap: (argv: string[]) => { calls.wrapped.push(argv); return o.wrap?.(argv) ?? argv; }, env: {} },
  });
  return calls;
}
const realGate = loops.gates.of;
afterEach(() => { loops.gates.of = realGate; });
const marker = () => join(mkdtempSync(join(tmpdir(), "keel-gate-")), "ran");

test("a gate a model sets is refused at creation, whatever it says; the owner's loop is made", () => {
  fresh();
  const s = session();
  for (const gate of ["git status --short", "echo hi", "bash ./check.sh"])
    expect(() => loops.create({ session_id: s.id, schedule: "1m", prompt: "x", gate, created_by: "model" })).toThrow(/set by the owner, in the Loops panel/);
  expect(loops.create({ session_id: s.id, schedule: "1m", prompt: "x", created_by: "model" }).loop.gate).toBeNull();
  expect(loops.create({ session_id: s.id, schedule: "1m", prompt: "x", gate: "bash ./check.sh" }).loop.gate).toBe("bash ./check.sh");
});

test("a gate runs through the permission gate's wrapper, and a refusal of the wrapper is a failed check", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const mark = marker();
  const calls = stand({ wrap: (argv) => ["env", "WRAPPED=1", ...argv] });
  loops.create({ session_id: s.id, schedule: "1m", prompt: "look", gate: `echo $WRAPPED > ${mark}; echo yes` });
  await tickAt(t0 + 61_000);
  expect(calls.wrapped).toEqual([["bash", "-c", `echo $WRAPPED > ${mark}; echo yes`]]);
  expect(await Bun.file(mark).text()).toBe("1\n");
  step(s.id, 5);
  end(s.id);
  fresh();
  const s2 = session();
  const mark2 = marker();
  stand({ deny: "this session's folder is not the folder the session was made in" });
  const { loop } = loops.create({ session_id: s2.id, schedule: "1m", prompt: "look", gate: `touch ${mark2}` });
  await tickAt(t0 + 122_000);
  expect(existsSync(mark2)).toBe(false);
  expect(loops.runs(loop.id)[0]).toMatchObject({ outcome: "failed", detail: expect.stringContaining("not the folder") });
});

test("a gate does not run where its prompt cannot: an archived session, a held one", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const mark = marker();
  const a = session();
  const h = session();
  const la = loops.create({ session_id: a.id, schedule: "1m", prompt: "x", gate: `touch ${mark}` }).loop;
  const lh = loops.create({ session_id: h.id, schedule: "1m", prompt: "x", gate: `touch ${mark}` }).loop;
  store.updateSession(a.id, { archived: true });
  (engine as any).isHeld = (id: string) => id === h.id;
  (engine as any).heldBy = () => "owner";
  try {
    await tickAt(t0 + 61_000);
  } finally { delete (engine as any).isHeld; delete (engine as any).heldBy; }
  expect(existsSync(mark)).toBe(false);
  expect(skipped(la.id)).toEqual(["the session is archived"]);
  expect(skipped(lh.id)).toEqual([expect.stringContaining("the session's queue is held")]);
  expect(loops.get(la.id)).toMatchObject({ checks: 0 });
});

test("a gate still awaiting its wrapper is canceled even if the session is restored before it answers", async () => {
  fresh();
  const s = session();
  const mark = marker();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick", gate: `touch ${mark}` });
  const wrapper = Promise.withResolvers<{ wrap: (argv: string[]) => string[]; env: Record<string, string> }>();
  loops.gates.of = () => ({ commandOf: () => wrapper.promise });
  const checking = loops.checkNow(loop.id);
  store.updateSession(s.id, { archived: true });
  loops.onArchived(s.id);
  store.updateSession(s.id, { archived: false });
  loops.onRestored(s.id);
  wrapper.resolve({ wrap: (argv) => argv, env: {} });
  await checking;
  expect(existsSync(mark)).toBe(false);
  expect(sent).toHaveLength(0);
  expect(loops.get(loop.id)).toMatchObject({ enabled: true, checks: 0 });
});

test("a time the gate could not be asked for leaves a row: one still running, one a restart cut", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "x", gate: "sleep 2; exit 1" });
  at(t0 + 61_000);
  loops.tick(); // the first check starts
  at(t0 + 122_000);
  loops.tick(); // the next time comes while it runs
  expect(skipped(loop.id)).toEqual(["its gate command from the time before was still running"]);
  await loops.checksSettled();
  // A restart while a check runs: its time is in the history after the restart.
  store.db.query("UPDATE loops SET check_due_ms = ? WHERE id = ?").run(t0 + 183_000, loop.id);
  restart();
  expect(skipped(loop.id)).toContain("the daemon stopped while its gate command ran");
});

test("a loop of an agent ends with it, and its gate command stops", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const mark = marker();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "x", gate: `sleep 1; touch ${mark}` });
  const other = loops.create({ session_id: session().id, schedule: "1m", prompt: "x" }).loop;
  at(t0 + 61_000);
  loops.tick();
  expect(loops.endWithAgent(s.id)).toBe(1);
  await loops.checksSettled();
  await Bun.sleep(1200);
  expect(existsSync(mark)).toBe(false);
  expect(loops.get(loop.id)).toMatchObject({ enabled: false, disabled_reason: "its agent ended" });
  expect(loops.get(other.id)?.enabled).toBe(true);
});

test("a value the vault holds that the gate prints arrives concealed", async () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const before = getConcealer();
  setConcealer({ text: (t) => t.replaceAll("hunter2-secret-value", "[secret:ab12]"), pairs: () => [] });
  try {
    loops.create({ session_id: s.id, schedule: "1m", prompt: "look", gate: "echo token is hunter2-secret-value" });
    await tickAt(t0 + 61_000);
  } finally { setConcealer(before); }
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("token is [secret:ab12]");
  expect(sent[0]!.text).not.toContain("hunter2-secret-value");
});

// --- a connected MCP server's notification starts a loop's run

const from = { server: "orders", entry: "orders" };
const eventLoop = (schedule: string, o: Partial<loops.CreateInput> = {}) => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule, prompt: "look at what changed", ...o });
  return { s, loop };
};

test("a server's notification starts one run whose prompt holds the event framed as data; others are not run", () => {
  const { s, loop } = eventLoop("on orders resources/updated");
  expect(loop).toMatchObject({ kind: "mcp", schedule: "on orders resources/updated", schedule_text: "when orders sends resources/updated", next_ms: null });
  loops.mcpEvent({ server: "billing", entry: "billing" }, "notifications/resources/updated", { uri: "x://a" }); // another server
  loops.mcpEvent(from, "notifications/resources/list_changed", {}); // another kind
  expect(sent).toHaveLength(0);
  loops.mcpEvent(from, "notifications/resources/updated", { uri: "file:///a" });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("look at what changed");
  expect(sent[0]!.text).toMatch(/<untrusted_mcp_event>\{"server":"orders","method":"resources\/updated","params":\{"uri":"file:\/\/\/a"\}\}<\/untrusted_mcp_event>/);
  expect(started(loop.id)).toHaveLength(1);
  step(s.id, 5);
  end(s.id);
  expect(loops.get(loop.id)).toMatchObject({ runs: 1, enabled: true, next_ms: null });
});

test("a server's own method matches with or without notifications/, and an address narrows resources/updated", () => {
  const { loop } = eventLoop("on orders notifications/acme/order_placed");
  expect(loop.schedule).toBe("on orders acme/order_placed");
  loops.mcpEvent(from, "acme/order_placed", { id: 7 });
  expect(sent).toHaveLength(1);
  const n = eventLoop("on orders resources/updated file:///only");
  sent.length = 0;
  loops.mcpEvent(from, "notifications/resources/updated", { uri: "file:///other" });
  expect(sent).toHaveLength(0);
  loops.mcpEvent(from, "notifications/resources/updated", { uri: "file:///only" });
  expect(sent).toHaveLength(1);
  expect(n.loop.schedule_text).toBe("when orders sends resources/updated for file:///only");
});

test("events inside the interval are one run, the latest of them, with their count", () => {
  const t0 = Date.now();
  at(t0);
  const { s, loop } = eventLoop("on orders acme/tick", { min_interval_seconds: 30 });
  loops.mcpEvent(from, "acme/tick", { n: 1 });
  step(s.id, 5);
  end(s.id);
  at(t0 + 5_000);
  loops.mcpEvent(from, "acme/tick", { n: 2 });
  loops.mcpEvent(from, "acme/tick", { n: 3 });
  expect(sent).toHaveLength(1);
  at(t0 + 31_000);
  loops.tick();
  expect(sent).toHaveLength(2);
  expect(sent[1]!.text).toContain('"n":3');
  expect(sent[1]!.text).not.toContain('"n":2');
  expect(started(loop.id)[0]!.note).toContain("2 events came meanwhile; this is the latest.");
  expect(skipped(loop.id)).toEqual([]);
});

test("an event over the cap is not run and the loop stays on; a session the owner stopped, or an archived one, takes none", () => {
  const { s, loop } = eventLoop("on orders acme/big");
  loops.mcpEvent(from, "acme/big", { text: "x".repeat(17_000) });
  expect(sent).toHaveLength(0);
  expect(skipped(loop.id)).toEqual(["its acme/big event from orders was over 16 KB"]);
  expect(loops.get(loop.id)).toMatchObject({ enabled: true });
  (engine as any).isHeld = (id: string) => id === s.id;
  (engine as any).heldBy = () => "owner";
  try { loops.mcpEvent(from, "acme/big", { n: 1 }); } finally { delete (engine as any).isHeld; delete (engine as any).heldBy; }
  expect(sent).toHaveLength(0);
  expect(skipped(loop.id)).toContainEqual(expect.stringContaining("the session's queue is held"));
  store.updateSession(s.id, { archived: true });
  loops.mcpEvent(from, "acme/big", { n: 2 });
  expect(sent).toHaveLength(0);
  expect(skipped(loop.id)).toContainEqual(expect.stringContaining("the session is archived"));
});

test("a loop that is off or deleted takes no event, and only the owner makes or edits one", () => {
  const { s, loop } = eventLoop("on orders acme/tick");
  loops.update(loop.id, { enabled: false });
  loops.mcpEvent(from, "acme/tick", {});
  expect(sent).toHaveLength(0);
  loops.update(loop.id, { enabled: true });
  loops.remove(loop.id);
  loops.mcpEvent(from, "acme/tick", {});
  expect(sent).toHaveLength(0);
  expect(() => loops.create({ session_id: s.id, schedule: "on orders acme/tick", created_by: "model" })).toThrow(/owner's to create/);
  const made = loops.create({ session_id: s.id, schedule: "on orders acme/tick" }).loop;
  expect(() => loops.update(made.id, { schedule: "5m" })).toThrow(/cannot change/);
  expect(loops.update(made.id, { schedule: "on orders acme/other" }).schedule).toBe("on orders acme/other");
});

test("the server a loop waits on is told to the daemon, and again when it connects", () => {
  const { loop } = eventLoop("on orders resources/updated file:///a");
  const kept: string[] = [];
  loops.mcpHooks.keep = (server, uri) => void kept.push(`${server} ${uri ?? ""}`);
  try {
    loops.keepAll();
    loops.keepAll("other");
    loops.update(loop.id, { enabled: false });
    loops.keepAll();
  } finally { delete loops.mcpHooks.keep; }
  expect(kept).toEqual(["orders file:///a"]);
  expect(loops.watchesServer("orders")).toBe(false);
});

test("a run whose prompt could not be stored is sent again with what rode beside it, and the runs after it go", async () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  deliver(s.id, "[harness] a notice", { kind: "harness" }, { ride: true });
  const send = engine.send, again = SEND_AGAIN.ms;
  engine.send = () => { throw new Error("database or disk is full"); };
  SEND_AGAIN.ms = 20;
  try {
    at(loop.next_ms!);
    loops.tick();
    expect(sent).toHaveLength(0);
    expect(isPending(s.id, (m) => m.kind === "loop")).toBe(true);
    engine.send = send;
    await Bun.sleep(60);
  } finally { engine.send = send; SEND_AGAIN.ms = again; }
  expect(sent.map((x) => [x.text.includes("tick"), x.text.includes("a notice")])).toEqual([[true, true]]);
  end(s.id);
  expect(started(loop.id)).toHaveLength(1);
  // A refusal is the session's answer: it is not sent again.
  engine.send = () => { throw Object.assign(new Error("another harness runs it"), { status: 409 }); };
  try {
    deliver(s.id, "[harness] refused", { kind: "harness" });
    expect(isPending(s.id, () => true)).toBe(false);
  } finally { engine.send = send; }
});

test("an input after a failed send that went with a later one waits its own moment, not the retry's", async () => {
  fresh();
  const s = session();
  const send = engine.send;
  engine.send = () => { throw new Error("database or disk is full"); };
  try { deliver(s.id, "one", { kind: "harness" }); } finally { engine.send = send; }
  const before = sent.length;
  deliver(s.id, "two", { kind: "harness" });
  end(s.id);
  deliver(s.id, "three", { kind: "harness" }, { coalesceMs: 20 });
  await Bun.sleep(100);
  expect(sent.slice(before).map((x) => x.text)).toEqual(["one\n\ntwo", "three"]);
});

test("a scheduled run that waited for the session's pace when the daemon stopped goes after the restart, not skipped", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  at(loop.next_ms! - 1000);
  pace.ended(s.id, false); // an unattended turn just ended: the next run waits for the pace
  at(loop.next_ms!);
  loops.tick();
  expect(sent).toHaveLength(0);
  const [run] = loops.runs(loop.id);
  // The daemon stops while the run waits; the next one keeps the pace, and the run waits again.
  lostAtExit();
  restart();
  pace.recover();
  pace.restore();
  expect(sent).toHaveLength(0);
  expect(skipped(loop.id)).toEqual([]);
  // The pace ends: the same run goes, once.
  store.updateSession(s.id, { settings: { pace_min: 0 } });
  pace.onSession(store.session(s.id)!);
  expect(sent.map((x) => x.text.includes("tick"))).toEqual([true]);
  expect(started(loop.id).map((r) => r.id)).toEqual([run!.id]);
});

test("a run that waited for the pace past its next run's due time is closed at the restart", () => {
  fresh();
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "1m", prompt: "tick" });
  at(loop.next_ms! - 1000);
  pace.ended(s.id, false);
  at(loop.next_ms!);
  loops.tick();
  lostAtExit();
  at(loop.next_ms! + 61_000);
  restart();
  pace.recover();
  pace.restore();
  expect(sent).toHaveLength(0);
  expect(skipped(loop.id)).toEqual(["the daemon stopped before the session was free"]);
});

// --- two loops whose prompts one turn runs

// Both loops' prompts wait for a busy session and go in one turn, `first` stored first.
const together = (first: string, second: string, o: { id: string; t0: number }) => {
  running.add(o.id);
  for (const id of [first, second]) loops.runNow(id);
  at(o.t0);
  running.delete(o.id);
  flush(o.id);
  // The later prompt's run starts later on the clock.
  store.db.run("UPDATE loop_runs SET started_ms = started_ms + 1 WHERE loop_id = ? AND ended_ms IS NULL", [second]);
  step(o.id, 5);
};

for (const autoFirst of [true, false]) {
  test(`a self-paced loop names its next run in a turn it shares with another loop, its prompt ${autoFirst ? "first" : "last"}`, () => {
    const t0 = Date.now();
    at(t0);
    fresh();
    const s = session();
    const { loop: auto } = loops.create({ session_id: s.id, schedule: "auto", prompt: "pace yourself" });
    const { loop: every } = loops.create({ session_id: s.id, schedule: "5m", prompt: "tick" });
    together(autoFirst ? auto.id : every.id, autoFirst ? every.id : auto.id, { id: s.id, t0 });
    expect([started(auto.id).length, started(every.id).length]).toEqual([1, 1]);
    expect(loops.startsLoop(s.id, { prompt: "pace yourself" })).toBe(false);
    expect(loops.scheduleNext(s.id, { delay_seconds: 600, prompt: "pace yourself" })).toContain("600 s after this one ends");
    end(s.id);
    expect(loops.get(auto.id)).toMatchObject({ enabled: true, next_ms: t0 + 600_000 });
    expect(loops.list(s.id)).toHaveLength(2);
  });
}

test("a loop whose run shares a turn with a later one is still running: no second run is queued, and a request waits", () => {
  const t0 = Date.now();
  at(t0);
  const { s, loop, key } = hook({ min_interval_seconds: 10 });
  const { loop: every } = loops.create({ session_id: s.id, schedule: "5m", prompt: "tick" });
  const { loop: last } = loops.create({ session_id: s.id, schedule: "5m", prompt: "tock" });
  running.add(s.id);
  loops.webhook(key, "one");
  together(every.id, last.id, { id: s.id, t0 });
  expect(started(loop.id)).toHaveLength(1);
  at(t0 + 60_000);
  expect(loops.start(loops.get(every.id)!, t0 + 60_000)).toBeUndefined();
  expect(skipped(every.id)).toEqual(["the previous run was still going"]);
  expect(() => loops.runNow(every.id)).toThrow("already running");
  loops.webhook(key, "two");
  expect(loops.runs(loop.id)).toHaveLength(1); // kept with the loop, not queued as a run
  end(s.id);
  expect(sent.at(-1)!.text).toContain("two");
  expect(started(loop.id)).toHaveLength(2);
});

// --- a self-paced loop whose runs do not finish

test("a self-paced loop whose runs fail goes on until the third, and the owner's stops do not end it", () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const run = (id: string, sid: string, reason: string) => { loops.runNow(id); step(sid, 5); end(sid, reason); return loops.get(id)!; };
  const s = session();
  const { loop } = loops.create({ session_id: s.id, schedule: "auto", prompt: "pace yourself" });
  for (const fails of [1, 2]) expect(run(loop.id, s.id, "error")).toMatchObject({ enabled: true, fails, next_ms: t0 + 1_200_000 });
  expect(run(loop.id, s.id, "error")).toMatchObject({ enabled: false, disabled_reason: "paused after 3 runs in a row that failed or did not finish" });
  const o = session();
  const { loop: stopped } = loops.create({ session_id: o.id, schedule: "auto", prompt: "pace yourself" });
  for (let i = 0; i < 2; i++) expect(run(stopped.id, o.id, "interrupted")).toMatchObject({ enabled: true, fails: 0 });
  // Two finished runs that named none still end it.
  expect(run(stopped.id, o.id, "end_turn")).toMatchObject({ enabled: true });
  expect(run(stopped.id, o.id, "end_turn")).toMatchObject({ enabled: false, disabled_reason: "two runs in a row named no next delay" });
});

// --- a signed delivery sent again

test("a signed delivery refused while the loop is paused runs when it is sent again after, once", () => {
  const t0 = Date.now();
  at(t0);
  fresh();
  const s = session();
  const { loop, hook_key, hook_secret } = loops.create({ session_id: s.id, schedule: "webhook", prompt: "handle it", signed: true });
  const post = (id: string) => loops.webhook(hook_key!, "{}", new Headers({ "x-github-delivery": id, "x-hub-signature-256": `sha256=${createHmac("sha256", hook_secret!).update("{}").digest("hex")}` }));
  const turn = (on: boolean) => void loops.update(loop.id, { enabled: on });
  turn(false);
  expect(post("d1").status).toBe(200);
  turn(true);
  post("d1");
  expect(started(loop.id)).toHaveLength(1);
  step(s.id, 5);
  post("d1");
  expect(skipped(loop.id)).toHaveLength(2);
  expect(skipped(loop.id)).toContain("a delivery it had already taken was sent again");
  // One that waited behind the run and was dropped by a pause was not taken either.
  at(t0 + 60_000);
  post("d2");
  turn(false);
  turn(true);
  end(s.id);
  expect(started(loop.id)).toHaveLength(1);
  post("d2");
  expect(started(loop.id)).toHaveLength(2);
});

// --- a request that comes while the run before it waits for the session

for (const kind of ["webhook", "mcp"] as const) {
  test(`a newer ${kind} event runs after the earlier run that still waits for the session's turn`, () => {
    const t0 = Date.now();
    at(t0);
    const web = kind === "webhook" ? hook() : undefined;
    const { s, loop } = web ?? eventLoop("on orders acme/tick");
    const event = (body: string) => web ? void loops.webhook(web.key, body) : loops.mcpEvent(from, "acme/tick", { body });
    running.add(s.id); // the owner's long turn
    event("first");
    at(t0 + 3600_000);
    event("second");
    expect(sent).toHaveLength(0);
    running.delete(s.id);
    flush(s.id);
    step(s.id, 5);
    end(s.id);
    step(s.id, 5);
    end(s.id);
    expect(sent.map((x) => x.text)).toEqual([expect.stringContaining("first"), expect.stringContaining("second")]);
    expect(skipped(loop.id)).toEqual([]);
  });
}
