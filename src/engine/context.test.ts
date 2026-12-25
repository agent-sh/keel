// What the e2e of the context window (test/e2e/context-over-window.spec.ts)
// cannot reach: a hook that adds to a request while it is built, a summary
// that keeps failing inside a turn, the budget of a transcript read in parts,
// and cache warmth on a fake clock. A counting stand-in takes the provider's
// place: it counts each request it is sent (system and messages at 2.5 bytes
// a token) and refuses one over its window.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import type { Message } from "../core/types.ts";
import { classify, ProviderError } from "../providers/http.ts";
import { bytesPerToken, partPrompt, setRatio } from "./compact.ts";
import { allHooks, registerHooks } from "./hooks.ts";
import { Engine, instructionFilter, toMessages } from "./turn.ts";
import { lineage } from "../core/tree.ts";

const BIG = { id: "ctx:big", provider: "ctx", model: "big", name: "Big", family: "other", context: 200_000, output: 1_000, efforts: [], billing: "per_token", tools: false };
const SMALL = { ...BIG, id: "ctx:small", model: "small", name: "Small", context: 10_000 };
const MID = { ...BIG, id: "ctx:mid", model: "mid", name: "Mid", context: 20_000 };
const MODELS = [BIG, SMALL, MID];
const count = (req: { system: string; messages: Message[] }) =>
  Math.ceil((Buffer.byteLength(req.system) + req.messages.reduce((n, m) => n + (m.content as any[]).reduce((k, b) => k + Buffer.byteLength(b.text ?? b.thinking ?? JSON.stringify(b)), 0), 0)) / 2.5);

type Sent = { purpose: string; model: string; tokens: number; refused: boolean; messages: Message[]; system: number };
const dirs: string[] = [];
const hooksBefore = allHooks().length;
afterEach(() => {
  allHooks().length = hooksBefore;
  instructionFilter.file = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// `reply`: what the stand-in answers a request it takes (the default is a short text).
function rig(reply?: (req: any, sent: Sent[]) => any) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "ctx-"));
  dirs.push(dir);
  // The same prompt on every machine: no instruction file above the scratch folder is loaded.
  instructionFilter.file = () => null;
  for (const m of MODELS) setRatio(m.id, 2.5);
  const store = new Store(dir);
  const sent: Sent[] = [];
  const failures: any[] = [];
  const provider = {
    id: "ctx", wire: "anthropic_messages", available: () => true, list: async () => [],
    stream: async (req: any) => {
      const info = MODELS.find((m) => m.model === req.model)!;
      const tokens = count(req);
      const refused = tokens > info.context;
      sent.push({ purpose: req.purpose, model: info.id, tokens, refused, messages: req.messages, system: Buffer.byteLength(req.system) });
      if (refused) throw new ProviderError("context", `prompt is too long: ${tokens} tokens > ${info.context} maximum`, 400);
      const last = count({ system: "", messages: req.messages.slice(-1) });
      const out = (await reply?.(req, sent)) ?? { blocks: [{ type: "text", text: req.purpose === "summary" ? "SUMMARY" : "ok" }], stop: "end_turn" };
      return { model: req.model, ...out, usage: { input: last, cache_read: tokens - last, cache_write: 0, output: 10, ...out.usage } };
    },
  };
  const info = (id: string) => MODELS.find((m) => m.id === id)!;
  const providers = { resolve: async (id: string) => ({ provider, info: info(id) }), models: async () => MODELS, current: () => MODELS, routeOf: (id: string) => id, admission: { held: () => undefined } };
  const errors = { capture: (_s: string, e: any) => { failures.push(e); return { id: "err", message: String(e?.message ?? e) }; }, recovered: () => {} };
  const engine = new Engine(store, new Bus(), providers as any, errors as any, join(dir, "spill"));
  const session = (model: string) => store.createSession({ title: "Fixture", model, workspace: dir }).id;
  // The turn has ended, and so has the summary a long context gets prepared after it.
  const idle = async (id: string) => {
    await engine.idle(id);
    for (let n = 0; n < 400 && (engine as any).preparing.size; n++) await Bun.sleep(5);
  };
  const line = (id: string) => lineage(store.events(id), store.session(id)!.head);
  return { store, engine, sent, failures, session, line, idle, dir };
}

const words = (n: number, w = "lorem ") => w.repeat(Math.ceil(n / w.length)).slice(0, n);

// A hook adds a note for the model while the request is built, after the turn counted its context.
const noteHook = (r: ReturnType<typeof rig>, id: string, bytes: number) => {
  let done = false;
  registerHooks({
    beforeRequest(s, req) {
      if (s.id !== id || req.purpose !== "turn" || done) return req;
      done = true;
      r.store.append(id, "note", { model: true, text: words(bytes, "memory ") });
      return { ...req, messages: toMessages(r.line(id)) };
    },
  });
};

test("what a hook adds counts: the turn compacts to fit and goes on; what cannot be reduced is refused", async () => {
  const r = rig();
  const history = (id: string) => {
    r.store.append(id, "user", { text: "read it" });
    r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(15_000) }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 6_000 } });
  };
  // 6,100 tokens measured, under the compaction line; the hook's 12 KB note takes the request over the window.
  const a = r.session(SMALL.id);
  history(a);
  noteHook(r, a, 12_000);
  r.engine.send(a, "go on");
  await r.idle(a);
  expect(r.sent.filter((s) => s.refused)).toEqual([]);
  expect(r.sent.map((s) => s.purpose)).toEqual(["summary", "turn"]);
  expect(r.store.events(a).find((e) => e.kind === "compaction")?.data.trigger).toBe("threshold");
  expect(r.store.events(a).at(-1)?.data.reason).toBe("end_turn");
  expect(JSON.stringify(r.sent.at(-1)!.messages)).toContain("memory memory");
  // A note larger than the window however its bytes are counted stays over it after the history is summarized.
  r.sent.length = 0;
  const b = r.session(SMALL.id);
  history(b);
  noteHook(r, b, 60_000);
  r.engine.send(b, "go on");
  await r.idle(b);
  expect(r.sent.filter((s) => s.purpose === "turn" || s.refused)).toEqual([]);
  expect(r.failures.at(-1)?.code).toBe("context_over_window");
  expect(r.store.events(b).findLast((e) => e.kind === "turn_end")?.data.reason).toBe("error");
});

const lastText = (req: any): string => (req.messages.at(-1).content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const text = (t: string, stop = "end_turn") => ({ blocks: [{ type: "text", text: t }], stop });

// Inside a turn, a summary that is cut at the output limit each time is said
// once and the turn goes on with the history whole. The same context is not
// summarized again by itself, on a later step or turn: each try reads all of
// it. Once a checkpoint lands, summaries are written as before.
test("a summary cut each time is asked for once per context, not on every step", async () => {
  let cut = true, turns = 0;
  const r = rig((req) => {
    if (req.purpose === "summary") return cut ? text("Goal: a summary the limit cut in the middle of a", "max_tokens") : text("WHOLE-SUMMARY");
    // The first three requests of the turn call a tool, so the turn takes four steps.
    return ++turns <= 3 ? { blocks: [{ type: "tool_use", id: `t${turns}`, name: "none", input: {} }], stop: "tool_use" } : undefined;
  });
  const id = r.session(SMALL.id);
  r.store.updateSession(id, { settings: { compact_at: 2_000 } });
  r.store.append(id, "user", { text: "read it" });
  r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(15_000) }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 6_000 } });
  r.engine.send(id, "go on");
  await r.idle(id);
  r.engine.send(id, "and again");
  await r.idle(id);
  const events = r.store.events(id);
  // One request and its two shorter retries, in two turns of five steps.
  expect(r.sent.filter((s) => s.purpose === "summary")).toHaveLength(3);
  expect(r.sent.filter((s) => s.purpose === "turn")).toHaveLength(5);
  expect(events.filter((e) => e.kind === "compaction")).toEqual([]);
  // Said once a turn, the second time from memory.
  const said = events.filter((e) => e.kind === "note" && e.data.kind === "compaction_failed");
  expect(said).toHaveLength(2);
  expect(said[1]!.data.text).toContain("compact with a focus that asks for less, switch to a model that writes longer replies, or clear the context");
  expect(events.filter((e) => e.kind === "turn_end").map((e) => e.data.reason)).toEqual(["end_turn", "end_turn"]);
  // The owner's own request is still tried; its checkpoint lets summaries be prepared again.
  cut = false;
  expect((await r.engine.compactNow(id)).data.summary).toBe("WHOLE-SUMMARY");
  r.sent.length = 0;
  r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(15_000) }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 6_000 } });
  r.engine.send(id, "once more");
  await r.idle(id);
  expect(r.sent.filter((s) => s.purpose === "summary")).toHaveLength(1);
  expect(r.store.events(id).filter((e) => e.kind === "compaction")).toHaveLength(2);
});

// The memory of a summary that could not be written whole belongs to the
// context it was tried on: a shorter branch is another context; at the window
// the turn gets one try by the way not yet tried (the transcript in parts);
// a summary prepared earlier is still applied.
test("a remembered failed summary holds for its own context, and leaves the window one try in parts", async () => {
  let cutOwn = true, cutParts = false;
  const r = rig((req) => {
    if (req.purpose !== "summary") return undefined;
    const own = req.messages.length > 1;
    return (own ? cutOwn : cutParts) ? text("cut in the middle of a", "max_tokens") : text(own ? "OWN-SUMMARY" : "PARTS-SUMMARY");
  });
  const reply = (id: string, total: number, bytes = 15_000) => r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(bytes) }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: total - 110 } });
  const summaries = () => r.sent.filter((s) => s.purpose === "summary");
  // A session whose summary at the line (2,000 tokens here) is cut each time: three requests, then remembered.
  const failing = async () => {
    const id = r.session(SMALL.id);
    r.store.updateSession(id, { settings: { compact_at: 2_000 } });
    r.store.append(id, "user", { text: "read it" });
    const early = reply(id, 900, 1_000);
    r.store.append(id, "user", { text: "and the rest" });
    const late = reply(id, 6_100, 13_000);
    r.sent.length = 0;
    r.engine.send(id, "go on");
    await r.idle(id);
    expect(summaries()).toHaveLength(3);
    r.sent.length = 0;
    return { id, early: early.id, late: late.id };
  };
  const checkpoints = (id: string) => r.line(id).filter((e) => e.kind === "compaction").map((e) => e.data.summary);

  // Another branch of the session, from an early reply: its context was never tried. It is summarized at its line.
  const a = await failing();
  r.store.updateSession(a.id, { head: a.early });
  reply(a.id, 6_100, 13_000);
  cutOwn = false;
  r.engine.send(a.id, "on the short branch");
  await r.idle(a.id);
  expect(checkpoints(a.id)).toEqual(["OWN-SUMMARY"]);

  // A summary prepared before the failure is applied at the line, with no request.
  cutOwn = true;
  const b = await failing();
  r.store.db.run("INSERT INTO prepared_summaries (session_id, covered, data, ts) VALUES (?, ?, ?, ?)", [b.id, b.late, JSON.stringify({ mode: "summary", summary: "PREPARED", owner_messages: [], auto: true, ahead: true, trigger: "threshold", covered: b.late, model: SMALL.id }), Date.now()]);
  r.engine.send(b.id, "again");
  await r.idle(b.id);
  expect(checkpoints(b.id)).toEqual(["PREPARED"]);
  expect(summaries()).toEqual([]);

  // At the window: one try, as a transcript in parts (the single request is not sent again).
  const c = await failing();
  reply(c.id, 10_050, 1_000);
  r.engine.send(c.id, "at the window");
  await r.idle(c.id);
  expect(checkpoints(c.id)).toEqual(["PARTS-SUMMARY"]);
  expect(summaries().every((s) => s.messages.length === 1)).toBe(true);
  expect(r.store.events(c.id).findLast((e) => e.kind === "turn_end")?.data.reason).toBe("end_turn");

  // The parts are cut too: the turn ends with the error and its code. The
  // next prompt takes the place of the one that was not sent, with no request,
  // so the context does not grow by a prompt a try; Continue asks the same prompt again.
  cutParts = true;
  const d = await failing();
  reply(d.id, 10_050, 1_000);
  r.engine.send(d.id, "at the window");
  await r.idle(d.id);
  const failed = r.line(d.id);
  expect(failed.findLast((e) => e.kind === "turn_end")?.data).toMatchObject({ reason: "error", code: "summary_truncated", steps: 0 });
  expect(summaries()).toHaveLength(3);
  r.sent.length = 0;
  r.engine.send(d.id, "once more");
  await r.idle(d.id);
  expect(r.line(d.id)).toHaveLength(failed.length);
  r.engine.resume(d.id);
  await r.idle(d.id);
  const now = r.line(d.id);
  expect(r.sent).toEqual([]);
  expect(now.filter((e) => e.kind === "turn_end").at(-1)?.data).toMatchObject({ reason: "error", code: "summary_truncated" });
  expect(now.filter((e) => e.kind === "user").map((e) => e.data.text).slice(-2)).toEqual(["go on", "once more"]);
  expect(r.store.events(d.id).filter((e) => e.kind === "user").map((e) => e.data.text)).toContain("at the window");
  expect(now.findLast((e) => e.kind === "error")?.data.message).toContain("or clear the context");
});

// A context counted from bytes alone can be counted far too high: the model's
// learned bytes a token come from tool-heavy sessions, prose runs near twice
// that. A first message that cannot be compacted is refused unsent only when
// it is over the window however its bytes are counted.
test("a long first message that fits is sent; one over the window at any count is not, and the next prompt takes its place", async () => {
  const r = rig();
  setRatio(SMALL.id, 1.5); // learned from dense sessions; the stand-in counts 2.5 bytes a token
  const a = r.session(SMALL.id);
  r.engine.send(a, words(20_000)); // 13,300 tokens by the learned ratio, 8,000 by the provider's count, in a window of 10,000
  await r.idle(a);
  expect(r.sent.filter((s) => s.purpose === "turn").map((s) => s.refused)).toEqual([false]);
  expect(r.store.events(a).findLast((e) => e.kind === "turn_end")?.data.reason).toBe("end_turn");
  // 60 KB is over the window at the most bytes a token a model is taken to have: not sent.
  r.sent.length = 0;
  const b = r.session(SMALL.id);
  r.engine.send(b, words(60_000));
  await r.idle(b);
  expect(r.sent.filter((s) => s.purpose === "turn")).toEqual([]);
  expect(r.store.events(b).findLast((e) => e.kind === "turn_end")?.data).toMatchObject({ reason: "error", code: "context_over_window", steps: 0 });
  // The prompt after it replaces it on the branch: the session is not left unusable.
  r.engine.send(b, "a short one instead");
  await r.idle(b);
  expect(r.line(b).filter((e) => e.kind === "user").map((e) => e.data.text)).toEqual(["a short one instead"]);
  expect(r.store.events(b).findLast((e) => e.kind === "turn_end")?.data.reason).toBe("end_turn");
});

// A summary request whose reply stopped because request and reply together
// passed the window is not asked for again shorter: the history is read as a
// transcript in parts instead.
test("a summary that filled the window is written from the transcript", async () => {
  const r = rig((req) => {
    if (req.purpose !== "summary") return undefined;
    return req.messages.length > 1 ? text("Goal: the window ended he", "model_context_window_exceeded") : text("FROM-THE-TRANSCRIPT");
  });
  const id = r.session(SMALL.id);
  r.store.append(id, "user", { text: "read it" });
  r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(15_000) }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 6_000 } });
  const cp = await r.engine.compactNow(id);
  expect(cp.data.summary).toBe("FROM-THE-TRANSCRIPT");
  // One request on the session's own messages, then one message a part.
  expect(r.sent.map((s) => s.messages.length)).toEqual([3, ...Array(cp.data.parts).fill(1)]);
});

// A history read as a transcript in parts. The summary of the parts so far
// goes with each next part: the request budget is the compaction share of the
// window, whatever size the model made that summary.
test("a long summary of the earlier parts and the next part fit the request budget", async () => {
  const budget = Math.floor(MID.context * 0.85);
  const long = (n: number) => `## Story\n${words(n, "carried ")}`;
  const imported = (r: ReturnType<typeof rig>) => {
    const id = r.session(MID.id);
    for (let n = 0; n < 8; n++) {
      r.store.append(id, "user", { text: `step ${n}` });
      r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(15_000, `line ${n}\n`) }], stop: "end_turn" });
    }
    return id;
  };
  const partOf = (req: any) => Number(lastText(req).match(/this is part (\d+)/)?.[1] ?? 0);
  // What a request holds besides the system prompt and the part prompt's own
  // words. The system prompt's size is the machine's (the skills in the home
  // folder are listed in it), so the long summaries are sized from the room
  // it leaves, not in fixed bytes.
  const probe = rig();
  await probe.engine.compactNow(imported(probe));
  const room = Math.floor(budget * 2.5) - probe.sent[0]!.system - Buffer.byteLength(partPrompt("", 0, 2, " ", 1));
  // A long first summary leaves 8 KB for the next part. Later short summaries restore the original room.
  const plans: { requests: number; done: number; input_tokens: number }[] = [];
  const r = rig((req) => {
    const status = r.engine.statusOf(a);
    if (status.kind === "compacting" && status.plan) plans.push(status.plan);
    // The first request reports no input usage. Its estimate still contributes to the live total.
    return partOf(req) === 1 ? { ...text(long(room - 8_000)), usage: { input: 0, cache_read: 0 } } : undefined;
  });
  const a = imported(r);
  const cp = await r.engine.compactNow(a);
  expect(r.sent.filter((s) => s.refused)).toEqual([]);
  expect(Math.max(...r.sent.map((s) => s.tokens))).toBeLessThanOrEqual(budget);
  expect(cp.data.parts).toBe(probe.sent.length + 1);
  const read = (s: Sent) => lastText({ messages: s.messages }).match(/<transcript[^>]*>\n([\s\S]*?)<\/transcript>/)![1]!;
  expect(r.sent.map(read).join("")).toBe(probe.sent.map(read).join(""));
  expect(plans[0]?.requests).toBe(probe.sent.length);
  expect(plans[1]?.requests).toBe(cp.data.parts);
  expect(plans[1]!.input_tokens).toBeGreaterThan(plans[0]!.input_tokens);
  const sentTokens = r.sent.reduce((n, s) => n + s.tokens, 0);
  expect(Math.abs(plans.at(-1)!.input_tokens - sentTokens) / sentTokens).toBeLessThan(0.02);
  expect(cp.data.summary).toBe("SUMMARY");
  expect(lastText({ messages: r.sent[1]!.messages })).toContain("carried carried");

  // A summary that leaves no room for a part is asked for again, shorter.
  // Under the smallest part (2 KB) is left.
  const tooLong = long(room - 1_000);
  const r2 = rig((req) => (partOf(req) === 1 ? text(tooLong) : undefined));
  const b = imported(r2);
  expect((await r2.engine.compactNow(b)).data.summary).toBe("SUMMARY");
  expect(lastText({ messages: r2.sent[1]!.messages })).toContain("too long to go with the next part");
  expect(r2.sent.filter((s) => s.refused)).toEqual([]);
  expect(Math.max(...r2.sent.map((s) => s.tokens))).toBeLessThanOrEqual(budget);

  // Each part has its own retries: a cut on three different parts is three second requests, and the summary is kept.
  const cutOnce = new Set<number>();
  let finalPlan;
  const r4 = rig((req) => {
    const k = partOf(req);
    const status = r4.engine.statusOf(d);
    if (status.kind === "compacting") finalPlan = status.plan;
    if (req.purpose !== "summary" || k > 3 || cutOnce.has(k)) return undefined;
    cutOnce.add(k);
    return text("cut in the middle of a", "max_tokens");
  });
  const d = imported(r4);
  const whole = await r4.engine.compactNow(d);
  expect(whole.data.summary).toBe("SUMMARY");
  expect(finalPlan).toMatchObject({ requests: r4.sent.length, done: r4.sent.length - 1 });
  expect(r4.sent).toHaveLength(whole.data.parts + 3);

  // One that stays too long: a bounded number of requests, then the branch is left as it was.
  const r3 = rig((req) => (req.purpose === "summary" ? text(tooLong) : undefined));
  const c = imported(r3);
  const head = r3.store.session(c)!.head;
  await expect(r3.engine.compactNow(c)).rejects.toMatchObject({ code: "summary_too_long", status: 409 });
  expect(r3.sent).toHaveLength(3);
  expect(r3.sent.filter((s) => s.refused)).toEqual([]);
  expect(r3.store.events(c).filter((e) => e.kind === "compaction")).toEqual([]);
  expect(r3.store.session(c)!.head).toBe(head);
});

// Cache warmth, on a fake clock: what counts as a request that kept this
// context's cache alive on the model's route decides when the idle summary is
// prepared and whether a turn that comes back finds the cache cold.
test("cache warmth follows the route and prefix a request used", async () => {
  const { setSystemTime } = await import("bun:test");
  const MIN = 60_000;
  const T0 = Date.UTC(2026, 0, 1);
  const r = rig();
  const usage = (u: Record<string, number>) => ({ input: 10, output: 2_000, cache_read: 0, cache_write: 0, ...u });
  // A long context whose first reply wrote the cache for an hour at T0, then what `later` adds at minute 50.
  const at = async (later?: (id: string, covered: string) => void, nowMin = 70) => {
    setSystemTime(new Date(T0));
    const id = r.session(BIG.id);
    r.store.updateSession(id, { settings: { compact_at: 2_000 } });
    r.store.append(id, "user", { text: "read the big file" });
    const reply = r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(8_000) }], model: BIG.id, stop: "end_turn", usage: usage({ cache_write: 9_000, cache_write_1h: 9_000 }) });
    setSystemTime(new Date(T0 + 50 * MIN));
    later?.(id, reply.id);
    setSystemTime(new Date(T0 + nowMin * MIN));
    const st = await (r.engine as any).step(r.store.session(id), BIG.id);
    // The delay the idle timer is set with (the timer itself is not left running).
    let delay: number | undefined;
    const real = globalThis.setTimeout;
    (globalThis as any).setTimeout = (_f: unknown, ms: number) => { delay = ms; return real(() => {}, 0); };
    try { (r.engine as any).scheduleIdle(id, st); } finally { globalThis.setTimeout = real; }
    return { cold: (r.engine as any).cacheCold(id, r.line(id), st) as boolean, idleIn: delay === undefined ? undefined : Math.round(delay / MIN) };
  };
  const prepared = (data: Record<string, unknown>) => (id: string, covered: string) =>
    r.store.db.run("INSERT INTO prepared_summaries (session_id, covered, data, ts) VALUES (?, ?, ?, ?)", [id, covered, JSON.stringify({ mode: "summary", summary: "s", model: BIG.id, prepared_ms: Date.now(), ...data }), Date.now()]);
  const reply = (model: string, u: Record<string, number>) => (id: string) => {
    r.store.append(id, "user", { text: "more" });
    r.store.append(id, "assistant", { blocks: [{ type: "text", text: "ok" }], model, stop: "end_turn", usage: usage(u) });
  };
  try {
    // Nothing since minute 0. At minute 56 the cache is warm and its idle summary is due at once;
    // at minute 70 the hour has passed, and no idle summary is prepared from a cache that is gone.
    expect(await at(undefined, 56)).toEqual({ cold: false, idleIn: 0 });
    expect(await at()).toEqual({ cold: true, idleIn: undefined });
    // A summary prepared from a transcript sent another prefix: the cache it read is not this context's.
    expect((await at(prepared({ parts: 3, usage: usage({ cache_read: 500, cache_write: 100 }) }))).cold).toBe(true);
    // One on the session's own request that reported no cache activity read nothing either.
    expect((await at(prepared({ usage: usage({}) }))).cold).toBe(true);
    // One on the session's own request that read the cache kept it alive.
    expect((await at(prepared({ usage: usage({ cache_read: 9_000, cache_write: 200 }) }))).cold).toBe(false);
    // A reply with no reported cache activity, and another model's reply, do not move the clock.
    expect(await at(reply(BIG.id, {}))).toEqual({ cold: true, idleIn: undefined });
    expect(await at(reply(SMALL.id, { cache_read: 9_000 }))).toEqual({ cold: true, idleIn: undefined });
    // A cache hit on the same prefix does: warm until minute 110, the idle summary due 6 minutes before.
    expect(await at(reply(BIG.id, { cache_read: 9_000 }))).toEqual({ cold: false, idleIn: 34 });
  } finally {
    setSystemTime();
  }
});

// A daemon that starts sets the idle timers of the sessions used in the last
// hour from what each kept when it last ended a turn: no session's events are
// read. One whose branch changed since (a note, another branch shown) is read
// once, and its facts are kept again.
test("a restart sets the idle timers from kept facts and reads no session's events", async () => {
  const { setSystemTime, spyOn } = await import("bun:test");
  const MIN = 60_000;
  const T0 = Date.UTC(2026, 0, 1);
  const r = rig();
  const real = globalThis.setTimeout;
  // The delays the idle timers are set with (no timer is left running).
  const timers = async (f: () => unknown) => {
    const out: number[] = [];
    // (The timers of minutes: the store's own half-second timer for its side rows is not one of them.)
    (globalThis as any).setTimeout = (_f: unknown, ms: number) => { if (ms >= 1000) out.push(Math.round(ms / MIN)); return real(() => {}, 0); };
    try { await f(); } finally { globalThis.setTimeout = real; }
    return out;
  };
  try {
    setSystemTime(new Date(T0));
    const usage = { input: 10, output: 2_000, cache_read: 0, cache_write: 9_000, cache_write_1h: 9_000 };
    const long = r.session(BIG.id);
    r.store.updateSession(long, { settings: { compact_at: 2_000 } });
    r.store.append(long, "user", { text: "read the big file" });
    r.store.append(long, "assistant", { blocks: [{ type: "text", text: words(8_000) }], model: BIG.id, stop: "end_turn", usage });
    const short = r.session(BIG.id);
    r.store.append(short, "user", { text: "hello" });
    r.store.append(short, "assistant", { blocks: [{ type: "text", text: "ok" }], model: BIG.id, stop: "end_turn", usage: { ...usage, cache_write: 20, cache_write_1h: 20, output: 5 } });
    // The turns end at minute 20: the long context's summary is due at minute 54, the short one gets none.
    setSystemTime(new Date(T0 + 20 * MIN));
    for (const id of [long, short]) {
      const st = await (r.engine as any).step(r.store.session(id), BIG.id);
      expect(await timers(() => (r.engine as any).scheduleIdle(id, st))).toEqual(id === long ? [34] : []);
    }
    // Another daemon on the same store, at minute 30.
    const next = new Engine(r.store, new Bus(), (r.engine as any).providers, (r.engine as any).errors, join(r.dir, "spill"));
    setSystemTime(new Date(T0 + 30 * MIN));
    const read = spyOn(r.store, "lineage");
    const all = spyOn(r.store, "events");
    expect(await timers(() => next.resumeIdle())).toEqual([24]);
    expect(read).toHaveBeenCalledTimes(0);
    expect(all).toHaveBeenCalledTimes(0);
    // The branch changed outside a turn: that session is read once, and not again at the next start.
    r.store.append(long, "note", { text: "a job ended" });
    expect(await timers(() => next.resumeIdle())).toEqual([24]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await timers(() => next.resumeIdle())).toEqual([24]);
    expect(read).toHaveBeenCalledTimes(1);
    // Past the hour the cache is gone: no summary is prepared from it.
    setSystemTime(new Date(T0 + 70 * MIN));
    r.store.db.run("UPDATE sessions SET updated = ?", [Date.now()]);
    expect(await timers(() => next.resumeIdle())).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRestore();
    all.mockRestore();
  } finally {
    globalThis.setTimeout = real;
    setSystemTime();
  }
});

// A session another harness runs (src/integrations/outside/service.ts) is not Keel's to compact: a
// start reads none of its events and sets it no timer, however long its copied context.
test("a restart sets no idle timer for a session another harness runs", async () => {
  const { spyOn } = await import("bun:test");
  const r = rig();
  const real = globalThis.setTimeout;
  const out: number[] = [];
  const usage = { input: 10, output: 2_000, cache_read: 0, cache_write: 9_000, cache_write_1h: 9_000 };
  const id = r.session(BIG.id);
  r.store.updateSession(id, { settings: { compact_at: 2_000 }, outside: { harness: "claude", source_id: "c1", state: "done", since: Date.now(), files: 0, failures: 0 } });
  r.store.append(id, "user", { text: "read the big file" });
  r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(8_000) }], model: BIG.id, stop: "end_turn", usage });
  const next = new Engine(r.store, new Bus(), (r.engine as any).providers, (r.engine as any).errors, join(r.dir, "spill"));
  const read = spyOn(r.store, "lineage");
  (globalThis as any).setTimeout = (_f: unknown, ms: number) => { if (ms >= 1000) out.push(ms); return real(() => {}, 0); };
  try { await next.resumeIdle(); } finally { globalThis.setTimeout = real; }
  expect(out).toEqual([]);
  expect(read).toHaveBeenCalledTimes(0);
  read.mockRestore();
});

// Bedrock's throttle counts tokens in the words of an overflow: the request is sent again as it was,
// and neither the history nor what the model's bytes were learned to weigh is touched.
test("a throttle that says too many tokens is waited out, not compacted", async () => {
  let refused = false;
  const r = rig((req) => {
    if (refused || req.purpose !== "turn") return;
    refused = true;
    throw classify("Bedrock", 429, new Headers({ "x-amzn-errortype": "ThrottlingException" }), JSON.stringify({ message: "Too many tokens, please wait before trying again." }));
  });
  const id = r.session(BIG.id);
  r.store.append(id, "user", { text: "read it" });
  r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(160_000) }], model: BIG.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 64_000 } });
  r.engine.send(id, "go on");
  await r.idle(id);
  const turns = r.sent.filter((s) => s.purpose === "turn");
  expect(turns).toHaveLength(2);
  expect(turns[1]!.messages).toEqual(turns[0]!.messages);
  expect(r.store.events(id).some((e) => e.kind === "compaction")).toBe(false);
  expect(bytesPerToken(BIG.id)).toBeGreaterThan(2);
  expect(r.store.events(id).at(-1)?.data.reason).toBe("end_turn");
});

// Every reply moves a model's learned bytes a token a little. The store keeps
// it for the next daemon, written when it moved by a hundredth, not at each step.
test("a learned ratio is written when it has moved by a hundredth, and at once after a refusal", () => {
  const r = rig();
  const e = r.engine as any;
  const written = () => r.store.db.query<{ ratio: number }, []>("SELECT ratio FROM token_ratios WHERE model = 'ctx:probe'").get()?.ratio;
  e.keepRatio("ctx:probe", 3);
  expect(written()).toBe(3);
  for (const v of [3.01, 2.98, 3.029]) e.keepRatio("ctx:probe", v);
  expect(written()).toBe(3);
  e.keepRatio("ctx:probe", 3.031);
  expect(written()).toBe(3.031);
  e.keepRatio("ctx:probe", 3.04, true);
  expect(written()).toBe(3.04);
  // The next daemon on the store starts from what was written, and holds the same bound.
  const next = new Engine(r.store, new Bus(), (r.engine as any).providers, (r.engine as any).errors, join(r.dir, "spill")) as any;
  expect(bytesPerToken("ctx:probe")).toBe(3.04);
  next.keepRatio("ctx:probe", 3.05);
  expect(written()).toBe(3.04);
});

// A start no longer builds a request for each session used in the last hour,
// so the build panel compares those with this build when it is asked.
test("the build panel compares the sessions used in the last hour when it is asked", async () => {
  const r = rig();
  const recent = r.session(BIG.id), old = r.session(BIG.id);
  for (const id of [recent, old]) {
    r.store.append(id, "user", { text: "hello" });
    await (r.engine as any).step(r.store.session(id), BIG.id);
  }
  // Both were last compared by another build; one was not used for two hours.
  r.store.db.run("UPDATE session_pins SET checked = 'an-earlier-build'");
  r.store.db.run("UPDATE sessions SET updated = ? WHERE id = ?", [Date.now() - 2 * 3_600_000, old]);
  const next = new Engine(r.store, new Bus(), (r.engine as any).providers, (r.engine as any).errors, join(r.dir, "spill")) as any;
  expect(next.pins.open().unknown.sort()).toEqual([recent, old].sort());
  await next.resumeIdle();
  expect(next.pins.open().unknown).toHaveLength(2);
  expect((await next.buildPins()).unknown).toBe(1);
  expect(next.pins.open().unknown).toEqual([old]);
  expect(r.failures).toEqual([]);
});

// The owner's compaction has no turn to stop. A summary request that never answers is ended by Stop:
// the status clears, nothing is stored, the head stays, and the session takes a message again.
test("a compaction the owner asked for is stopped by Stop: nothing stored, nothing failed, the session goes on", async () => {
  let hung = true, aborted = 0;
  const r = rig((req) => {
    if (req.purpose !== "summary" || !hung) return undefined;
    return new Promise((_, reject) => req.signal.addEventListener("abort", () => { aborted++; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }));
  });
  const id = r.session(SMALL.id);
  r.store.append(id, "user", { text: "read it" });
  r.store.append(id, "assistant", { blocks: [{ type: "text", text: words(15_000) }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 6_000 } });
  const head = r.store.session(id)!.head, events = r.store.events(id).length;
  const pending = r.engine.compactNow(id).then(() => "done", (e) => e);
  for (let n = 0; n < 200 && !r.sent.some((s) => s.purpose === "summary"); n++) await Bun.sleep(5);
  expect(r.engine.statusOf(id).kind).toBe("compacting");
  const t0 = Date.now();
  await r.engine.interrupt(id, "owner");
  const end = await pending;
  expect(Date.now() - t0).toBeLessThan(1_000);
  expect(end).toMatchObject({ status: 409, code: "stopped", stopped_by: "owner" });
  expect(aborted).toBe(1);
  expect(r.engine.statusOf(id).kind).toBe("idle");
  expect(r.store.session(id)!.head).toBe(head);
  expect(r.store.events(id)).toHaveLength(events);
  expect(r.failures).toEqual([]);
  // A stop with nothing to stop changes nothing, and the next request is the session's own.
  await r.engine.interrupt(id, "owner");
  hung = false;
  expect((await r.engine.compactNow(id)).kind).toBe("compaction");
  r.engine.send(id, "go on");
  await r.idle(id);
  expect(r.store.events(id).findLast((e) => e.kind === "turn_end")?.data.reason).toBe("end_turn");
});

// A checkpoint names what still runs, from the session's state and not from the model's summary.
test("a compaction lists the live agents and background commands, and nothing when none run", async () => {
  const { startJob, stopJob } = await import("../tools/jobs.ts");
  const { summaryMessage } = await import("./compact.ts");
  const r = rig();
  r.store.db.run("CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, parent_id TEXT, session_id TEXT, title TEXT, type TEXT, model TEXT, background INTEGER, status TEXT, created INTEGER)");
  const history = (id: string) => {
    r.store.append(id, "user", { text: "read it" });
    r.store.append(id, "assistant", { blocks: [{ type: "text", text: "done" }], model: SMALL.id, stop: "end_turn", usage: { input: 10, cache_read: 100, cache_write: 0, output: 60 } });
  };
  const quiet = r.session(SMALL.id);
  history(quiet);
  const none = await r.engine.compactNow(quiet);
  expect(none.data.running_text).toBeUndefined();
  expect(JSON.stringify(summaryMessage(none.data))).not.toContain("Still running");

  const id = r.session(SMALL.id);
  history(id);
  const add = (n: string, status: string) => r.store.db.run("INSERT INTO agents VALUES (?, ?, ?, ?, 'general', 'm', 1, ?, ?)", [n, id, `s-${n}`, `task of ${n}`, status, Date.now()]);
  add("ag-one", "running"); add("ag-two", "waiting"); add("ag-done", "completed");
  const job = startJob({ sessionId: id, command: "sleep 30", cwd: r.dir, logDir: join(r.dir, "jobs"), background: true });
  const front = startJob({ sessionId: id, command: "sleep 31", cwd: r.dir, logDir: join(r.dir, "jobs"), background: false });
  try {
    const cp = await r.engine.compactNow(id);
    const text = JSON.stringify(summaryMessage(cp.data));
    expect(cp.data.running_text).toContain("ag-one running: task of ag-one");
    expect(cp.data.running_text).toContain("ag-two waiting: task of ag-two");
    expect(cp.data.running_text).toContain(`${job.id} since`);
    expect(cp.data.running_text).toContain("sleep 30");
    expect(cp.data.running_text).not.toContain("ag-done");
    expect(cp.data.running_text).not.toContain("sleep 31");
    expect(text.split("Still running at this compaction").length).toBe(2);
  } finally { stopJob(job); stopJob(front); }
});

// Clearing at a cold point (src/engine/cold-clear.ts): a session whose tree runs it sends old results as stubs
// when the cache has surely lapsed, the same bytes on every later request; a warm one, and one whose tree does
// not run it, are sent whole.
test("a lapsed cache clears old results once; a warm one and a tree that does not run it send them whole", async () => {
  const { setSystemTime } = await import("bun:test");
  const MIN = 60_000;
  const T0 = Date.UTC(2026, 0, 1);
  const r = rig();
  const usage = { input: 10, output: 200, cache_read: 0, cache_write: 90_000, cache_write_1h: 90_000 };
  const history = (setting: boolean | undefined, machine?: string) => {
    setSystemTime(new Date(T0));
    const id = r.session(BIG.id);
    if (machine && !r.store.columnExists("sessions", "machine")) r.store.migrate("ALTER TABLE sessions ADD COLUMN machine TEXT"); // the fleet adds it in the daemon
    if (machine) r.store.db.query("UPDATE sessions SET machine = ? WHERE id = ?").run(machine, id);
    if (setting !== undefined) r.store.updateSession(id, { settings: { cold_clear: setting } });
    r.store.append(id, "user", { text: "explore the repo" });
    for (let i = 0; i < 14; i++) {
      r.store.append(id, "assistant", { blocks: [{ type: "tool_use", id: `t${i}`, name: "Read", input: { file_path: `/repo/f${i}.ts` } }], model: BIG.id, stop: "tool_use", usage });
      r.store.append(id, "tool_result", { results: [{ type: "tool_result", tool_use_id: `t${i}`, content: words(6_000, `file${i} `) }] });
    }
    r.store.append(id, "assistant", { blocks: [{ type: "text", text: "that is the layout" }], model: BIG.id, stop: "end_turn", usage });
    return id;
  };
  const wholeRead = (req: any) => (req.messages as Message[]).flatMap((m) => m.content as any[]).filter((b) => b.type === "tool_result" && typeof b.content === "string" && b.content.length > 5_000).length;
  const notes = (id: string) => r.store.events(id).filter((e) => e.kind === "note" && e.data.kind === "cleared");
  try {
    // Warm (minute 30 of a one-hour cache) and cold (minute 70), the tree running it.
    const warm = history(true);
    setSystemTime(new Date(T0 + 30 * MIN));
    r.engine.send(warm, "and the tests?");
    await r.idle(warm);
    expect(notes(warm)).toEqual([]);
    expect(wholeRead(r.sent.at(-1))).toBe(14);

    const cold = history(true);
    // Above this line before clearing, below it with the four old results shortened.
    r.store.updateSession(cold, { settings: { cold_clear: true, compact_at: 80_000 } });
    setSystemTime(new Date(T0 + 70 * MIN));
    r.engine.send(cold, "and the tests?");
    await r.idle(cold);
    expect(notes(cold)).toHaveLength(1);
    expect(r.store.events(cold).some((e) => e.kind === "compaction")).toBe(false);
    expect(notes(cold)[0]!.data.ids).toEqual(["t0", "t1", "t2", "t3"]);
    expect(wholeRead(r.sent.at(-1))).toBe(10);
    expect(existsSync(join(r.dir, "spill", cold, "cleared", "t0.txt"))).toBe(true);
    const first = JSON.stringify(r.sent.at(-1)!.messages);
    expect(first).toContain("the result of Read /repo/f0.ts, 6,000 characters");
    // A minute later: the same stubs, the same bytes up to where the new words begin, and no second note.
    setSystemTime(new Date(T0 + 71 * MIN));
    r.engine.send(cold, "and the docs?");
    await r.idle(cold);
    expect(notes(cold)).toHaveLength(1);
    const second = JSON.stringify(r.sent.at(-1)!.messages);
    expect(second.startsWith(first.slice(0, first.indexOf("and the tests?")))).toBe(true);

    // A session whose calls ran on another machine: the stubs would name files on this one, so its results stay.
    const far = history(true, "far-box");
    setSystemTime(new Date(T0 + 70 * MIN));
    r.engine.send(far, "and the tests?");
    await r.idle(far);
    expect(notes(far)).toEqual([]);
    expect(wholeRead(r.sent.at(-1))).toBe(14);

    // A link in the place of the folder the results go to: nothing is written where it leads, and they stay.
    const linked = history(true), theirs = join(r.dir, "theirs");
    mkdirSync(theirs);
    mkdirSync(join(r.dir, "spill", linked), { recursive: true });
    symlinkSync(theirs, join(r.dir, "spill", linked, "cleared"));
    setSystemTime(new Date(T0 + 70 * MIN));
    r.engine.send(linked, "and the tests?");
    await r.idle(linked);
    expect([notes(linked), readdirSync(theirs)]).toEqual([[], []]);

    // The same lapse, a tree that does not run it (nothing set, or switched off): whole.
    for (const setting of [undefined, false]) {
      setSystemTime(new Date(T0));
      const id = history(setting);
      setSystemTime(new Date(T0 + 70 * MIN));
      r.engine.send(id, "and the tests?");
      await r.idle(id);
      expect(notes(id)).toEqual([]);
      expect(wholeRead(r.sent.at(-1))).toBe(14);
    }
  } finally {
    setSystemTime();
  }
});

// The check of a summary's quotes that the read thread gave no answer to in its time would hold the loop as long:
// it is not made there. One whose thread failed otherwise is.
test("a summary check that ran out of time on the read thread is not made again on the loop", async () => {
  for (const code of ["read_silent", undefined]) {
    const r = rig((req) => req.purpose === "summary" ? { blocks: [{ type: "text", text: '## Statements\n- owner: "Never push to main."\n\n## Story\nThe export works.' }], stop: "end_turn" } : undefined);
    const id = r.session(BIG.id);
    r.engine.send(id, "Export it. Never push to main.");
    await r.idle(id);
    r.store.settleOff = async () => { throw Object.assign(new Error("the read thread failed"), { code }); };
    const cp = await r.engine.compactNow(id);
    expect(cp.data.summary).toContain("The export works.");
    expect(cp.data.statements).toEqual(code ? [] : [{ by: "owner", text: "Never push to main.", kind: "standing" }]);
    expect(cp.data.owner_messages).toEqual(["Export it. Never push to main."]);
  }
});

test("a summary of headings with nothing under them takes nothing's place", async () => {
  const r = rig((req) => req.purpose === "summary" ? { blocks: [{ type: "text", text: "## Statements\n\n## Story\n" }], stop: "end_turn" } : undefined);
  const id = r.session(BIG.id);
  r.engine.send(id, "Export it.");
  await r.idle(id);
  await expect(r.engine.compactNow(id)).rejects.toThrow("the model wrote no summary");
  expect(r.store.events(id).some((e) => e.kind === "compaction")).toBe(false);
});

test("a summary with no story takes nothing's place, whatever statements the session carries", async () => {
  let summary = '## Statements\n- owner: "Never push to main."\n\n## Story\nThe export works.';
  const r = rig((req) => req.purpose === "summary" ? { blocks: [{ type: "text", text: summary }], stop: "end_turn" } : undefined);
  const id = r.session(BIG.id);
  r.engine.send(id, "Export it. Never push to main.");
  await r.idle(id);
  await r.engine.compactNow(id);
  r.engine.send(id, "Go on.");
  await r.idle(id);
  for (summary of [
    "## Statements\n\n## Requests\n\n## Story\n",
    '## Statements\n- owner: "Never push to main."\n',
    "Here is the summary:\n\n## Statements\n\n## Story\n1. Goal:\n4. **State:**\n",
  ]) await expect(r.engine.compactNow(id)).rejects.toThrow("the model wrote no summary");
  expect(r.store.events(id).filter((e) => e.kind === "compaction").length).toBe(1);
  summary = '## Statements\n- owner: "Never push to main."\n\n1. Goal: ship the export\n4. State: next the tests';
  expect((await r.engine.compactNow(id)).data.summary).toEndWith('- owner: "Never push to main."\n\n## Story\n1. Goal: ship the export\n4. State: next the tests');
});
