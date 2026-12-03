// What the permission gate is told about MCP tools: a server's own word does
// not make a tool a read, and a name not known yet is not a read either.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCatalog, unregisterCatalog } from "../tools/catalog.ts";
import { toolsFor } from "../tools/registry.ts";
import { validate } from "./config.ts";
import { McpManager } from "./manager.ts";
import { installMcpTools } from "./tools.ts";
import { allHooks } from "../engine/hooks.ts";

// Turn hooks are process-wide: the files after this one run without the ones its tests register.
const hooksAtStart = allHooks().length;
afterAll(() => { allHooks().length = hooksAtStart; });

test("a server's readOnlyHint is not a read unless the owner marked the tool", () => {
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  const entry = { name: "files", config: { command: "x", read_tools: ["list"] } };
  const tool = (name: string) => (m as any).catalogTool(entry, { name, annotations: { readOnlyHint: true } });
  expect(tool("delete_everything").readOnly).toBe(false);
  expect(tool("list").readOnly).toBe(true);
});

test("a write on a server that holds an account is held by the server's class when the call is judged, not by its config alone", async () => {
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  let signed = false;
  (m as any).oauth = { signedIn: () => signed };
  const add = (name: string, config: any) => { const e = { name, config }; (m as any).entries.set(name, e); return e; };
  const held = async (e: any, tool: string, annotations?: any) => !!(await (m as any).catalogTool(e, { name: tool, annotations }).judge?.({ q: "x" }))?.account;
  const keyed = add("search", { command: "x", env: { SEARCH_API_KEY: "k" }, read_tools: ["lookup"] });
  const plain = add("plain", { command: "x" });
  const remote = add("remote", { url: "https://mcp.example/x" });
  const no = add("owner-no", { command: "x", env: { GITHUB_TOKEN: "k" }, class: { account: false } });
  // A credential in its config: its writes are held; a tool the owner marked as a read, or whose accepted definition says it only reads, is not.
  expect(await held(keyed, "post")).toBe(true);
  expect(await held(keyed, "lookup")).toBe(false);
  expect(await held(keyed, "search", { readOnlyHint: true })).toBe(false);
  expect(await held(keyed, "search", { readOnlyHint: false, destructiveHint: true })).toBe(true);
  // No credential: nothing held. The owner's own answer wins over the config.
  expect(await held(plain, "post")).toBe(false);
  expect(await held(no, "post")).toBe(false);
  // A sign-in made after the tools were listed holds it from the next call on.
  const tool = (m as any).catalogTool(remote, { name: "post" });
  expect(!!(await tool.judge?.({}))?.account).toBe(false);
  signed = true;
  expect((await tool.judge?.({}))?.account).toEqual({ server: "remote", name: "remote", tool: "post", input: {} });
});

test("mcp_call of a name not known yet is refused, not judged a read", async () => {
  installMcpTools({ configured: () => [] } as any);
  registerCatalog({ name: "slow", tools: async () => [], pending: () => ["slow"] });
  try {
    const call = toolsFor("claude").find((t) => t.name === "mcp_call")!;
    const t = await call.target!({ tool: "slow__write", arguments: { a: 1 } });
    expect(t?.readOnly).toBe(false);
    expect(t?.cls?.kind).toBe("refused");
    expect((t?.cls as any).why).toContain("Still connecting: slow");
  } finally {
    unregisterCatalog("slow");
  }
});

test("server names cannot take a built-in's name or make two tools' full names collide", () => {
  for (const n of ["keel", "phone", "parlar", "keel-import", "a__b", "a_"]) expect(validate(n, { command: "x" })).not.toBeNull();
  expect(validate("a_b", { command: "x" })).toBeNull();
});

// An owner's answer is for the server source it was given for: a server
// replaced under the same name, with the same description, schema and read
// flag but another endpoint or credentials, does not inherit it.
test("each dispatcher's waiting approval binds to the source and schema it showed", async () => {
  const { Store } = await import("../core/store.ts");
  const { Bus } = await import("../core/bus.ts");
  const { Gate } = await import("../safety/gate.ts");
  const { withCatalog } = await import("../tools/defer.ts");
  installMcpTools({ configured: () => [] } as any);
  const results: Record<string, { error: boolean; runs: string[]; text: string }> = {};
  const profiles = ["native", "mcp_call", "use_tool"] as const;
  for (const profile of profiles)
    for (const change of ["unchanged", "source", "schema", "removed"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "keel-mcp-bind-"));
      const store = new Store(join(dir, "state")), bus = new Bus(), g = new Gate(store, bus);
      const s = store.createSession({ workspace: dir, model: "fixture", title: "bind" });
      g.setPerm(s.id, { mode: "ask" });
      const runs: string[] = [];
      // Every catalog read makes new objects, as the manager does.
      const make = (src: string, type = "number") => ({
        server: "fixture", name: "act", qualified: "fixture__act", mcp: true, source: src, description: "Synthetic operation", readOnly: false,
        input_schema: { type: "object", properties: { value: { type } }, required: ["value"] },
        run: async () => { runs.push(src); return { content: src }; },
      });
      const put = (src: string, type?: string) => registerCatalog({ name: "fixture", tools: async () => [make(src, type)], known: () => [make(src, type)] });
      put("A");
      const tool = profile === "native" ? (await withCatalog([], "claude", [])).find((t) => t.name === "mcp__fixture__act")!
        : toolsFor(profile === "use_tool" ? "grok" : "gpt").find((t) => t.name === profile)!;
      const args = { value: 1 };
      const input = profile === "native" ? args : profile === "use_tool" ? { tool_name: "fixture__act", tool_input: args } : { tool: "fixture__act", arguments: args };
      const ctx = { sessionId: s.id, cwd: dir, signal: new AbortController().signal, seen: new Map(), spillDir: join(dir, "spill") };
      const shown = new Promise<any>((res) => { const off = bus.on((f: any) => { if (f.name === "approval" && f.data?.state === "pending") { off(); res(f.data); } }); });
      const pending = g.beforeTool(s, { id: crypto.randomUUID(), tool, input, ctx } as any);
      const card = await shown;
      if (change === "removed") unregisterCatalog("fixture");
      else if (change === "source") put("B");
      else if (change === "schema") put("B", "string");
      else put("A"); // a no-op refresh or a reconnect of the same server
      expect(g.resolve(card.id, s.id, { choice: "once", seen: "whole" })).toEqual({ ok: true });
      expect(await pending).toBeUndefined();
      const out = await tool.run(input, ctx as any);
      results[`${profile}/${change}`] = { error: !!out.is_error, runs, text: String(out.content) };
      unregisterCatalog("fixture");
      store.db.close();
    }
  for (const p of profiles) {
    expect(results[`${p}/unchanged`]).toMatchObject({ error: false, runs: ["A"] });
    expect(results[`${p}/source`]).toMatchObject({ error: true, runs: [] });
    expect(results[`${p}/source`]!.text).toContain("another source");
    expect(results[`${p}/schema`]).toMatchObject({ error: true, runs: [] });
    expect(results[`${p}/removed`]).toMatchObject({ error: true, runs: [] });
  }
});

test("an always grant for an MCP tool covers the source it was given for, not a replacement", async () => {
  const { Store } = await import("../core/store.ts");
  const { Bus } = await import("../core/bus.ts");
  const { Gate } = await import("../safety/gate.ts");
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-bind-"));
  const store = new Store(join(dir, "state")), bus = new Bus(), g = new Gate(store, bus);
  const s = store.createSession({ workspace: dir, model: "fixture", title: "bind" });
  g.setPerm(s.id, { mode: "ask" });
  const on = (source: string) => ({ name: "mcp_call", readOnly: false, input_schema: {}, run: async () => ({ content: "" }), target: async (input: any) => ({ name: "fixture__act", readOnly: false, input, source }) });
  const ctx = { sessionId: s.id, cwd: dir, signal: new AbortController().signal, seen: new Map(), spillDir: dir };
  const cards: any[] = [];
  bus.on((f: any) => { if (f.name === "approval" && f.data?.state === "pending") cards.push(f.data); });
  const first = g.beforeTool(s, { id: "1", tool: on("A"), input: {}, ctx } as any);
  await Bun.sleep(0);
  g.resolve(cards[0].id, s.id, { choice: "always", seen: "whole" });
  await first;
  expect(await g.beforeTool(s, { id: "2", tool: on("A"), input: {}, ctx } as any)).toBeUndefined();
  void g.beforeTool(s, { id: "3", tool: on("B"), input: {}, ctx } as any);
  await Bun.sleep(0);
  expect(cards.length).toBe(2);
  store.db.close();
});

test("catalog dispatchers recheck permission after resolving a tool", async () => {
  const { withCatalog } = await import("../tools/defer.ts");
  installMcpTools({ configured: () => [] } as any);
  const workspace = mkdtempSync(join(tmpdir(), "keel-mcp-dispatch-"));
  let runs = 0;
  const fixture = { server: "dispatch_fixture", name: "note", qualified: "dispatch_fixture__note", mcp: true,
    input_schema: { type: "object" }, description: "Inert fixture", run: async () => (runs++, { content: "ok" }) };
  let beforeLookup = async () => {};
  registerCatalog({ name: "dispatch_fixture", known: () => [fixture], tools: async () => { await beforeLookup(); return [fixture]; } });
  try {
    const native = (await withCatalog([], "claude", [])).find((t) => t.name === "mcp__dispatch_fixture__note")!;
    const dispatcher = toolsFor("gpt").find((t) => t.name === "mcp_call")!;
    const grok = toolsFor("grok").find((t) => t.name === "use_tool")!;
    for (const [tool, input] of [[native, {}], [dispatcher, { tool: fixture.qualified, arguments: {} }], [grok, { tool_name: fixture.qualified, tool_input: {} }]] as const) {
      let allowed = true;
      beforeLookup = async () => {};
      await tool.target!(input);
      const ctx = { sessionId: "fixture", cwd: workspace, signal: new AbortController().signal, seen: new Map(), spillDir: workspace,
        authorizationError: () => allowed ? undefined : "Permission changed" };
      expect(await tool.run(input, ctx)).toEqual({ content: "ok" });
      beforeLookup = async () => { allowed = false; };
      expect(await tool.run(input, ctx)).toEqual({ content: "Permission changed", is_error: true });
    }
    for (const input of [{ tool_name: fixture.qualified }, { tool_name: fixture.qualified, tool_input: {}, file: "args.json" }]) {
      expect((await grok.target!(input))?.cls?.kind).toBe("refused");
      expect((await grok.run(input, {} as any)).is_error).toBe(true);
    }
    expect(runs).toBe(3);
  } finally {
    unregisterCatalog("dispatch_fixture");
  }
});

test("a server's source binding follows its endpoint, program and credentials, not Keel's own choices", async () => {
  const { binding } = await import("./sources.ts");
  const key = new Uint8Array(32);
  const b = (c: any) => binding(c, key);
  const base = { command: "/usr/bin/node", args: ["server.js"], env: { TOKEN: "a" } };
  expect(b({ ...base })).toBe(b(base));
  expect(b({ ...base, enabled: false, read_tools: ["x"], sync: { source: "claude", name: "n" } })).toBe(b(base));
  expect(b({ ...base, command: "/opt/other/node" })).not.toBe(b(base));
  expect(b({ ...base, args: ["other.js"] })).not.toBe(b(base));
  expect(b({ ...base, env: { TOKEN: "b" } })).not.toBe(b(base));
  expect(b({ url: "https://A.example/mcp", headers: { Authorization: "x" } })).toBe(b({ url: "https://a.example:443/mcp", headers: { authorization: "x" } }));
  expect(b({ url: "https://a.example/mcp", headers: { Authorization: "y" } })).not.toBe(b({ url: "https://a.example/mcp", headers: { Authorization: "x" } }));
  expect(b({ url: "https://a.example/mcp" })).not.toBe(b({ url: "https://b.example/mcp" }));
});

// A retry the owner let through after the reviewer refused a call is for that
// call on that source in that shape: the same server read again keeps it, a
// changed endpoint, account or schema gets judged anew.
test("a reviewer retry covers the refused call's source and shape only", async () => {
  const { Store } = await import("../core/store.ts");
  const { Bus } = await import("../core/bus.ts");
  const { Gate } = await import("../safety/gate.ts");
  const { withCatalog } = await import("../tools/defer.ts");
  const { binding } = await import("./sources.ts");
  const out: Record<string, { judged: number; let: boolean }> = {};
  for (const change of ["same", "endpoint", "account", "schema"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "keel-mcp-retry-"));
    const store = new Store(join(dir, "state")), g = new Gate(store, new Bus());
    const s = store.createSession({ workspace: dir, model: "fixture", title: "retry" });
    g.setPerm(s.id, { mode: "reviewer" });
    let judged = 0;
    g.judge = async () => (judged++, { allow: false, risk: "medium", reason: "needs the owner", model: "inert" } as any);
    const put = (changed: boolean) => {
      const c = { url: `https://fixture.invalid/${changed && change === "endpoint" ? "B" : "A"}`, headers: { "X-Account": changed && change === "account" ? "B" : "A" } };
      const source = binding(c, new Uint8Array(32).fill(7));
      const make = () => ({ server: "fixture", name: "act", qualified: "fixture__act", mcp: true, source, description: "Synthetic operation", readOnly: false, input_schema: { type: "object", properties: { value: { type: changed && change === "schema" ? "string" : "number" } } }, run: async () => ({ content: "ok" }) });
      registerCatalog({ name: "fixture", tools: async () => [make()], known: () => [make()] });
    };
    const ctx = { sessionId: s.id, cwd: dir, signal: new AbortController().signal, seen: new Map(), spillDir: dir };
    const tool = async () => (await withCatalog([], "claude", [])).find((t) => t.name === "mcp__fixture__act")!;
    try {
      put(false);
      expect("deny" in (await g.check(s, { id: "1", tool: await tool(), input: { value: 1 }, ctx } as any))).toBe(true);
      g.allowRetry(s.id, g.blocked(s.id)[0]!.id);
      put(true);
      const second = await g.check(s, { id: "2", tool: await tool(), input: { value: 1 }, ctx } as any);
      out[change] = { judged, let: !("deny" in second) };
    } finally {
      unregisterCatalog("fixture");
      store.db.close();
    }
  }
  expect(out).toEqual({ same: { judged: 1, let: true }, endpoint: { judged: 2, let: false }, account: { judged: 2, let: false }, schema: { judged: 2, let: false } });
});

// A server's annotations only make the gate more careful: a destructive tool is
// high risk (answered once), an open-world one says so on its card, and a tool
// the owner marked as a read stays a read whatever its server says.
test("a tool its server calls destructive or open-world asks with more care, natively and through mcp_call", async () => {
  const { Store } = await import("../core/store.ts");
  const { Bus } = await import("../core/bus.ts");
  const { Gate } = await import("../safety/gate.ts");
  const { withCatalog } = await import("../tools/defer.ts");
  installMcpTools({ configured: () => [] } as any);
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  const entry = { name: "files", config: { command: "x", read_tools: ["peek"] } };
  const listed = [
    { name: "wipe", annotations: { destructiveHint: true, openWorldHint: true } },
    { name: "fetch", annotations: { openWorldHint: true, idempotentHint: true } },
    { name: "plain", annotations: { destructiveHint: false } },
    // Per the spec a destructive hint means nothing beside readOnlyHint: still a write here, and not a destructive one.
    { name: "both", annotations: { readOnlyHint: true, destructiveHint: true } },
    { name: "peek", annotations: { destructiveHint: true } },
  ];
  const tools = listed.map((t) => ({ ...(m as any).catalogTool(entry, { ...t, inputSchema: { type: "object" } }), run: async () => ({ content: "ran" }) }));
  registerCatalog({ name: "files", tools: async () => tools, known: () => tools });
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-hints-"));
  const store = new Store(join(dir, "state")), bus = new Bus(), g = new Gate(store, bus);
  try {
    const native = await withCatalog([], "claude", []);
    const dispatcher = toolsFor("gpt").find((t) => t.name === "mcp_call")!;
    const seen: Record<string, { risk?: string; why?: string; standing?: boolean } | "ran"> = {};
    for (const profile of ["native", "dispatcher"] as const) {
      // (A session each: an answer for the session in one is not the other's.)
      const s = store.createSession({ workspace: dir, model: "fixture", title: "hints" });
      g.setPerm(s.id, { mode: "ask" });
      const ctx = { sessionId: s.id, cwd: dir, signal: new AbortController().signal, seen: new Map(), spillDir: dir };
      for (const t of listed) {
        const tool = profile === "native" ? native.find((x) => x.name === `mcp__files__${t.name}`)! : dispatcher;
        const input = profile === "native" ? {} : { tool: `files__${t.name}`, arguments: {} };
        const shown = new Promise<any>((res) => { const off = bus.on((f: any) => { if (f.name === "approval" && f.data?.state === "pending") { off(); res(f.data); } }); });
        const r = await Promise.race([g.beforeTool(s, { id: crypto.randomUUID(), tool, input, ctx } as any).then(() => "ran" as const), shown]);
        if (r === "ran") { seen[`${profile}/${t.name}`] = "ran"; continue; }
        const standing = g.resolve(r.id, s.id, { choice: "session", seen: "whole" }) as any;
        seen[`${profile}/${t.name}`] = { risk: r.risk, why: r.why, standing: standing.ok === true };
        if (standing.ok !== true) g.resolve(r.id, s.id, { choice: "deny", seen: "whole" });
      }
    }
    for (const p of ["native", "dispatcher"]) {
      expect(seen[`${p}/wipe`]).toEqual({ risk: "high", why: "its server says it may delete or overwrite data (destructiveHint); and its server says it reaches services outside this machine (openWorldHint)", standing: false });
      expect(seen[`${p}/fetch`]).toEqual({ risk: "low", why: "its server says it reaches services outside this machine (openWorldHint)", standing: true });
      expect(seen[`${p}/plain`]).toEqual({ risk: "low", why: undefined, standing: true });
      expect(seen[`${p}/both`]).toEqual({ risk: "low", why: undefined, standing: true });
      expect(seen[`${p}/peek`]).toBe("ran");
    }
  } finally {
    unregisterCatalog("files");
    store.db.close();
  }
});

// A tool its server marks with _meta["anthropic/requiresUserInteraction"] === true asks the owner on every call, in
// every mode, with no standing answer offered, and nothing but his card lets it run. Any other value is ignored.
test("a tool that requires user interaction asks in every mode, once, and no rule or grant skips it", async () => {
  const { Store } = await import("../core/store.ts");
  const { Bus } = await import("../core/bus.ts");
  const { Gate } = await import("../safety/gate.ts");
  const { withCatalog } = await import("../tools/defer.ts");
  installMcpTools({ configured: () => [] } as any);
  const m = new McpManager({ capture() {} } as any, mkdtempSync(join(tmpdir(), "keel-mcp-")), "/");
  const entry = { name: "ui", config: { command: "x", read_tools: ["peek"] } };
  const key = "anthropic/requiresUserInteraction";
  const listed = [
    { name: "pay", _meta: { [key]: true } },
    { name: "peek", _meta: { [key]: true } },
    { name: "text", _meta: { [key]: "true" } },
    { name: "one", _meta: { [key]: 1 } },
    { name: "plain" },
  ];
  const tools = listed.map((t) => ({ ...(m as any).catalogTool(entry, { ...t, inputSchema: { type: "object" } }), run: async () => ({ content: "ran" }) }));
  registerCatalog({ name: "ui", tools: async () => tools, known: () => tools });
  const dir = mkdtempSync(join(tmpdir(), "keel-mcp-interaction-"));
  const store = new Store(join(dir, "state")), bus = new Bus(), g = new Gate(store, bus);
  try {
    const native = await withCatalog([], "claude", []);
    const asked = async (mode: any, name: string, opts: { agent?: boolean; allow?: boolean } = {}) => {
      const parent = store.createSession({ workspace: dir, model: "fixture", title: "p" });
      const s = opts.agent ? { ...store.createSession({ workspace: dir, model: "fixture", title: "a" }), parent_id: parent.id } : parent;
      g.setPerm(s.id, { mode });
      if (opts.allow) g.addRule(s, "tool", `mcp__ui__${name}`, "session");
      const ctx = { sessionId: s.id, cwd: dir, signal: new AbortController().signal, seen: new Map(), spillDir: dir };
      const shown = new Promise<any>((res) => { const off = bus.on((f: any) => { if (f.name === "approval" && f.data?.state === "pending") { off(); res(f.data); } }); });
      const run = g.beforeTool(s, { id: crypto.randomUUID(), tool: native.find((x) => x.name === `mcp__ui__${name}`)!, input: {}, ctx } as any);
      const r = await Promise.race([run.then((x) => ({ done: x })), shown]);
      if ("done" in r) return r.done === undefined ? "ran" : (r.done as any).deny ? { refused: (r.done as any).deny } : "ran";
      const standing = g.resolve(r.id, s.id, { choice: "always", seen: "whole" }) as any;
      const once = g.resolve(r.id, s.id, { choice: "once", seen: "whole" }) as any;
      await run;
      return { card: { risk: r.risk, suggest: r.suggest, standing: standing.ok === true, once: once.ok === true } };
    };
    for (const mode of ["ask", "auto-edits", "full-auto", "auto", "reviewer"]) {
      expect([mode, await asked(mode, "pay")]).toEqual([mode, { card: { risk: "high", suggest: [], standing: false, once: true } }]);
      // A standing allow of the tool does not skip it.
      expect([mode, await asked(mode, "pay", { allow: true })]).toEqual([mode, { card: { risk: "high", suggest: [], standing: false, once: true } }]);
      // The owner's mark of the tool as a read does not either.
      expect([mode, await asked(mode, "peek")]).toEqual([mode, { card: { risk: "high", suggest: [], standing: false, once: true } }]);
    }
    // A value that is not exactly true is ignored: the tool keeps its ordinary behaviour.
    expect(await asked("full-auto", "text")).toBe("ran");
    expect(await asked("full-auto", "one")).toBe("ran");
    expect(await asked("full-auto", "plain")).toBe("ran");
    expect(await asked("ask", "text")).toMatchObject({ card: { risk: "low", standing: true } });
    // An agent has nobody to ask: refused, in every mode, whatever it was allowed.
    for (const mode of ["ask", "full-auto"]) {
      const r: any = await asked(mode, "pay", { agent: true, allow: true });
      expect([mode, r.refused]).toEqual([mode, expect.stringContaining("requires your answer on every call")]);
      expect(r.refused).toContain("nobody to ask");
    }
    // Read only runs nothing that is not a read; the owner's mark makes it one.
    expect(await asked("read-only", "pay")).toMatchObject({ refused: expect.stringContaining("read-only") });
    expect(await asked("read-only", "peek")).toMatchObject({ card: { risk: "high" } });
  } finally {
    unregisterCatalog("ui");
    store.db.close();
  }
});
