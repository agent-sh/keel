import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function world(o: { wait?: number; costs?: number[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "keel-acp-turns-"));
  dirs.push(dir);
  const ws = join(dir, "ws"), log = join(dir, "log"), file = join(dir, "agent.cjs");
  mkdirSync(ws);
  writeFileSync(file, AGENT);
  const store = new Store(join(dir, "state"));
  const s = store.createSession({ model: "acp:a", workspace: ws, title: "T" });
  const agent = { id: "a", name: "A", source: "custom", run: { command: process.execPath, args: [file, log, String(o.wait ?? 0), ...(o.costs ?? []).map(String)] } };
  const perm = { now: "off true" };
  const confined: string[] = [];
  const make = () => new AcpRunner(store, { get: () => agent, learn() {}, learnCommands() {}, learned: () => undefined } as any, (async () => undefined) as any, () => {},
    () => { confined.push(perm.now); return { argv: [agent.run.command, ...agent.run.args], confined: false, note: "", writable: [] }; }, undefined, undefined, () => perm.now);
  const turn = async (r: AcpRunner, text: string, signal = new AbortController().signal) => {
    store.append(s.id, "user", { text });
    const t = await r.turn(store.session(s.id)!, { signal, events: () => store.events(s.id), append: (kind: any, data: any) => store.append(s.id, kind, data), delta() {}, status() {}, runTool: async () => ({}) } as any);
    store.append(s.id, "turn_end", { reason: t.reason });
    return t;
  };
  const asked = (method: string) => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).filter((l) => l.endsWith(` ${method}`)).map((l) => l.split(" ")[0]!);
  return { make, turn, asked, perm, confined, store, s };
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
