// A turn whose model goes round (src/engine/cycle.ts, src/server/routes/repeat.ts): the note, the refusals and the
// turn's end, on the real engine, tools and store with a model that answers from the test.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { patchSettings } from "../admin/settings.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { LOOP_SPENT } from "../core/stops.ts";
import type { ToolResultBlock } from "../core/types.ts";
import { Outages } from "../providers/outage.ts";
import { repeatRoutes } from "../server/routes/repeat.ts";
import { CLOSING, isRefusal } from "./cycle.ts";
import { allHooks, registerHooks } from "./hooks.ts";
import { Engine } from "./turn.ts";

const dirs: string[] = [];
const hooks = allHooks().length;
afterEach(() => { allHooks().length = hooks; patchSettings({ sessions: { repeats: "note" } }); });
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// (A model of its own: what an engine learns of a model's tokens is kept for the process.)
const MODEL = { id: "round:m", provider: "p", model: "m", name: "M", family: "other", context: 100_000, output: 2_000, efforts: [], billing: "unknown" };
const lastText = (messages: any[]) => messages.at(-1).content.findLast((b: any) => b.type === "text")?.text ?? "";
const DONE = "done";
// `next(n)`: the command of the turn's request n (from 1), or DONE. A model asked for its closing words still calls a tool.
function rig(next: (n: number) => string, repeats: "note" | "stop" = "note") {
  patchSettings({ sessions: { repeats } });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "cycle-turn-"));
  dirs.push(dir);
  const store = new Store(dir);
  const requests: any[][] = [];
  const captured: unknown[] = [];
  const provider = { id: "p", available: () => true, list: async () => [], stream: async (req: any) => {
    requests.push(structuredClone(req.messages));
    const n = requests.length, command = lastText(req.messages) === CLOSING ? "echo closing" : next(n);
    const blocks = [{ type: "text", text: `Reply ${n}.` }, ...(command === DONE ? [] : [{ type: "tool_use", id: `c${n}`, name: "Bash", input: { command } }])];
    return { blocks, usage: { input: 1_000, output: 10, cache_read: 0, cache_write: 0 }, stop: command === DONE ? "end_turn" : "tool_use", model: "m" };
  } };
  const providers = { resolve: async (id: string) => ({ provider, info: { ...MODEL, id } }), models: async () => [MODEL], current: () => [MODEL], shut: () => undefined, outages: new Outages() };
  const engine = new Engine(store, new Bus(), providers as any, { capture: (_s: string, e: unknown) => { captured.push(e); return { message: String(e) }; }, recovered: () => {} } as any, join(dir, "spill"));
  (engine as any).systemOf = async () => ({ text: "A stand-in system prompt.", split: 0 });
  repeatRoutes({ providers, engine } as any);
  const s = store.createSession({ model: MODEL.id, workspace: dir, title: "Round" });
  const of = (kind: string) => store.events(s.id).filter((e) => e.kind === kind);
  const results = () => of("tool_result").flatMap((e) => e.data.results as ToolResultBlock[]);
  return {
    engine, s, requests, captured, results, of,
    go: async (words = "go") => { engine.send(s.id, words); await engine.idle(s.id); },
    ends: () => of("turn_end").map((e) => e.data.reason), notes: () => of("note").filter((e) => e.data.kind === "repeat").map((e) => e.data),
    refused: () => results().filter(isRefusal).length, ran: () => results().filter((r) => !r.is_error).length,
  };
}
const AB = (n: number) => (n % 2 ? "echo a" : "echo b");

test("two calls that alternate with the same answers are told once, and nothing else happens by default", async () => {
  const r = rig((n) => (n <= 16 ? AB(n) : DONE));
  await r.go();
  expect(r.notes()).toMatchObject([{ period: 2, rounds: 3, model: true, system: true }]);
  expect([r.ran(), r.refused(), r.ends()]).toEqual([16, 0, ["end_turn"]]);
  // The note is at the tail of the request after the sixth step, and what was sent before it stays as it was.
  expect(lastText(r.requests[6]!)).toStartWith("[harness] The last 6 steps repeat the same 2 steps, with the same results");
  expect(r.requests[7]!.slice(0, r.requests[6]!.length)).toEqual(r.requests[6]!);
  expect(patchSettings({ sessions: { repeats: "never" } } as any).ok).toBe(false);
});

test("with stops on, the sixth round is refused, the third refusal gives one last step, and the next message goes on", async () => {
  const r = rig((n) => (n < 15 ? AB(n) : n === 15 ? "echo a" : DONE), "stop");
  await r.go();
  expect([r.ran(), r.refused(), r.ends()]).toEqual([10, 3, ["looping"]]);
  expect(r.requests).toHaveLength(14);
  expect(lastText(r.requests[13]!)).toBe(CLOSING);
  expect(r.results().at(-1)).toMatchObject({ content: LOOP_SPENT, is_error: true });
  await r.go("try it once more");
  expect([r.ran(), r.refused(), r.ends()]).toEqual([11, 3, ["looping", "end_turn"]]);
});

test("one call made again and again is refused without end by default, and ends the turn with stops on", async () => {
  const same = (n: number) => (n <= 12 ? "echo a" : DONE);
  const told = rig(same);
  await told.go();
  // (The rule for one call puts its note on the result: no second one follows.)
  expect([told.notes(), told.ran(), told.refused(), told.ends()]).toEqual([[], 5, 7, ["end_turn"]]);
  allHooks().length = hooks;
  const ended = rig(same, "stop");
  await ended.go();
  expect([ended.ran(), ended.refused(), ended.ends()]).toEqual([5, 3, ["looping"]]);
});

test("a call a gate denies is asked again each time, and the turn still ends", async () => {
  const r = rig(() => "echo a", "stop");
  let asked = 0;
  registerHooks({ beforeTool: () => { asked++; return { deny: "Refused: not in this mode." }; } });
  await r.go();
  expect([asked, r.refused(), r.notes().length, r.ends()]).toEqual([8, 0, 1, ["looping"]]);
});

test("a message or a compaction starts the count again", async () => {
  const r = rig((n) => {
    if (n === 5) r.engine.send(r.s.id, "look at this too", { mode: "steer" });
    if (n === 10) for (const h of allHooks()) void h.afterCompact?.(r.s, {} as any);
    return n <= 14 ? AB(n) : DONE;
  }, "stop");
  await r.go();
  expect([r.notes().length, r.ran(), r.refused(), r.ends()]).toEqual([0, 14, 0, ["end_turn"]]);
});

test("a message sent during the last step starts the next turn", async () => {
  const r = rig((n) => (n > 14 ? DONE : AB(n)), "stop");
  registerHooks({ afterResponse: () => { if (r.requests.length === 14) r.engine.send(r.s.id, "and now this", { mode: "steer" }); } });
  await r.go();
  for (const until = Date.now() + 10_000; r.ends().length < 2 && Date.now() < until; ) await Bun.sleep(20);
  expect(r.ends()).toEqual(["looping", "end_turn"]);
  expect(JSON.stringify(r.requests[13])).not.toContain("and now this");
  expect(JSON.stringify(r.requests[14])).toContain("and now this");
});

test("a rule that throws ends no turn", async () => {
  const r = rig((n) => (n <= 3 ? AB(n) : DONE), "stop");
  registerHooks({ looping: () => { throw new Error("broken"); } });
  await r.go();
  expect([r.ran(), r.ends()]).toEqual([3, ["end_turn"]]);
  expect(String(r.captured[0])).toContain("broken");
});
