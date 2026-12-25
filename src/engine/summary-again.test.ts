// A summary that failed once at the compaction line does not turn compaction
// off for the rest of a long turn: once a later compaction has landed and a
// step went through on it, the turn compacts again. The real engine and store;
// the model answers from the test and counts what it was sent.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { bytesPerToken } from "./compact.ts";
import { Engine } from "./turn.ts";

const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "summary-again-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MODEL = { id: "p:m", provider: "p", model: "m", name: "M", family: "other", context: 20_000, output: 2_000, efforts: [], billing: "unknown" };

test("a turn whose summary at the line failed once compacts again each time its context fills", async () => {
  const store = new Store(dir);
  const s = store.createSession({ model: MODEL.id, workspace: dir, title: "Long" });
  const failed = () => store.events(s.id).some((e) => e.kind === "note" && e.data.kind === "compaction_failed");
  let n = 0;
  const provider = {
    id: "p", available: () => true, list: async () => [],
    stream: async (req: any) => {
      const input = Math.ceil(JSON.stringify(req.messages).length / bytesPerToken(MODEL.id));
      const reply = (blocks: unknown[], stop: string) => ({ blocks, usage: { input, output: 10, cache_read: 0, cache_write: 0 }, stop, model: "m" });
      if (req.purpose === "summary") {
        if (!failed()) throw Object.assign(new Error("the provider failed"), { kind: "bad_request", status: 400 });
        return reply([{ type: "text", text: "A summary of the work so far." }], "end_turn");
      }
      if (++n >= 45) return reply([{ type: "text", text: "Done." }], "end_turn");
      return reply([{ type: "text", text: `step ${n} ${"word ".repeat(900)}` }, { type: "tool_use", id: `c${n}`, name: "Read", input: { path: `${n}.txt` } }], "tool_use");
    },
  };
  const providers = { resolve: async () => ({ provider, info: MODEL }), models: async () => [MODEL], current: () => [MODEL] };
  const engine = new Engine(store, new Bus(), providers as any, { capture: (_s: string, e: unknown) => ({ message: String(e) }), recovered: () => {} } as any, join(dir, "spill"));
  (engine as any).systemOf = async () => ({ text: "A stand-in system prompt.", split: 0 });
  engine.send(s.id, "Work for a long time.");
  await engine.idle(s.id);
  expect(failed()).toBe(true);
  expect(store.events(s.id).findLast((e) => e.kind === "turn_end")!.data).toMatchObject({ reason: "end_turn" });
  expect(store.events(s.id).filter((e) => e.kind === "compaction").length).toBeGreaterThanOrEqual(2);
}, 30_000);
