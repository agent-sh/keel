// A turn's step budget (max_steps) at its last step: a steer sent while that
// step runs is answered by the next turn, and a request that got no reply (over
// the window, an overloaded model) is taken again without spending a step. The real engine and store; the model
// answers from the test.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { Outages } from "../providers/outage.ts";
import { Engine } from "./turn.ts";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const MODEL = { id: "p:m", provider: "p", model: "m", name: "M", family: "other", context: 100_000, output: 2_000, efforts: [], billing: "unknown" };
const reply = (blocks: unknown[], stop = "end_turn") => ({ blocks, usage: { input: 1_000, output: 10, cache_read: 0, cache_write: 0 }, stop, model: "m" });
const words = (text: string) => reply([{ type: "text", text }]);
const call = (id: string) => reply([{ type: "tool_use", id, name: "Read", input: { path: "a.txt" } }], "tool_use");
type Req = { purpose?: string; messages: { role: string; content: any[] }[] };

// `answer`: the reply to the nth turn request (from 1).
function rig(answer: (n: number, req: Req) => unknown) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "step-budget-"));
  dirs.push(dir);
  const store = new Store(dir);
  const requests: string[] = [];
  const provider = {
    id: "p", available: () => true, list: async () => [],
    stream: async (req: Req) => {
      if (req.purpose === "summary") return words("A summary of the work so far.");
      requests.push(JSON.stringify(req.messages));
      return answer(requests.length, req);
    },
  };
  const infoOf = (id: string) => ({ ...MODEL, id });
  const providers = { resolve: async (id: string) => ({ provider, info: infoOf(id) }), models: async () => [MODEL], current: () => [MODEL], shut: () => undefined, outages: new Outages() };
  const engine = new Engine(store, new Bus(), providers as any, { capture: (_s: string, e: unknown) => ({ message: String(e) }), recovered: () => {} } as any, join(dir, "spill"));
  (engine as any).systemOf = async () => ({ text: "A stand-in system prompt.", split: 0 });
  const s = store.createSession({ model: MODEL.id, workspace: dir, title: "Budget", settings: { max_steps: 1 } });
  const ends = () => store.events(s.id).filter((e) => e.kind === "turn_end").map((e) => e.data.reason);
  return { store, engine, s, requests, ends };
}

for (const last of ["words", "a call"]) {
  test(`a steer sent during the last budgeted step (${last}) is answered by the next turn`, async () => {
    const r = rig((n) => {
      if (n > 1) return words("Answered the steer.");
      r.engine.send(r.s.id, "steer this way", { mode: "steer" });
      return last === "words" ? words("Report.") : call("c1");
    });
    r.engine.send(r.s.id, "go");
    for (const until = Date.now() + 10_000; r.ends().length < 2 && Date.now() < until; ) await Bun.sleep(20);
    await r.engine.idle(r.s.id);
    expect(r.ends()).toEqual([last === "words" ? "end_turn" : "max_steps", "end_turn"]);
    expect(r.requests).toHaveLength(2);
    expect(r.requests[1]).toContain("steer this way");
    expect(r.store.events(r.s.id).findLast((e) => e.kind === "assistant")!.data.blocks[0].text).toBe("Answered the steer.");
    expect(r.store.queue(r.s.id)).toEqual([]);
  });
}

const LAST = "This is the last model step this turn may take";
const count = (text: string, part: string) => text.split(part).length - 1;

test("a last budgeted request refused as over the window is taken again after one compaction, and answered", async () => {
  const r = rig((n) => {
    if (n === 2) throw Object.assign(new Error("prompt is too long"), { kind: "context", status: 400 });
    return n === 1 ? call("c1") : words("The report.");
  });
  r.store.mergeSettings(r.s.id, { max_steps: 2 });
  r.engine.send(r.s.id, "go");
  await r.engine.idle(r.s.id);
  expect(r.store.events(r.s.id).filter((e) => e.kind === "compaction")).toHaveLength(1);
  expect(r.ends()).toEqual(["end_turn"]);
  expect(r.store.events(r.s.id).findLast((e) => e.kind === "assistant")!.data.blocks[0].text).toBe("The report.");
  // The compaction took the last step's message with the history: the request says it again, once.
  expect(r.requests.map((q) => count(q, LAST))).toEqual([0, 1, 1]);
});

test("a last budgeted request that moves to the fallback is answered there, told once that it is the last", async () => {
  const r = rig((n) => {
    if (n === 1) throw Object.assign(new Error("overloaded"), { kind: "overloaded", status: 529, retryable: true, retryAfterMs: 24 * 3_600_000 });
    return words("The report.");
  });
  r.store.mergeSettings(r.s.id, { fallback: "p:other" });
  r.engine.send(r.s.id, "go");
  await r.engine.idle(r.s.id);
  expect(r.ends()).toEqual(["end_turn"]);
  expect(r.store.events(r.s.id).findLast((e) => e.kind === "assistant")!.data.model).toBe("p:other");
  expect(r.requests.map((q) => count(q, LAST))).toEqual([1, 1]);
});

test("a retaken request does not lengthen the budget", async () => {
  const r = rig((n) => {
    if (n === 2) throw Object.assign(new Error("prompt is too long"), { kind: "context", status: 400 });
    return call(`c${n}`);
  });
  r.store.mergeSettings(r.s.id, { max_steps: 2 });
  r.engine.send(r.s.id, "go");
  await r.engine.idle(r.s.id);
  expect(r.ends()).toEqual(["max_steps"]);
  expect(r.requests).toHaveLength(3);
  expect(r.store.events(r.s.id).findLast((e) => e.kind === "note" && e.data.kind === "max_steps")!.data.text).toContain("Stopped after 2 model steps");
});
