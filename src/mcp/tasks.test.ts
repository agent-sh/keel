// A task its server says to look at constantly (pollInterval 0, a status
// notification after every look) is looked at no more often than the floor.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpClient } from "./client.ts";
import { McpManager } from "./manager.ts";
import { RenewalFailed, RETRY } from "./retry.ts";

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

// A modern HTTP server: `job` runs as a task that is done once `looks` polls saw it working, `ask` asks the owner
// first. `bad(method, n)`: what the nth request of a method is answered with in place of its answer.
function taskServer(o: { looks: number; bad?: (method: string, n: number, id: unknown) => Response | undefined; asks?: boolean; port?: number }) {
  const n: Record<string, number> = {};
  const updates: unknown[] = [];
  const s = Bun.serve({ port: o.port ?? 0, hostname: "127.0.0.1", async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const m = (await req.json()) as any;
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result });
    n[m.method] = (n[m.method] ?? 0) + 1;
    const bad = o.bad?.(m.method, n[m.method]!, m.id);
    if (bad) return bad;
    const task = { taskId: "t1", status: "working", pollIntervalMs: 250 };
    const question = { q: { method: "elicitation/create", params: { message: "?" } } };
    const done = { content: [{ type: "text", text: "done" }] };
    switch (m.method) {
      case "server/discover": return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
      case "tools/list": return reply({ tools: [{ name: "job", inputSchema: { type: "object" } }] });
      case "tools/call":
        if (m.params.name === "ask") return reply(m.params.inputResponses ? done : { resultType: "input_required", inputRequests: question });
        return reply({ ...task, resultType: "task" });
      case "tasks/get":
        if (o.asks && !updates.length) return reply({ ...task, status: "input_required", inputRequests: question });
        return reply(n["tasks/get"]! > o.looks ? { ...task, status: "completed", result: done } : task);
      case "tasks/update": updates.push(m.params.inputResponses); return reply({});
      case "tasks/cancel": return reply({});
    }
    return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });
  } });
  return { url: `http://127.0.0.1:${s.port}/mcp`, port: s.port!, n, updates, stop: () => s.stop(true) };
}
const DONE: any = { content: [{ type: "text", text: "done" }] };
const gateway = () => new Response("bad gateway", { status: 502 });

test("a poll of a task lost on the way is made again, and the task goes on; the server's own error ends it", async () => {
  let asked = 0;
  const input = { session: "s1", ask: async () => (asked++, { action: "accept", content: {} }) };
  const run = async (o: Parameters<typeof taskServer>[0]) => {
    const s = taskServer(o);
    const c = await McpClient.connect({ kind: "http", url: s.url, headers: {} }, 5_000);
    const r = await c.callTool("job", {}, undefined, 5_000, undefined, undefined, input, 30_000).catch((e: Error) => e);
    await Bun.sleep(100);
    c.close();
    s.stop();
    return { r, s };
  };
  const [lost, answer, refused] = await Promise.all([
    run({ looks: 3, bad: (m, n) => (m === "tasks/get" && n === 2 ? gateway() : undefined) }),
    run({ looks: 1, asks: true, bad: (m, n) => (m === "tasks/update" && n === 1 ? gateway() : undefined) }),
    run({ looks: 3, bad: (m, n, id) => (m === "tasks/get" && n === 2 ? Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "the job timed out" } }) : undefined) }),
  ]);
  expect(lost.r).toEqual(DONE);
  expect(lost.s.n["tasks/cancel"]).toBeUndefined();
  // The owner's answer is sent again, not asked for again.
  expect(answer.r).toEqual(DONE);
  expect([asked, answer.s.n["tasks/update"], answer.s.updates.length, answer.s.n["tasks/cancel"]]).toEqual([1, 2, 1, undefined]);
  expect((refused.r as Error).message).toBe("the job timed out");
  expect([refused.s.n["tasks/get"], refused.s.n["tasks/cancel"]]).toEqual([2, 1]);
}, 20_000);

test("a legacy task's result lost on the way is asked for again", async () => {
  let results = 0, cancels = 0;
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const m = (await req.json()) as any;
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {}, tasks: { cancel: {}, requests: { tools: { call: {} } } } } });
    // It asks for input, so its result is waited on at once; that request is lost, and so is the one after the end.
    if (m.method === "tools/call") return reply({ task: { taskId: "t1", status: "input_required" } });
    if (m.method === "tasks/get") return reply({ taskId: "t1", status: "completed" });
    if (m.method === "tasks/result") return ++results < 3 ? gateway() : reply(DONE);
    if (m.method === "tasks/cancel") cancels++;
    return new Response(null, { status: 202 });
  } });
  const c = await McpClient.connect({ kind: "http", url: `http://127.0.0.1:${s.port}/mcp`, headers: {} }, 5_000, "legacy");
  try {
    expect(await c.callTool("job", {}, undefined, 5_000, undefined, undefined, undefined, 30_000, "required")).toEqual(DONE);
    expect([results, cancels]).toEqual([3, 0]);
  } finally {
    c.close();
    s.stop(true);
  }
}, 20_000);

test("a call between two requests finishes on the old client when its server's config changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-tasks-"));
  const s = taskServer({ looks: 4 });
  const m = new McpManager({ capture() {} } as any, join(dir, "state"), "/", join(dir, "mcp.json"));
  try {
    m.add("x", { url: s.url });
    const old = await m.ensure("x");
    let answer!: (v: unknown) => void;
    const question = new Promise((res) => (answer = res));
    const task = old.callTool("job", {}, undefined, 5_000).catch((e: Error) => e);
    const asks = old.callTool("ask", {}, undefined, 5_000, undefined, undefined, { session: "s1", ask: () => question }).catch((e: Error) => e);
    while (!s.n["tasks/get"]) await Bun.sleep(10);
    await Bun.sleep(50); // between two looks, and with the question open
    m.add("x", { url: s.url, tool_timeout_secs: 9 });
    expect(old.isClosed).toBe(false);
    expect(await task).toEqual(DONE);
    expect(old.isClosed).toBe(false);
    answer({ action: "accept", content: {} });
    expect(await asks).toEqual(DONE);
    await Bun.sleep(10);
    expect(old.isClosed).toBe(true);
    expect(s.n["tasks/cancel"]).toBeUndefined();
  } finally {
    m.dispose();
    s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a reviewed call the server has begun finishes when its server's config or listing changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-tasks-"));
  for (const change of ["config", "listing"]) {
    const s = taskServer({ looks: 3 });
    const m = new McpManager({ capture() {} } as any, join(dir, change), "/", join(dir, `${change}.json`));
    try {
      m.add("x", { url: s.url });
      const client = await m.ensure("x");
      let answer!: (v: unknown) => void;
      const question = new Promise((res) => (answer = res));
      let asked = false, allowed = true;
      (m as any).input = () => (asked = true, question);
      const call = (tool: string) => m.call("x", tool, {}, { sessionId: "s1", cwd: "/", signal: new AbortController().signal, spillDir: dir, authorizationError: () => (allowed ? undefined : "Permission changed") } as any);
      const task = call("job"), rounds = call("ask");
      while (!s.n["tasks/get"] || !asked) await Bun.sleep(10);
      if (change === "config") m.add("x", { url: s.url, tool_timeout_secs: 9 });
      else {
        const was = (m as any).entries.get("x").tools;
        client.onListChanged!();
        while ((m as any).entries.get("x").tools === was) await Bun.sleep(5);
      }
      expect((await task).content).toBe("done");
      answer({ action: "accept", content: {} });
      expect((await rounds).content).toBe("done");
      expect([s.n["tools/call"], s.n["tasks/cancel"]]).toEqual([3, undefined]);
      // The permission itself still holds for what a call goes on to send.
      s.n["tasks/get"] = 0;
      const refused = call("job");
      while (!s.n["tasks/get"]) await Bun.sleep(10);
      allowed = false;
      expect((await refused).content).toContain("Permission changed");
    } finally {
      m.dispose();
      s.stop();
    }
  }
  rmSync(dir, { recursive: true, force: true });
}, 20_000);

test("a task followed again after a restart waits for a server that is not reachable yet, as long as its wait lasts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-tasks-"));
  let s = taskServer({ looks: 1 });
  s.stop();
  const m = new McpManager({ capture() {} } as any, join(dir, "state"), "/", join(dir, "mcp.json"));
  const was = { ...RETRY };
  Object.assign(RETRY, { first: 50, cap: 100 });
  try {
    m.add("x", { url: s.url });
    const follow = (maxMs: number, signal = new AbortController().signal) =>
      m.resumeTask("x", "t1", { sessionId: "s1", cwd: dir, spillDir: dir, tool: "job", signal, maxMs }).then((r) => JSON.stringify(r), (e: Error) => `failed: ${e.message}`);
    const began = Date.now();
    expect(await follow(400)).toStartWith("failed: ");
    expect(Date.now() - began).toBeGreaterThan(200);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    expect(await follow(60_000, stop.signal)).toStartWith("failed: ");
    const result = follow(60_000);
    await Bun.sleep(300);
    s = taskServer({ looks: 1, port: s.port });
    expect(await result).toContain("done");
  } finally {
    Object.assign(RETRY, was);
    m.dispose();
    s.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a call that fails after its server has begun it says that it may have run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-tasks-"));
  const s = taskServer({ looks: 99 });
  // A legacy server that ends its session while the task works.
  let calls = 0;
  const ends = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const q = (await req.json()) as any;
    if (q.method === "tasks/get") return new Response(null, { status: 404 });
    if (q.method === "tools/call") calls++;
    const result = ({
      initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {}, tasks: { cancel: {}, requests: { tools: { call: {} } } } } },
      "tools/list": { tools: [{ name: "job", inputSchema: { type: "object" }, execution: { taskSupport: "required" } }] },
      "tools/call": { task: { taskId: "t1", status: "working", pollInterval: 250 } },
    } as any)[q.method];
    if (q.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: q.id, ...(result ? { result } : { error: { code: -32601, message: "no" } }) }, { headers: { "mcp-session-id": "one" } });
  } });
  const m = new McpManager({ capture() {} } as any, join(dir, "state"), "/", join(dir, "mcp.json"));
  const may = "It may have run, or run in part, before it failed: check what it did before calling it again.";
  const call = async (server: string, tool: string) => (await m.call(server, tool, {}, { sessionId: "s1", cwd: "/", signal: new AbortController().signal, spillDir: dir } as any)).content;
  try {
    m.add("x", { url: s.url, tool_max_secs: 2 });
    m.add("y", { url: `http://127.0.0.1:${ends.port}/mcp` });
    const client = await m.ensure("x");
    (m as any).input = async () => ({ action: "accept", content: {} });
    // The sign-in cannot be renewed once the server has answered the call: in a task's looks, and in a later round.
    for (const tool of ["job", "ask"]) {
      s.n["tools/call"] = 0;
      (client as any).t.token = async () => { if (s.n["tools/call"]) throw new RenewalFailed("the sign-in could not be renewed"); };
      expect(await call("x", tool)).toBe(`x__${tool} failed: the sign-in could not be renewed. ${may}`);
      expect(s.n["tools/call"]).toBe(1);
    }
    expect(await call("y", "job")).toBe(`y__job failed: the server ended its session and refused the request (HTTP 404). ${may}`);
    expect(calls).toBe(1);
  } finally {
    m.dispose();
    s.stop();
    ends.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
