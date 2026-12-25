// What no e2e can time, against local stand-in servers over real HTTP and
// stdio: the standalone stream's reconnects, and what a request leaves
// behind and tells the server when it times out or is cancelled.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLegacyMcp } from "../../test/e2e/fixtures/legacy-http-mcp.ts";
import { startSseMcp } from "../../test/e2e/fixtures/legacy-sse-mcp.ts";
import { McpClient } from "./client.ts";
import { McpManager } from "./manager.ts";
import { networkFailure, RETRY, retryDelay } from "./retry.ts";

const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
};

test("a cut stream is opened again from its last event, a ping on it is answered, and a server without a stream still answers", async () => {
  const s = startLegacyMcp(), plain = startLegacyMcp({ get: "decline" });
  const c = await McpClient.connect({ kind: "http", url: s.url, headers: {} }, 5000, "legacy");
  const p = await McpClient.connect({ kind: "http", url: plain.url, headers: {} }, 5000, "legacy");
  try {
    await until(async () => (await s.stats()).streams_open === 1, "the GET stream");
    // The server may ask whether the client is there (2025-11-25 Ping: an empty result, promptly).
    await s.control({ emit: "ping" });
    await until(async () => (await s.stats()).responses.length === 1, "the answer to the ping");
    expect((await s.stats()).responses).toEqual([{ id: "ping-1", result: {} }]);
    // Cut by the server: opened again with the ID of the last event it carried.
    await s.control({ drop_stream: true });
    await until(async () => (await s.stats()).streams_opened === 2, "the stream again");
    const st = await s.stats();
    expect(st.last_event_ids).toEqual([null, "2"]);
    expect(st.streams_closed).toBe(0);

    // 405: the server offers no stream. Requests work, and it is not asked again.
    expect((await p.callTool("echo", { text: "a" })).content).toEqual([{ type: "text", text: "echo: a" }]);
    await Bun.sleep(200);
    const ps = await plain.stats();
    expect(ps.gets_declined).toBe(1);
    expect(ps.gets).toBe(1);
  } finally {
    c.close();
    p.close();
    await until(async () => (await s.stats()).streams_open === 0, "the stream closed with the client");
    s.stop();
    plain.stop();
  }
});

test("a server cannot make the stream reconnect without pause, and a wait leaves no listener", async () => {
  // Abort listeners added and removed from JS (the wait between two streams adds one).
  let left = 0;
  const add = AbortSignal.prototype.addEventListener, remove = AbortSignal.prototype.removeEventListener;
  AbortSignal.prototype.addEventListener = function (this: AbortSignal, ...a: any[]) { if (a[0] === "abort") left++; return (add as any).apply(this, a); } as any;
  AbortSignal.prototype.removeEventListener = function (this: AbortSignal, ...a: any[]) { if (a[0] === "abort") left--; return (remove as any).apply(this, a); } as any;
  const s = startLegacyMcp({ get: "retry0" }), flood = startLegacyMcp({ get: "flood" });
  const c = await McpClient.connect({ kind: "http", url: s.url, headers: {} }, 5000, "legacy");
  const f = await McpClient.connect({ kind: "http", url: flood.url, headers: {} }, 5000, "legacy");
  try {
    const before = left;
    await Bun.sleep(1300);
    // `retry: 0` and a closed stream, over and over: the backoff is the floor (one GET, a second, then the next after 1.5 s).
    expect((await s.stats()).gets).toBe(2);
    expect(left - before).toBeLessThanOrEqual(1); // the wait now running
    // An event that never ends is not read without limit: the stream is closed and not asked for again.
    const fs = await flood.stats();
    expect(fs.streams_closed).toBe(1);
    expect(fs.gets).toBe(1);
  } finally {
    AbortSignal.prototype.addEventListener = add;
    AbortSignal.prototype.removeEventListener = remove;
    c.close();
    f.close();
    s.stop();
    flood.stop();
  }
});

test("a request that times out aborts its POST and leaves nothing waiting", async () => {
  const s = startLegacyMcp({ get: "decline" });
  const c = await McpClient.connect({ kind: "http", url: s.url, headers: {} }, 5000, "legacy");
  try {
    // Count what the request leaves on the caller's signal.
    const caller = new AbortController();
    let listeners = 0;
    const add = caller.signal.addEventListener.bind(caller.signal), remove = caller.signal.removeEventListener.bind(caller.signal);
    caller.signal.addEventListener = ((...a: Parameters<typeof add>) => { listeners++; add(...a); }) as typeof add;
    caller.signal.removeEventListener = ((...a: Parameters<typeof remove>) => { listeners--; remove(...a); }) as typeof remove;
    let settled = 0;
    const call = c.callTool("hang", {}, caller.signal, 150);
    call.then(() => settled++, () => settled++);
    await expect(call).rejects.toThrow("tools/call timed out");
    expect(c.inflight).toBe(0);
    expect(listeners).toBe(0);
    // The server sees the response it held open go away, and is told the request was given up.
    await until(async () => (await s.stats()).aborted === 1, "the server to see the POST aborted");
    await until(async () => (await s.stats()).cancelled.length === 1, "the cancellation notice");
    // A caller that gives up later finds nothing left to cancel.
    caller.abort();
    await Bun.sleep(50);
    expect(settled).toBe(1);
    expect((await s.stats()).cancelled.length).toBe(1);
  } finally {
    c.close();
    s.stop();
  }
});

// On stdio there is no response to close: a modern server is told too (2026-07-28 Cancellation).
test("a modern stdio server is told when a request times out or is cancelled", async () => {
  const c = await McpClient.connect({ kind: "stdio", command: "bun", args: [join(import.meta.dir, "../../test/e2e/fixtures/modern-stdio-mcp.ts")], env: process.env as Record<string, string> }, 5000);
  try {
    expect(c.era).toBe("modern");
    await expect(c.callTool("hang", {}, undefined, 150)).rejects.toThrow("tools/call timed out");
    const caller = new AbortController();
    const call = c.callTool("hang", {}, caller.signal);
    caller.abort();
    await expect(call).rejects.toThrow("cancelled");
    const told = JSON.parse(((await c.callTool("cancelled", {})).content![0] as { text: string }).text) as { requestId: number; reason: string }[];
    // The probe (request 1) is not among them: only the two requests given up.
    expect(told).toEqual([{ requestId: 2, reason: "timed out" }, { requestId: 3, reason: "cancelled" }]);
    expect(c.inflight).toBe(0);
  } finally {
    c.close();
  }
});

test("a modern-only stdio server too slow for the probe is asked again when it refuses initialize; a legacy refusal stands", async () => {
  const slow = (modern: boolean) => `
await Bun.sleep(5500);
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (${modern} && m.method === "server/discover") return send({ id: m.id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
  if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "method not found: " + m.method } });
});
process.stdin.on("end", () => process.exit(0));`;
  const at = (modern: boolean) => McpClient.connect({ kind: "stdio", command: "bun", args: ["-e", slow(modern)], env: process.env as Record<string, string> }, 30_000);
  const [m, l] = await Promise.all([at(true), at(false).catch((e: Error) => e)]);
  try {
    expect([m.era, m.version]).toEqual(["modern", "2026-07-28"]);
    expect((l as Error).message).toContain("method not found: initialize");
  } finally {
    m.close();
  }
}, 30_000);

// The older HTTP with SSE transport (2024-11-05): one event stream for the
// life of the client, whose first event names where messages are posted.
test("the older SSE transport: answers and the server's own messages come on its stream, and its end ends the client", async () => {
  const s = startSseMcp();
  const c = await McpClient.connect({ kind: "http", url: s.url, headers: {}, sse: true }, 5000);
  try {
    expect([c.era, c.version, c.serverInfo?.name]).toEqual(["legacy", "2024-11-05", "legacy-sse"]);
    expect((await c.listTools()).map((t) => t.name)).toEqual(["echo"]);
    expect((await c.callTool("echo", { text: "over the stream" })).content).toEqual([{ type: "text", text: "echo: over the stream" }]);
    // Twenty at once: each answer finds its own request.
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => c.callTool("echo", { text: String(i) })));
    expect(many.map((r) => (r.content![0] as { text: string }).text)).toEqual(Array.from({ length: 20 }, (_, i) => `echo: ${i}`));
    // One stream carried it all, and nothing was posted to the stream's own address.
    expect(await s.stats()).toMatchObject({ streams_opened: 1, streams_open: 1, refused_posts: 0, initializes: 1 });
    // What the server sends by itself: a changed list, and a ping that is answered.
    let changed = 0;
    c.onListChanged = () => changed++;
    await s.control({ changed: true, ping: true });
    await until(async () => changed === 1 && (await s.stats()).pongs.length === 1, "the list change and the answer to the ping");
    expect((await s.stats()).pongs).toEqual([{ id: "ping-1", result: {} }]);
    // The stream ends: the client is closed, says why, and a request out at that moment fails with it.
    let why = "";
    c.onClose = (w) => (why = w);
    await s.control({ close: true });
    await until(() => c.isClosed, "the client to close");
    expect(why).toBe("the server closed its event stream");
    await expect(c.callTool("echo", { text: "late" })).rejects.toThrow("the connection is closed");
  } finally {
    c.close();
    s.stop();
  }
});

test("the older SSE transport: no stream, and an address of another origin, are refused", async () => {
  const s = startSseMcp({ endpoint: "elsewhere" }), plain = startLegacyMcp({ get: "decline" });
  try {
    await expect(McpClient.connect({ kind: "http", url: s.url, headers: {}, sse: true }, 5000)).rejects.toThrow("named another origin for its messages (http://127.0.0.1:9): refused");
    // Its stream was let go.
    await until(async () => (await s.stats()).streams_open === 0, "the stream to be closed");
    await expect(McpClient.connect({ kind: "http", url: plain.url, headers: {}, sse: true }, 5000)).rejects.toThrow(`no event stream at ${plain.url}: HTTP 405`);
  } finally {
    s.stop();
    plain.stop();
  }
});

// The older transport's stream lives as long as the client, and no request's
// timer ends it: one event is held to a bound, whether it is one line with no
// end or data lines with no blank line after them.
test("the older SSE transport: an event of data lines with no end is cut at the bound", async () => {
  const s = startSseMcp();
  const c = await McpClient.connect({ kind: "http", url: s.url, headers: {}, sse: true }, 5000);
  try {
    let why = "";
    c.onClose = (w) => (why = w);
    await s.control({ flood: 20 }); // 1.25 MiB of one event, over the 1 MiB bound
    await until(() => c.isClosed, "the client to close");
    expect(why).toBe("the server sent an event too large to read");
    await until(async () => (await s.stats()).streams_open === 0, "the stream to be let go");
  } finally {
    c.close();
    s.stop();
  }
});

// A server that says "Accepted" in the body of an accepted POST (not JSON) is an ordinary one.
test("the older SSE transport: what an accepted POST says in its body is no message", async () => {
  const s = startSseMcp({ accepted: "Accepted" });
  const c = await McpClient.connect({ kind: "http", url: s.url, headers: {}, sse: true }, 5000);
  try {
    expect((await c.callTool("echo", { text: "still answered" })).content).toEqual([{ type: "text", text: "echo: still answered" }]);
  } finally {
    c.close();
    s.stop();
  }
});

// A server's headers and the request's body go to the address given and
// nowhere else: a redirect is not followed, on either transport, and the
// refusal says where it pointed. The other origin sees no request.
test("no request to a server follows a redirect, on either transport", async () => {
  const seen: string[] = [];
  const there = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { seen.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get("x-api-key")}`); return new Response("{}"); } });
  const to = `http://127.0.0.1:${there.port}/mcp`;
  const here = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect(`${to}?token=elsewhere`, 307) });
  const origin = `http://127.0.0.1:${here.port}`;
  const said = `${origin} answered with a redirect to ${to}, which is not followed`;
  const headers = { "x-api-key": "the-owner-s-key" };
  const posts = startSseMcp({ moved: to });
  try {
    // Streamable HTTP: the POST.
    await expect(McpClient.connect({ kind: "http", url: `${origin}/mcp`, headers }, 5000, "legacy")).rejects.toThrow(said);
    // The older transport: the stream's GET, and the POST to the address the stream named.
    await expect(McpClient.connect({ kind: "http", url: `${origin}/sse`, headers, sse: true }, 5000)).rejects.toThrow(said);
    await expect(McpClient.connect({ kind: "http", url: posts.url, headers, sse: true }, 5000)).rejects.toThrow(`http://127.0.0.1:${posts.port} answered with a redirect to ${to}, which is not followed`);
    expect(seen).toEqual([]);
    // Where it pointed is named without its query.
    await McpClient.connect({ kind: "http", url: `${origin}/mcp`, headers }, 5000, "legacy").catch((e) => expect(String(e)).not.toContain("elsewhere"));
  } finally {
    here.stop(true);
    there.stop(true);
    posts.stop();
  }
});

// A server that refuses the Streamable HTTP request is asked the older way
// once. One that then holds a stream open and names no address would cost
// every later attempt the same wait: the wait is short, and the failure is
// remembered until the owner reconnects the server.
test("a server that refuses the POST and names no address the older way is tried that way once", async () => {
  const s = startSseMcp({ endpoint: "never" });
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  try {
    (m as any).addEntry("quiet", { url: s.url, timeout_secs: 1 });
    const t0 = performance.now();
    await expect(m.ensure("quiet")).rejects.toThrow("HTTP 405");
    const first = performance.now() - t0;
    expect(first).toBeGreaterThan(900); // it waited for the address
    expect(first).toBeLessThan(4000);
    expect((await s.stats()).streams_opened).toBe(1);
    // Again: refused at once, and no stream is opened.
    const t1 = performance.now();
    await expect(m.ensure("quiet")).rejects.toThrow("HTTP 405");
    expect(performance.now() - t1).toBeLessThan(700);
    expect((await s.stats()).streams_opened).toBe(1);
    // The owner's Reconnect tries the older way again.
    await m.reconnect("quiet");
    expect((await s.stats()).streams_opened).toBe(2);
  } finally {
    m.dispose();
    s.stop();
  }
}, 20_000);

// The server numbers its requests apart from Keel's: its question can carry the
// id of Keel's own call in flight. Whatever it sends back to Keel's answer is
// no message (Codex fixed the same, openai/codex#63075): only 202 or 204 takes
// it, anything else is the server's failure, and the call gets its own result.
test("what a server sends back to Keel's answer never answers Keel's own request of the same number", async () => {
  const replies = ["409", "200", "sse", "202", "204"] as const;
  let mode: (typeof replies)[number] = "409";
  let release = () => {};
  const enc = new TextEncoder();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const m = await req.json() as any;
      if (m.method === "initialize") return json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "same-ids" } } });
      // The call's stream asks a question with the call's own id, and answers once Keel's answer was posted.
      if (m.method === "tools/call") {
        const body = new ReadableStream<Uint8Array>({
          start(ctl) {
            ctl.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, method: "elicitation/create", params: { message: "ok?", requestedSchema: { type: "object", properties: {} } } })}\n\n`));
            release = () => setTimeout(() => {
              ctl.enqueue(enc.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `call ${m.id}` }] } })}\n\n`));
              ctl.close();
            }, 100);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (m.method) return new Response(null, { status: 202 }); // a notification
      // Keel's answer to the question: what comes back names Keel's call.
      release();
      const wrong = { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "not the call's result" }] } };
      if (mode === "409") return json({ jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "conflict" } }, 409);
      if (mode === "200") return json(wrong);
      if (mode === "sse") return new Response(`data: ${JSON.stringify(wrong)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      return new Response(null, { status: Number(mode) });
    },
  });
  const refused: string[] = [];
  const c = await McpClient.connect({ kind: "http", url: server.url.href, headers: {} }, 5000, "legacy");
  c.onAnswerRefused = (r) => refused.push(`${r.method} ${r.session}: ${r.why}`);
  try {
    for (const r of replies) {
      mode = r;
      const dropped: string[] = [];
      const out = await c.callTool("ask", {}, undefined, 5000, undefined, undefined, {
        session: "s1",
        ask: async () => ({ action: "accept", content: {} }),
        dropped: (method, why) => dropped.push(`${method}: ${why}`),
      });
      expect((out.content?.[0] as any)?.text).toMatch(/^call \d+$/);
      const ack = r === "202" || r === "204";
      if (!ack) await until(() => dropped.length === 1, "the call told of the refused answer");
      expect(dropped.length).toBe(ack ? 0 : 1);
      if (!ack) expect(dropped[0]).toContain(`HTTP ${r === "409" ? 409 : 200}`);
    }
    expect(refused.length).toBe(3);
    expect(refused[0]).toStartWith("elicitation/create s1: HTTP 409");
  } finally {
    c.close();
    server.stop(true);
  }
});

// A remote server that is down when Keel starts comes back by itself, with no owner: the connection is
// tried again after a wait that doubles to a cap, and the tools are offered when it answers.
test("a remote server that failed on the network is connected again in the background", async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  const was = { ...RETRY };
  Object.assign(RETRY, { first: 40, cap: 160 });
  let s: ReturnType<typeof startLegacyMcp> | undefined;
  try {
    (m as any).addEntry("late", { url: `http://127.0.0.1:${port}/mcp`, timeout_secs: 2 });
    await expect(m.ensure("late")).rejects.toThrow();
    const down = () => m.list().find((x) => x.name === "late")!;
    expect(down()).toMatchObject({ state: "error", tools: 0, retry: { attempt: 1 } });
    // It keeps failing while nothing listens, and the waits double up to the cap.
    await until(() => (down().retry?.attempt ?? 0) >= 3, "a third try");
    expect(down().state).toBe("error");
    s = startLegacyMcp({ port });
    await until(() => down().state === "ready", "the server back, with no owner action");
    expect(down().tools).toBeGreaterThan(0);
    expect(down().retry).toBeUndefined();
  } finally {
    Object.assign(RETRY, was);
    m.dispose();
    s?.stop();
  }
});

test("a server whose event stream ended is connected again in the background", async () => {
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  const was = { ...RETRY };
  Object.assign(RETRY, { first: 300, cap: 300 });
  let s = startSseMcp();
  const port = s.port!;
  try {
    (m as any).addEntry("sse", { url: s.url, transport: "sse", timeout_secs: 2 });
    await m.ensure("sse");
    const now = () => m.list().find((x) => x.name === "sse")!;
    // Ended by the server, then cut with the server gone for a while.
    await s.control({ close: true });
    await until(() => now().state === "error", "the ended stream noticed");
    expect(now().retry).toMatchObject({ attempt: 1 });
    await until(() => now().state === "ready", "the server again, with no call made");
    s.stop();
    await until(() => (now().retry?.attempt ?? 0) >= 2, "a failed retry");
    s = startSseMcp({ port });
    await until(() => now().state === "ready", "the server back, with no call made");
    expect(now().retry).toBeUndefined();
  } finally {
    Object.assign(RETRY, was);
    m.dispose();
    s.stop();
  }
});

test("a server that keeps ending its event stream is connected again after longer and longer waits, until a connection lasts", async () => {
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  const was = { ...RETRY };
  Object.assign(RETRY, { first: 20, cap: 60_000 });
  const s = startSseMcp();
  try {
    (m as any).addEntry("sse", { url: s.url, transport: "sse", timeout_secs: 2 });
    await m.ensure("sse");
    const now = () => m.list().find((x) => x.name === "sse")!;
    const cut = async () => {
      await s.control({ close: true });
      await until(() => now().state === "error", "the ended stream noticed");
      return now().retry!;
    };
    const first = await cut();
    for (const attempt of [2, 3, 4]) {
      await until(() => now().state === "ready", "the server again");
      expect(now().retry).toBeUndefined();
      expect(await cut()).toMatchObject({ attempt, until_ms: first.until_ms });
    }
    // The day the tries are bounded by runs from the first loss.
    await until(() => now().state === "ready", "the server again");
    RETRY.giveUp = 0;
    expect(await cut()).toBeUndefined();
    expect(now().error).toContain("stopped trying again");
    // One that lasted the longest wait starts the count again.
    Object.assign(RETRY, { ...was, first: 20, cap: 100 });
    await m.ensure("sse");
    await cut();
    await until(() => now().state === "ready", "the server again");
    await Bun.sleep(300);
    expect(await cut()).toMatchObject({ attempt: 1 });
  } finally {
    Object.assign(RETRY, was);
    m.dispose();
    s.stop();
  }
});

test("a server found to speak the older transport is found again once it moved to Streamable HTTP, and an outage is no move", async () => {
  // Reconnected by the owner, then by itself.
  for (const again of ["reconnect", "ensure"] as const) {
    const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
    const old = startSseMcp();
    let s: { stop(): unknown } = old;
    const row = () => m.list().find((x) => x.name === "s")!;
    const gone = async () => {
      s.stop();
      await until(() => row().state === "error", "the ended stream noticed");
    };
    // The same address: what `fetch` answers there from now on.
    const serve = (fetch: (req: Request) => Response | Promise<Response>) => { const b = Bun.serve({ port: old.port!, hostname: "127.0.0.1", fetch }); s = { stop: () => b.stop(true) }; };
    try {
      (m as any).addEntry("s", { url: old.url, timeout_secs: 2 });
      await m.ensure("s");
      expect(row().sse).toBe(true);
      await gone();
      if (again === "ensure") {
        serve(() => new Response("not deployed", { status: 404 }));
        await expect(m.ensure("s")).rejects.toThrow("no event stream");
        s.stop();
        s = startSseMcp({ port: old.port! });
        await m.ensure("s");
        expect(row().sse).toBe(true);
        await gone();
      }
      serve(async (req) => {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const q = (await req.json()) as any;
        if (q.id === undefined) return new Response(null, { status: 202 });
        const result = q.method === "initialize" ? { protocolVersion: "2025-11-25", capabilities: { tools: {} } } : q.method === "tools/list" ? { tools: [] } : undefined;
        return Response.json({ jsonrpc: "2.0", id: q.id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) });
      });
      await m[again]("s");
      expect([row().state, row().sse]).toEqual(["ready", undefined]);
    } finally {
      m.dispose();
      s.stop();
    }
  }
});

test("a refusal is not retried, and the waits double to the cap", () => {
  expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => retryDelay(n))).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
  expect(networkFailure(Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" }))).toBe(true);
  expect(networkFailure(new Error("initialize timed out after 30s"))).toBe(true);
  expect(networkFailure(new Error("HTTP 503"))).toBe(true);
  expect(networkFailure(new Error("HTTP 401"))).toBe(false);
  expect(networkFailure(new Error("the server sent a malformed reply"))).toBe(false);
});

// A stdio server's answer is a line held to a bound; an HTTP server's is held to the same, however it comes.
test("an HTTP server's answer with no end is read to a bound, its request fails and the response is let go", async () => {
  let sent = 0, cancelled = 0;
  const part = new TextEncoder().encode("x".repeat(1 << 18));
  const endless = (head: string) => {
    let first = true;
    return new ReadableStream({
      async pull(c) {
        if (first) { first = false; return c.enqueue(new TextEncoder().encode(head)); }
        await Bun.sleep(1);
        if ((sent += part.length) > 64 << 20) return c.close();
        c.enqueue(part);
      },
      cancel() { cancelled++; },
    });
  };
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const m = (await req.json()) as any;
    if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
    if (m.id === undefined) return new Response(null, { status: 202 });
    const kind = m.params.name;
    if (kind === "wide") return new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "y".repeat(3 << 20) }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (kind === "lines") return new Response(endless("data: \n".repeat(1 << 20)), { headers: { "content-type": "text/event-stream" } });
    return new Response(endless(kind === "sse" ? "data: " : "{"), { status: kind === "error" ? 500 : 200, headers: { "content-type": kind === "sse" ? "text/event-stream" : "application/json" } });
  } });
  const c = await McpClient.connect({ kind: "http", url: `http://127.0.0.1:${s.port}/mcp`, headers: {} }, 5000, "legacy");
  try {
    for (const [i, kind] of ["json", "sse", "lines", "error"].entries()) {
      sent = 0;
      await expect(c.callTool(kind, {}, undefined, 10_000)).rejects.toThrow("the server's answer was too large to read: more than 4194304 bytes");
      expect(sent).toBeLessThan(32 << 20);
      await until(() => cancelled === i + 1, `the ${kind} response to be let go`);
    }
    expect(((await c.callTool("wide", {})).content![0] as { text: string }).text.length).toBe(3 << 20);
  } finally {
    c.close();
    s.stop(true);
  }
});

// 2025-11-25 transports, Resumability and Redelivery: a server may close a request's stream once it gave an event ID.
test("a request whose stream ends after an event ID is resumed from it, and fails when the server refuses that", async () => {
  const gets: (string | null)[] = [];
  let answer: "result" | "refuse" = "result", call: any, posts = 0, retry = 50;
  const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (req.method === "GET") {
      gets.push(req.headers.get("last-event-id"));
      if (answer === "refuse") return new Response(null, { status: 405 });
      // Closed once more with nothing but a newer ID, then the answer.
      return gets.length === 1 ? sse("id: 2\ndata: \n\n") : sse(`id: 3\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { content: [{ type: "text", text: "late" }] } })}\n\n`);
    }
    const m = (await req.json()) as any;
    if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } });
    if (m.id === undefined) return new Response(null, { status: 202 });
    call = m;
    posts++;
    return m.params.name === "plain" ? sse(": nothing\n\n") : sse(`id: 1\nretry: ${retry}\ndata: \n\n`);
  } });
  const c = await McpClient.connect({ kind: "http", url: `http://127.0.0.1:${s.port}/mcp`, headers: {} }, 5000, "legacy");
  try {
    expect((await c.callTool("slow", {})).content).toEqual([{ type: "text", text: "late" }]);
    expect(gets).toEqual(["1", "2"]);
    expect(posts).toBe(1);
    answer = "refuse";
    await expect(c.callTool("slow", {})).rejects.toThrow("tools/call: the server closed the response without an answer");
    expect(gets).toEqual(["1", "2", "1"]);
    // With no event ID there is nothing to resume from.
    await expect(c.callTool("plain", {})).rejects.toThrow("the server closed the response without an answer");
    expect(gets.length).toBe(3);
    // The call's own timeout ends the wait.
    answer = "result";
    await expect(c.callTool("slow", {}, undefined, 200)).rejects.toThrow("timed out");
    await Bun.sleep(1200);
    expect(gets.length).toBe(3);
    // A wait longer than a timer holds is a long wait, not none.
    retry = 10 ** 12;
    await expect(c.callTool("slow", {}, undefined, 200)).rejects.toThrow("timed out");
    expect(gets.length).toBe(3);
    expect(c.inflight).toBe(0);
  } finally {
    c.close();
    s.stop(true);
  }
}, 15_000);
