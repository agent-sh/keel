// A restart asked for while a stop already waits for the running turns: what must hold before a restart (the
// backup) holds before this one too. The daemon's own drain, over a stand-in engine; the process does not exit.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { Daemon } from "./daemon.ts";

const root = mkdtempSync(join(tmpdir(), "keel-drain-"));
const exit = process.exit, supervised = process.env.KEEL_SUPERVISED;
const codes: unknown[] = [];
beforeAll(() => {
  process.env.KEEL_SUPERVISED = "systemd"; // the supervisor starts the next one: nothing is spawned here
  (process as any).exit = (code: unknown) => void codes.push(code);
});
afterAll(() => {
  process.exit = exit;
  if (supervised === undefined) delete process.env.KEEL_SUPERVISED;
  else process.env.KEEL_SUPERVISED = supervised;
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
function rig() {
  const store = new Store(join(root, `s${n++}`));
  const turns = Promise.withResolvers<void>();
  const did: string[] = [], errors: string[] = [];
  const daemon = new Daemon({
    store, bus: new Bus(), providers: { shutdown: () => {} },
    errors: { capture: (_s: string, e: Error) => { errors.push(e.message); return { message: e.message }; } },
    engine: { settle: () => turns.promise, park: async () => void did.push("parked"), undrain: () => void did.push("goes on"), isRunning: () => false, runningIds: () => [], atWorkIds: () => [], waitsOnOwner: () => false },
  } as any);
  codes.length = 0;
  // (Nothing asked of the pages of the files after this one is turned away for it.)
  const over = () => { const notes = daemon.draining?.notes; daemon.draining = null; store.db.close(); return notes; };
  return { daemon, turns, did, errors, over };
}

test("a restart that joins a stop makes its backup before a turn is parked", async () => {
  const { daemon, turns, did, over } = rig();
  daemon.onRestart(() => { did.push("backup"); return "keel-x"; });
  const down = daemon.drain({ timeoutMs: 1000, restart: false });
  void daemon.drain({ timeoutMs: 1000, restart: true });
  turns.resolve();
  await down;
  expect(did).toEqual(["backup", "parked"]);
  expect(codes).toEqual([75]);
  expect(over()).toBeUndefined();
});

test("its backup that fails calls the restart off, as any restart's", async () => {
  const { daemon, turns, did, errors, over } = rig();
  daemon.onRestart(() => { throw new Error("no room"); });
  const down = daemon.drain({ timeoutMs: 1000, restart: false });
  void daemon.drain({ timeoutMs: 1000, restart: true });
  turns.resolve();
  await down;
  expect([did, errors, codes]).toEqual([["goes on"], ["no room"], []]);
  expect(daemon.restartFailed?.error).toBe("no room");
  expect(daemon.draining).toBeNull();
  over();
});

test("a stop makes no backup, a restart makes one, and a restart asked too late for one says so", async () => {
  const plain = rig();
  plain.daemon.onRestart(() => void plain.did.push("backup"));
  plain.turns.resolve();
  await plain.daemon.drain({ timeoutMs: 1000, restart: false });
  expect([plain.did, codes, plain.over()]).toEqual([["parked"], [0], undefined]);

  const restart = rig();
  restart.daemon.onRestart(() => void restart.did.push("backup"));
  restart.turns.resolve();
  await restart.daemon.drain({ timeoutMs: 1000, restart: true });
  expect([restart.did, codes, restart.over()]).toEqual([["backup", "parked"], [75], undefined]);

  const late = rig();
  late.daemon.onRestart(() => void late.did.push("backup"));
  late.daemon.onExit(() => void late.daemon.drain({ timeoutMs: 1000, restart: true }));
  late.turns.resolve();
  await late.daemon.drain({ timeoutMs: 1000, restart: false });
  expect([late.did, codes]).toEqual([["parked"], [75]]);
  expect(late.over()).toEqual([expect.stringMatching(/^No backup was made before the restart at .*already stopping\.$/)]);
});
