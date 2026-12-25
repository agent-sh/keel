// The owner stops a turn and the daemon goes down before the turn has unwound:
// the turn ends as stopped, and the next daemon does not go on with it. The
// real engine and store, with the scripted stand-in as the model.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OWED_FILE } from "../core/owed.ts";
import { rig } from "./delivery.fixture.ts";

const scratch = (name: string) => mkdtempSync(join(process.env.TMPDIR ?? ".", `${name}-`));

// A session whose request takes no notice of its stop until `free` is called.
async function working(dir: string) {
  let free!: () => void, out!: () => void;
  const held = new Promise<void>((r) => (free = r)), sent = new Promise<void>((r) => (out = r));
  const r = rig(dir, { request: async () => { out(); await held; throw new Error("stopped"); } });
  const s = r.session();
  r.engine.send(s.id, "deploy it");
  await sent;
  return { ...r, id: s.id, free };
}
// The next daemon on the same state: what it sent and what it stored.
async function next(dir: string, id: string) {
  const r = rig(dir);
  const before = r.store.events(id).length;
  await r.engine.recover(r.store.bootWorking, async () => {});
  await r.engine.idle(id);
  return { ...r, added: r.store.events(id).slice(before).map((e) => e.kind), end: r.store.events(id).findLast((e) => e.kind === "turn_end")!.data };
}

test("a stopped turn that is slow to end when the daemon stops is not continued", async () => {
  const dir = scratch("stop-park");
  const a = await working(dir);
  const stop = a.engine.interrupt(a.id, "owner");
  const down = a.engine.drain(0);
  await Bun.sleep(50);
  a.free();
  await Promise.all([stop, down]);
  const b = await next(dir, a.id);
  expect(b.end).toMatchObject({ reason: "interrupted", stopped_by: "owner" });
  expect(b.requests).toEqual([]);
  expect(b.added).toEqual([]);
}, 30_000);

test("a stopped turn whose daemon was killed before it ended is closed as stopped and not continued", async () => {
  const dir = scratch("stop-kill");
  const a = await working(dir);
  void a.engine.interrupt(a.id, "owner");
  const b = await next(dir, a.id);
  expect(b.end).toMatchObject({ reason: "interrupted", stopped_by: "owner", crashed: true });
  expect(b.requests).toEqual([]);
  expect(b.added).toEqual(["turn_end"]);
}, 30_000);

test("a stop made while the store takes no writes is kept with its turn when the daemon is killed", async () => {
  const dir = scratch("stop-refused");
  const a = await working(dir);
  a.store.db.exec("PRAGMA query_only = ON");
  a.store.refuse(true);
  void a.engine.interrupt(a.id, "owner");
  // (The file of owed writes is written off the loop.)
  const file = join(dir, OWED_FILE);
  for (const until = Date.now() + 5_000; !(existsSync(file) && readFileSync(file, "utf8").includes("hold_turn")) && Date.now() < until; ) await Bun.sleep(10);
  const b = await next(dir, a.id);
  expect(b.store.owedAtStart!.failed).toEqual([]);
  expect(b.end).toMatchObject({ reason: "interrupted", stopped_by: "owner", crashed: true });
  expect(b.requests).toEqual([]);
  expect(b.added).toEqual(["turn_end"]);
}, 30_000);

test("a stop that comes while the daemon parks the turn stands: the next daemon says so and starts nothing", async () => {
  const dir = scratch("stop-late");
  const a = await working(dir);
  const down = a.engine.drain(0);
  await Bun.sleep(50);
  const stop = a.engine.interrupt(a.id, "owner");
  a.free();
  await Promise.all([stop, down]);
  const b = await next(dir, a.id);
  expect(b.requests).toEqual([]);
  expect(b.added).toEqual(["note"]);
}, 30_000);

test("a turn nobody stopped goes on after a kill, in a session an earlier stop holds too", async () => {
  const dir = scratch("stop-earlier");
  const r = rig(dir);
  const s = r.session();
  r.engine.holdQueue(s.id, "owner");
  r.store.append(s.id, "user", { text: "a wait is over", origin: "wake" });
  r.store.append(s.id, "turn_start", { model: s.model });
  r.store.updateSession(s.id, { phase: "working" });
  const b = await next(dir, s.id);
  expect(b.requests).toHaveLength(1);
  expect(b.end.reason).toBe("end_turn");
}, 30_000);
