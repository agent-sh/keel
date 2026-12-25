import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchSettings } from "../admin/settings.ts";
import { Store } from "../core/store.ts";
import { AcpRunner } from "./external.ts";

// The turns of a session with a small agent (a real process) that logs what it is asked, takes its time to start
// when told, and reports a running total of its cost from the list it is given.
const AGENT = `
const { appendFileSync } = require("node:fs");
const [log, wait, ...costs] = process.argv.slice(2);
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "";
process.stdin.on("data", async (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    appendFileSync(log, process.pid + " " + m.method + "\\n");
    if (m.method === "session/prompt") appendFileSync(log + ".prompts", JSON.stringify(m.params.prompt.map((b) => b.text)) + "\\n");
    if (m.method === "initialize") setTimeout(() => out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } }), Number(wait));
    else if (m.method === "session/prompt") {
      const amount = costs.shift();
      if (amount) out({ method: "session/update", params: { sessionId: "one", update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: Number(amount), currency: "USD" } } } });
      out({ method: "session/update", params: { sessionId: "one", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
      out({ id: m.id, result: { stopReason: "end_turn" } });
    } else if (m.id !== undefined) out({ id: m.id, result: m.method === "session/new" ? { sessionId: "one" } : {} });
  }
});
process.stdin.on("end", () => process.exit(0));
`;
const dirs: string[] = [];
afterAll(() => { patchSettings({ acp: null }); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function world(o: { wait?: number; costs?: number[]; code?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "keel-acp-turns-"));
  dirs.push(dir);
  const ws = join(dir, "ws"), log = join(dir, "log"), file = join(dir, "agent.cjs");
  mkdirSync(ws);
  writeFileSync(file, o.code ?? AGENT);
  const store = new Store(join(dir, "state"));
  const s = store.createSession({ model: "acp:a", workspace: ws, title: "T" });
  const agent = { id: "a", name: "A", source: "custom", run: { command: process.execPath, args: [file, log, String(o.wait ?? 0), ...(o.costs ?? []).map(String)] } };
  const perm = { now: "off true" };
  const confined: string[] = [];
  const make = () => new AcpRunner(store, { get: () => agent, learn() {}, learnCommands() {}, learned: () => undefined } as any, (async () => undefined) as any, () => {},
    () => { confined.push(perm.now); return { argv: [agent.run.command, ...agent.run.args], confined: false, note: "", writable: [] }; }, undefined, undefined, () => perm.now);
  const turn = async (r: AcpRunner, text: string, signal = new AbortController().signal, by?: string) => {
    store.append(s.id, "user", { text });
    const t = await r.turn(store.session(s.id)!, { signal, stopper: () => by, events: () => store.events(s.id), append: (kind: any, data: any) => store.append(s.id, kind, data), delta() {}, status() {}, runTool: async () => ({}) } as any);
    store.append(s.id, "turn_end", { reason: t.reason, ...t.extra });
    return t;
  };
  const asked = (method: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).filter((l) => l.endsWith(` ${method}`)).map((l) => l.split(" ")[0]!);
  const prompts = (): string[][] => readFileSync(`${log}.prompts`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { store, s, make, prompts, turn, asked, perm, confined, agent };
}

test("an agent started under another sandbox or network than the session has now is started again, in its conversation", async () => {
  const w = world();
  const r = w.make();
  await w.turn(r, "one");
  await w.turn(r, "two");
  expect(w.confined).toEqual(["off true"]);
  w.perm.now = "read-only false";
  await w.turn(r, "three");
  expect(w.confined).toEqual(["off true", "read-only false"]);
  const [a, b, c] = w.asked("session/prompt");
  expect(b).toBe(a!);
  expect(c).not.toBe(a!);
  expect(() => process.kill(Number(a), 0)).toThrow();
  expect(w.asked("session/new")).toHaveLength(1);
  expect(w.asked("session/resume")).toEqual([c!]);
  r.dispose();
});

test("an agent's running total is billed once, by what each turn added, also after a restart", async () => {
  const w = world({ costs: [0.1, 0.25, 0.3] });
  const r = w.make();
  const billed: number[] = [];
  for (const text of ["one", "two", "three", "four"]) billed.push((await w.turn(r, text)).usage?.cost ?? 0);
  expect(billed.map((c) => +c.toFixed(4))).toEqual([0.1, 0.15, 0.05, 0]);
  r.dispose();
  // The conversation goes on in another process, whose first total holds what was billed before...
  (w.agent.run.args as string[]).splice(3, 3, "0.4", "0.45");
  const again = w.make();
  expect((await w.turn(again, "five")).usage?.cost).toBeCloseTo(0.1);
  again.dispose();
  // ...and in one that counts from zero again.
  w.agent.run.args.splice(3, 2, "0.02", "0.05");
  const fresh = w.make();
  expect((await w.turn(fresh, "six")).usage?.cost).toBeCloseTo(0.02);
  expect((await w.turn(fresh, "seven")).usage?.cost).toBeCloseTo(0.03);
  fresh.dispose();
});

test("a conversation from before its billed total was kept is not billed its whole total again", async () => {
  const w = world({ costs: [5, 5.1] });
  w.store.db.run("DROP TABLE IF EXISTS acp_links");
  w.store.db.run("CREATE TABLE acp_links (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, agent TEXT NOT NULL, acp_session TEXT NOT NULL, ts INTEGER NOT NULL)");
  w.store.db.run("INSERT INTO acp_links VALUES (?, 'a', 'one', 1)", [w.s.id]);
  const r = w.make();
  expect((await w.turn(r, "one")).usage?.cost).toBe(0);
  expect((await w.turn(r, "two")).usage?.cost).toBeCloseTo(0.1);
  r.dispose();
  // What the first turn was told is kept over a restart.
  w.agent.run.args.splice(3, 2, "5.3");
  const again = w.make();
  expect((await w.turn(again, "three")).usage?.cost).toBeCloseTo(0.2);
  again.dispose();
});

test("a turn stopped while its agent starts sends the agent nothing", async () => {
  const w = world({ wait: 400 });
  const r = w.make();
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  expect((await w.turn(r, "one", stop.signal, "owner")).reason).toBe("interrupted");
  // The agent is ready for the next turn, and that turn's words are all it is sent.
  expect((await w.turn(r, "two")).reason).toBe("end_turn");
  expect(w.prompts()).toEqual([["two"]]);
  r.dispose();
});

test("words a restart cut before the agent was sent them go with the turn after it", async () => {
  const w = world({ wait: 400 });
  const r = w.make();
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await w.turn(r, "one", stop.signal);
  r.dispose();
  const again = w.make();
  await w.turn(again, "the daemon restarted");
  await w.turn(again, "two");
  expect(w.prompts()).toEqual([["one", "the daemon restarted"], ["two"]]);
  again.dispose();
});

// An agent whose prompt does what `body` says (`up` sends an update, `ask` a request, `end` answers the prompt).
const scripted = (body: string, version = 1) => `
const out = (m) => require("node:fs").writeSync(1, JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n"); // (all of it is out before an exit)
const up = (update) => out({ method: "session/update", params: { sessionId: "one", update } });
const say = (text) => up({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text } });
let answered;
const ask = (method, params) => new Promise((r) => { answered = r; out({ id: 900, method, params: { sessionId: "one", ...params } }); });
const call = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } };
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const end = (r) => out({ id: m.id, ...r });
    if (m.id === 900) answered(m.result);
    else if (m.method === "initialize") end({ result: { protocolVersion: ${version}, agentCapabilities: {}, capabilities: {} } });
    else if (m.method === "session/prompt") (async () => { ${body} })();
    else if (m.id !== undefined) end({ result: m.method === "session/new" ? { sessionId: "one" } : {} });
  }
});
process.stdin.on("end", () => process.exit(0));
`;
const blocks = (w: ReturnType<typeof world>) => w.store.events(w.s.id).filter((e) => e.kind === "assistant").flatMap((e) => e.data.blocks as any[]);
const results = (w: ReturnType<typeof world>) => w.store.events(w.s.id).filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results as any[]);

test("a call the agent asks permission for before it announces it is stored once", async () => {
  const w = world({ code: scripted(`
    await ask("session/request_permission", { toolCall: call, options: [{ optionId: "yes", kind: "allow_once" }] });
    up({ sessionUpdate: "tool_call", ...call, status: "pending" });
    up({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    end({ result: { stopReason: "end_turn" } });`) });
  const r = w.make();
  await w.turn(r, "go");
  expect(blocks(w).filter((b) => b.type === "tool_use").map((b) => b.id)).toEqual(["t1"]);
  expect(results(w)).toMatchObject([{ tool_use_id: "t1" }]);
  r.dispose();
});

for (const [version, how, body] of [
  [1, "ends its process", `process.exit(1);`],
  [1, "fails the prompt", `end({ error: { code: -32603, message: "no more" } });`],
  [2, "ends its process", `process.exit(1);`],
  [2, "fails the prompt", `end({ error: { code: -32603, message: "no more" } });`],
] as const) test(`an agent (v${version}) that ${how} in the middle of a turn leaves its words, and its open call ends as failed`, async () => {
  patchSettings({ acp: { protocol: version === 2 ? "auto" : "v1" } });
  const w = world({ code: scripted(`say("first"); up({ sessionUpdate: "tool_call_update", ...call, status: "in_progress" }); say("last words"); ${body}`, version) });
  const r = w.make();
  await expect(w.turn(r, "go")).rejects.toThrow(how === "fails the prompt" ? "no more" : "the agent exited");
  expect(blocks(w).map((b) => b.text ?? b.id)).toEqual(["first", "t1", "last words"]);
  expect(results(w)).toMatchObject([{ tool_use_id: "t1", is_error: true, content: [{ text: "The agent failed before finishing this call." }] }]);
  r.dispose();
});

test("what an agent wrote just before it ended is read before the turn fails", async () => {
  patchSettings({ acp: { protocol: "v1" } });
  const w = world({ code: scripted(`for (let i = 0; i < 400; i++) say("x".repeat(1000)); process.exit(1);`) });
  const r = w.make();
  await expect(w.turn(r, "go")).rejects.toThrow("the agent exited");
  expect(blocks(w)[0].text).toHaveLength(400_000);
  r.dispose();
});
