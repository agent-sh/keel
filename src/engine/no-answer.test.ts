// A reply with no answer in it: which replies count, when silence is right, and what the turn does. The pure
// rules, then the real engine and store with a model that answers from the test.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { patchSettings } from "../admin/settings.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import type { StoredEvent } from "../core/types.ts";
import { Outages } from "../providers/outage.ts";
import { allHooks, registerHooks } from "./hooks.ts";
import { MAX_RECOVERIES, endWords, missedInRow, missedReply, nudge, owesAnswer, wordsBefore } from "./no-answer.ts";
import { Engine, toMessages } from "./turn.ts";

const TOOLS = [{ name: "exec_command", input_schema: { required: ["cmd"] } }, { name: "Read" }];
const text = (t: string) => ({ type: "text" as const, text: t });
const think = (t: string) => ({ type: "thinking" as const, thinking: t, signature: "s" });
const missed = (blocks: any[], stop = "end_turn") => missedReply({ blocks, stop }, TOOLS);
const FN = "<function=Read>\n<parameter=path>\na.txt\n</parameter>\n</function>";

test("a reply that is empty, thinking alone or ends in a call written as text is told apart from an answer", () => {
  for (const blocks of [[], [text("")], [text(" \n\t")]]) expect(missed(blocks)).toEqual({ kind: "empty" });
  expect(missed([], "tool_use")).toEqual({ kind: "empty" });
  expect(missed([think("Let me see.")])).toEqual({ kind: "thinking" });
  expect(missed([think(""), text("\n")])).toEqual({ kind: "thinking" });
  expect(missed([{ type: "redacted_thinking", data: "x" }])).toEqual({ kind: "thinking" });
  const read = { kind: "text_call" as const, tool: "Read" };
  for (const said of [FN, `<tool_call>\n${FN}\n</tool_call>`, `${FN}\n</tool_call>`, `I will look.\n\n<tool_call>${FN}</tool_call>\n`,
    `<tool_call>\n{"name": "Read", "arguments": {"path": "a"}}\n</tool_call>`, `<tool_call>{"arguments": {"name": "x"}, "name": "read_file"}</tool_call>`,
    `<tool_call>\n{"name": "Read", "arguments": {"path": "a`, "<function=Read>\n<parameter=path>\na", `${FN}\n${FN}`,
    // What the call carries may hold a fence and the tags of an example of its own.
    "```\nan example\n```\n<function=Read>\n<parameter=path>\n```js\nx\n```\n</parameter>\n</function>"]) expect([said, missed([text(said)])]).toEqual([said, read]);
  expect(missed([think(`I need it.\n${FN}`)])).toEqual(read);
  // The offered tool's own name, matched as a call of another harness's name is.
  expect(missed([text('<tool_call>{"name": "bash", "arguments": {"command": "ls"}}</tool_call>')])).toEqual({ kind: "text_call", tool: "exec_command" });

  for (const said of ["Done.", `\`\`\`\n${FN}\n\`\`\``, `\`\`\`\n${FN}`, `${FN}\n\nThat is how a call looks.`, `Write it as ${FN}`, FN.replaceAll("Read", "Launch"),
    "<tool_call>\nis the tag it uses", "<tool_call>\n{}\n</tool_call>"]) expect([said, missed([text(said)])]).toEqual([said, undefined]);
  // An answer beside thinking that quotes a call, a real call, and the stops with a path of their own.
  expect(missed([think(FN), text("Done.")])).toBeUndefined();
  expect(missed([text(FN), { type: "tool_use", id: "c", name: "Read", input: {} }], "tool_use")).toBeUndefined();
  for (const stop of ["max_tokens", "refusal", "pause_turn", "model_context_window_exceeded", "incomplete"]) expect(missed([], stop)).toBeUndefined();

  expect(wordsBefore(`I will look.\n\n<tool_call>\n${FN}\n</tool_call>`)).toBe("I will look.");
  expect(wordsBefore(`One.\n${FN}\n${FN}`)).toBe("One.");
});

test("a text of nothing but openers is read in time", () => {
  for (const s of ["<tool_call>\n", "<tool_call>\n{\n", "```\n", "<function=Read>\n"]) {
    const t0 = performance.now();
    missed([text(s.repeat(64 * 1024 / s.length))]);
    expect(performance.now() - t0).toBeLessThan(1_000);
  }
});

const ev = (kind: StoredEvent["kind"], data: any = {}): StoredEvent => ({ id: Bun.randomUUIDv7(), session_id: "s", seq: 0, parent: null, kind, data, ts: 0 });
const said = (t: string, more = {}) => ev("assistant", { blocks: t ? [text(t)] : [], stop: "end_turn", ...more });
const none = said("", { missed: { kind: "empty" } });
const asks = ev("user", { text: "go" }), start = ev("turn_start"), end = (reason: string) => ev("turn_end", { reason });
const again = ev("user", { text: "[harness] again", origin: "harness", nudge: "empty" });

test("replies with no answer are counted in a row across a restart and a compaction, up to anything else", () => {
  expect(missedInRow([asks, start, none])).toBe(1);
  expect(missedInRow([asks, start, none, again, none, end("restart"), ev("user", { text: "[harness] restarted", origin: "restart" }), start, ev("compaction", { mode: "summary" }), ev("note", {}), none])).toBe(3);
  expect(missedInRow([asks, start, none, again, none, ev("user", { text: "do it", origin: "steer" }), none])).toBe(1);
  expect(missedInRow([asks, start, none, again, said("Looking."), none])).toBe(1);
  // A Resume after the turn ended starts a new row.
  expect(missedInRow([asks, start, none, again, none, again, none, end("no_answer"), ev("user", { text: "[harness] resumed", origin: "harness" }), start, none])).toBe(1);
});

test("an answer is owed since the last input that asks, and a notice asks for nothing", () => {
  const notice = ev("user", { text: "[harness] job j1 ended", kind: "harness" }), report = ev("user", { text: "report", kind: "subagent" });
  expect(owesAnswer([asks, start])).toBe(true);
  expect(owesAnswer([asks, start, said("Done."), end("end_turn"), notice, start])).toBe(false);
  expect(owesAnswer([asks, start, said("Done."), end("end_turn"), ev("user", { kind: "wait", outcome: "event" }), start])).toBe(false);
  expect(owesAnswer([asks, start, said("Done."), end("end_turn"), report, start])).toBe(true);
  expect(owesAnswer([asks, start, said("Done."), end("end_turn"), ev("user", { kind: "wait", outcome: "fired" }), start])).toBe(true);
  // A Resume is a notice, and the turn it continues left no answer: cut at the limit, marked, or stopped.
  const resume = ev("user", { text: "[harness] The previous turn was stopped", origin: "harness" });
  for (const last of [said("Part", { stop: "max_tokens" }), said("Part", { stop: "interrupted" }), said(FN, { missed: { kind: "text_call", tool: "Read" } })]) expect(owesAnswer([asks, start, last, end("interrupted"), resume, start])).toBe(true);
});

test("a marked reply is sent as an unmarked one", () => {
  const line = (more: object) => [asks, start, ev("assistant", { blocks: [think("hm")], stop: "end_turn", ...more }), again];
  expect(JSON.stringify(toMessages(line({ missed: { kind: "thinking" } })))).toBe(JSON.stringify(toMessages(line({}))));
});

// ---- the turn
const dirs: string[] = [];
const hooks = allHooks().length;
afterEach(() => { allHooks().length = hooks; patchSettings({ sessions: { ask_again: true } }); });
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// (A model of its own: what an engine learns of a model's tokens is kept for the process.)
const MODEL = { id: "silent:m", provider: "p", model: "m", name: "M", family: "other", context: 100_000, output: 2_000, efforts: [], billing: "unknown" };
const reply = (blocks: unknown[], stop = "end_turn") => ({ blocks, usage: { input: 1_000, output: 10, cache_read: 0, cache_write: 0 }, stop, model: "m" });
function rig(answer: (n: number, tools: { name: string }[]) => unknown, settings = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "no-answer-"));
  dirs.push(dir);
  const store = new Store(dir);
  const requests: any[][] = [];
  const provider = { id: "p", available: () => true, list: async () => [], stream: async (req: any) => { requests.push(structuredClone(req.messages)); return answer(requests.length, req.tools); } };
  const providers = { resolve: async (id: string) => ({ provider, info: { ...MODEL, id } }), models: async () => [MODEL], current: () => [MODEL], shut: () => undefined, outages: new Outages() };
  const engine = new Engine(store, new Bus(), providers as any, { capture: (_s: string, e: unknown) => ({ message: String(e) }), recovered: () => {} } as any, join(dir, "spill"));
  (engine as any).systemOf = async () => ({ text: "A stand-in system prompt.", split: 0 });
  const s = store.createSession({ model: MODEL.id, workspace: dir, title: "Silent", settings });
  const events = () => store.events(s.id);
  const go = async (words = "go") => { engine.send(s.id, words); await engine.idle(s.id); };
  return { store, engine, s, requests, events, go, ends: () => events().filter((e) => e.kind === "turn_end").map((e) => e.data.reason), notes: () => events().filter((e) => e.kind === "note" && e.data.kind === "no_answer").map((e) => e.data.text) };
}
const lastText = (messages: any[]) => messages.at(-1).content.at(-1).text;

test("a model that says nothing is asked again after the same history, and its answer ends the turn", async () => {
  const r = rig((n) => (n === 1 ? reply([think("I should answer.")]) : reply([text("Done.")])));
  await r.go();
  expect(r.ends()).toEqual(["end_turn"]);
  expect(r.requests).toHaveLength(2);
  expect(r.requests[1]!.slice(0, r.requests[0]!.length)).toEqual(r.requests[0]!);
  expect(lastText(r.requests[1]!)).toBe(nudge({ kind: "thinking" }));
  expect(r.events().filter((e) => e.kind === "assistant").map((e) => e.data.missed)).toEqual([{ kind: "thinking" }, undefined]);
  expect(r.notes()).toEqual([]);
});

test("three replies in a row with no answer end the turn, and a Resume starts a new row", async () => {
  const r = rig((n) => (n === 5 ? reply([text("Done.")]) : reply([])));
  await r.go();
  expect(r.requests).toHaveLength(MAX_RECOVERIES + 1);
  expect(r.ends()).toEqual(["no_answer"]);
  expect(r.notes()).toEqual([endWords({ kind: "empty" }, "M", "p", 3)]);
  r.engine.resume(r.s.id);
  await r.engine.idle(r.s.id);
  expect(r.requests).toHaveLength(5);
  expect(JSON.stringify(r.requests[3])).toContain("The previous turn ended with no answer.");
  expect(r.ends()).toEqual(["no_answer", "end_turn"]);
});

test("a call written as text is never run: the model is asked to make it, by the offered name", async () => {
  let name = "";
  const r = rig((_n, tools) => { name = tools[0]!.name; return reply([text(`<tool_call>\n{"name": "${name.toUpperCase()}", "arguments": {}}\n</tool_call>`)]); });
  const ran: string[] = [];
  registerHooks({ beforeTool: (_s, c) => { ran.push(c.tool.name); } });
  await r.go();
  expect(ran).toEqual([]);
  expect(r.events().some((e) => e.kind === "tool_result")).toBe(false);
  expect(lastText(r.requests[1]!)).toBe(nudge({ kind: "text_call", tool: name }));
  expect(r.ends()).toEqual(["no_answer"]);
  expect(r.notes()[0]).toContain("probably does not parse this model's tool calls");
});

test("silence is accepted when something else starts the next turn, and a call written as text is not", async () => {
  registerHooks({ goesOn: () => true });
  const quiet = rig(() => reply([]));
  await quiet.go();
  expect([quiet.requests.length, quiet.ends(), quiet.notes()]).toEqual([1, ["end_turn"], []]);
  const call = rig((_n, tools) => reply([text(`<function=${tools[0]!.name}>`)]));
  await call.go();
  expect([call.requests.length, call.ends()]).toEqual([3, ["no_answer"]]);
});

test("the owner's queued prompt is not the recovery: the first one is asked again before it starts", async () => {
  const r = rig((n) => {
    if (n === 1) r.engine.send(r.s.id, "and then this", { mode: "queue" });
    return n === 1 ? reply([]) : reply([text(`Answer ${n}.`)]);
  });
  await r.go();
  for (const until = Date.now() + 10_000; r.ends().length < 2 && Date.now() < until; ) await Bun.sleep(20);
  expect(r.ends()).toEqual(["end_turn", "end_turn"]);
  expect(lastText(r.requests[1]!)).toBe(nudge({ kind: "empty" }));
  expect(JSON.stringify(r.requests[1])).not.toContain("and then this");
});

test("with the switch off, or no step left, the first reply with no answer ends the turn", async () => {
  patchSettings({ sessions: { ask_again: false } });
  const off = rig(() => reply([]));
  await off.go();
  expect([off.requests.length, off.ends(), off.notes()]).toEqual([1, ["no_answer"], [endWords({ kind: "empty" }, "M", "p", 1)]]);
  patchSettings({ sessions: { ask_again: true } });
  const spent = rig(() => reply([]), { max_steps: 1 });
  await spent.go();
  expect([spent.requests.length, spent.ends()]).toEqual([1, ["no_answer"]]);
  expect(patchSettings({ sessions: { ask_again: "no" } } as any).ok).toBe(false);
});

test("a turn cut after its second reply with no answer goes on with one try left", async () => {
  const r = rig(() => reply([]));
  const put = (kind: StoredEvent["kind"], data: any) => r.store.append(r.s.id, kind, data);
  put("user", { text: "go" }); put("turn_start", { model: MODEL.id });
  for (let i = 0; i < 2; i++) { put("assistant", { blocks: [], stop: "end_turn", usage: reply([]).usage, model: MODEL.id, missed: { kind: "empty" } }); if (!i) put("user", { ...again.data }); }
  put("turn_end", { reason: "restart" });
  r.engine.resume(r.s.id);
  await r.engine.idle(r.s.id);
  expect(r.requests).toHaveLength(1);
  expect(r.ends()).toEqual(["restart", "no_answer"]);
});
