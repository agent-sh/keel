// A task its server says to look at constantly (pollInterval 0, a status
// notification after every look) is looked at no more often than the floor.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "./client.ts";

const FLOOR_MS = 250; // TASK_POLL_FLOOR_MS in client.ts

const SERVER = `
const { appendFileSync } = require("node:fs");
const log = process.env.SRV_LOG;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  const task = { taskId: "t1", status: "working", pollInterval: 0 };
  switch (m.method) {
    case "initialize": return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {}, tasks: { cancel: {}, requests: { tools: { call: {} } } } }, serverInfo: { name: "stub", version: "1" } });
    case "tools/list": return reply({ tools: [{ name: "job", inputSchema: { type: "object" }, execution: { taskSupport: "required" } }] });
    case "tools/call": return reply({ task });
    case "tasks/get":
      appendFileSync(log, "get\\n");
      reply(task);
      return send({ jsonrpc: "2.0", method: "notifications/tasks/status", params: task });
    case "tasks/cancel": appendFileSync(log, "cancel\\n"); return reply({ ...task, status: "cancelled" });
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });
});
process.stdin.on("end", () => process.exit(0));
`;

test("a task is looked at no more often than the floor, whatever its server asks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-tasks-"));
  try {
    writeFileSync(join(dir, "srv.js"), SERVER);
    const log = join(dir, "srv.log");
    writeFileSync(log, "");
    const c = await McpClient.connect({ kind: "stdio", command: "bun", args: [join(dir, "srv.js")], env: { PATH: process.env.PATH!, SRV_LOG: log } }, 10_000, "legacy");
    const ac = new AbortController();
    const ms = 1_500;
    setTimeout(() => ac.abort(), ms);
    await expect(c.callTool("job", {}, ac.signal, 60_000, undefined, undefined, undefined, undefined, "required")).rejects.toThrow();
    await Bun.sleep(300);
    c.close();
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    const gets = lines.filter((l) => l === "get").length;
    expect(gets).toBeGreaterThan(0);
    expect(gets).toBeLessThanOrEqual(Math.ceil(ms / FLOOR_MS) + 1);
    expect(lines).toContain("cancel");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A legacy task that asks for input answers tasks/result when it ends: the wait is the task's, not one request's.
const ASKS = `
const { appendFileSync } = require("node:fs");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let waiting;
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method) appendFileSync(process.env.SRV_LOG, m.method + "\\n");
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.id === "q") return void setTimeout(() => send({ jsonrpc: "2.0", id: waiting, result: { content: [{ type: "text", text: "done" }] } }), Number(process.env.WORK_MS));
  switch (m.method) {
    case "initialize": return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {}, tasks: { cancel: {}, requests: { tools: { call: {} } } } } });
    case "tools/call": return reply({ task: { taskId: "t1", status: "input_required" } });
    case "tasks/result": waiting = m.id; return send({ jsonrpc: "2.0", id: "q", method: "elicitation/create", params: { message: "?", requestedSchema: { type: "object", properties: {} } } });
    case "tasks/cancel": return reply({ taskId: "t1", status: "cancelled" });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test("a task that asked for input is waited on past one request's timeout, up to the call's ceiling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-tasks-"));
  try {
    writeFileSync(join(dir, "srv.js"), ASKS);
    const run = async (ceilingMs: number, workMs: number) => {
      const log = join(dir, `${ceilingMs}.log`);
      writeFileSync(log, "");
      const c = await McpClient.connect({ kind: "stdio", command: "bun", args: [join(dir, "srv.js")], env: { PATH: process.env.PATH!, SRV_LOG: log, WORK_MS: String(workMs) } }, 10_000, "legacy");
      const input = { session: "s1", ask: async () => ({ action: "accept", content: {} }) };
      const r = await c.callTool("job", {}, undefined, 500, undefined, undefined, input, ceilingMs, "required").catch((e: Error) => e);
      await Bun.sleep(100);
      c.close();
      return { r, cancelled: readFileSync(log, "utf8").includes("tasks/cancel") };
    };
    expect(await run(30_000, 1200)).toEqual({ r: { content: [{ type: "text", text: "done" }] }, cancelled: false });
    const over = await run(1000, 10_000);
    expect((over.r as Error).message).toContain("ran past its longest time, 1s, as a task");
    expect(over.cancelled).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
