// A turn's step budget (max_steps) at its last step: a steer sent while that
// step runs is answered by the next turn. The real engine and store; the model
// answers from the test.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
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
  const providers = { resolve: async () => ({ provider, info: MODEL }), models: async () => [MODEL], current: () => [MODEL] };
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
