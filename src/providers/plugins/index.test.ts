import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PluginProcess } from "./host.ts";
import { Plugins } from "./index.ts";
import { Providers } from "../registry.ts";

// Each test points the config folder at one of its own and puts back the one the run started with.
const CONFIG_BEFORE = process.env.KEEL_CONFIG_DIR!;

// A hot reload builds a new plugin registry in the same process: a plugin
// whose entry did not change keeps its process; a changed entry restarts.
const stub = join(import.meta.dir, "../../../test/fixtures/plugin-check-stub.ts");

test("a reload keeps an unchanged plugin's process and restarts a changed one", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "keel-plugins-"));
  const conf = join(dir, "config");
  process.env.KEEL_CONFIG_DIR = conf;
  mkdirSync(conf);
  const write = (args: string) => writeFileSync(join(conf, "plugins.toml"), `[plugins.stub]\ncommand = "${stub}"\nargs = [${args}]\n`);
  write("");
  const a = new Plugins(dir, () => {});
  try {
    a.load();
    await a.settled();
    const pid = a.procs.get("stub")!.pid;
    expect(pid).toBeGreaterThan(0);
    const b = new Plugins(dir, () => {});
    b.load();
    await b.settled();
    expect(b.procs.get("stub")!.pid).toBe(pid);
    expect(b.procs.get("stub")!.state).toBe("ready");
    write(`"leak"`);
    b.load();
    await b.settled();
    expect(b.procs.get("stub")!.pid).not.toBe(pid);
    b.killAll();
  } finally {
    a.killAll();
    process.env.KEEL_CONFIG_DIR = CONFIG_BEFORE;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

// A plugin that cannot start is one failure: its process ends, the call the
// start was waiting on fails and the start itself fails, all for one cause.
for (const [name, command, said] of [
  ["exits at once", "/usr/bin/false", "plugin gone-a its output ended"],
  ["is not there", "/nonexistent/keel-plugin", "plugin gone-b start failed: ENOENT"],
] as const) {
  test(`a plugin whose command ${name} is captured once a start, and restarts once`, async () => {
    const id = said.split(" ")[1]!;
    const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "keel-plugins-"));
    const conf = join(dir, "config");
    process.env.KEEL_CONFIG_DIR = conf;
    mkdirSync(conf);
    writeFileSync(join(conf, "plugins.toml"), `[plugins.${id}]\ncommand = "${command}"\n`);
    const got: { message: string; ctx: any }[] = [];
    const p = new Plugins(dir, (e, ctx) => got.push({ message: (e as Error).message, ctx }));
    try {
      p.load();
      await p.settled();
      await Bun.sleep(300);
      expect(got.map((g) => g.message.slice(0, said.length))).toEqual([said]);
      expect(got[0]!.ctx).toMatchObject({ plugin: id, at: "start" });
      expect(p.procs.get(id)!.state).toBe("restarting");
      // The restart a second later is one start, failing the same way once more (the one
      // after it waits two seconds, so a second report beside it would show here).
      for (let i = 0; i < 100 && got.length < 2; i++) await Bun.sleep(50);
      await Bun.sleep(200);
      expect(got.length).toBe(2);
    } finally {
      p.killAll();
      process.env.KEEL_CONFIG_DIR = CONFIG_BEFORE;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
}

// A plugin that refuses the host is stopped for good: one capture, no restart.
test("a plugin that refuses the host is captured once and not started again", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "keel-plugins-"));
  const conf = join(dir, "config");
  process.env.KEEL_CONFIG_DIR = conf;
  mkdirSync(conf);
  writeFileSync(join(conf, "plugins.toml"), `[plugins.stub]\ncommand = "${stub}"\nargs = ["refuse"]\n`);
  const got: { message: string; ctx: any }[] = [];
  const p = new Plugins(dir, (e, ctx) => got.push({ message: (e as Error).message, ctx }));
  try {
    p.load();
    await p.settled();
    await Bun.sleep(1500); // longer than the first restart delay
    expect(got.map((g) => [g.message, g.ctx.plugin, g.ctx.at])).toEqual([["plugin stub: this host is not supported", "stub", "start"]]);
    const proc = p.procs.get("stub")!;
    expect([proc.state, proc.reason]).toEqual(["stopped", "the plugin refused this host: plugin stub: this host is not supported"]);
  } finally {
    p.killAll();
    process.env.KEEL_CONFIG_DIR = CONFIG_BEFORE;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

// A plugin's openai_responses route is a server that speaks the protocol, not
// known to be OpenAI's: its system prompt goes as `instructions`, unless its
// plugins.toml entry says `system_prompt = "developer"`.
test("a plugin's Responses route keeps instructions unless its entry puts the system prompt in the input", async () => {
  const { codecFor } = await import("./index.ts");
  const { readPlugins } = await import("./config.ts");
  const decl = { id: "p", label: "P", wire: "openai_responses", system_prefix: "Prefix." };
  const req = { model: "m", system: "sys", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], signal: new AbortController().signal } as any;
  const ctx = { origin: "plug/p:m", sessionKey: "k", efforts: [] };
  const plain = codecFor(decl, true).body(req, ctx);
  expect(plain.instructions).toBe("Prefix.\n\nsys");
  expect(plain.input.map((it: any) => it.role)).toEqual(["user"]);
  const dev = codecFor(decl, true, "developer").body(req, ctx);
  expect("instructions" in dev).toBe(false);
  expect(dev.input[0]).toEqual({ type: "message", role: "developer", content: [{ type: "input_text", text: "Prefix.\n\nsys" }] });

  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "keel-plugins-"));
  process.env.KEEL_CONFIG_DIR = dir;
  try {
    const write = (v: string) => writeFileSync(join(dir, "plugins.toml"), `[plugins.stub]\ncommand = "${stub}"\n[plugins.stub.providers.p]\nsystem_prompt = "${v}"\n`);
    write("developer");
    const ok = readPlugins().entries[0]!;
    expect(ok.problem).toBeUndefined();
    expect(ok.providers.p!.system_prompt).toBe("developer");
    write("first");
    expect(readPlugins().entries[0]!.problem).toContain("system_prompt");
  } finally {
    process.env.KEEL_CONFIG_DIR = CONFIG_BEFORE;
    rmSync(dir, { recursive: true, force: true });
  }
});

// A plugin of this test's own: `body` answers a request ("m" is the message, `out` writes one), its lines so far are in seen().
async function plugged(body: string, max = 0, settle = true) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "keel-plugins-"));
  const log = join(dir, "seen");
  const file = join(dir, "plugin.ts");
  writeFileSync(log, "");
  writeFileSync(file, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const out = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");

for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line), p = m.params;
  appendFileSync(${JSON.stringify(log)}, m.method + "\\n");
  if (m.method === "initialize") out({ id: m.id, result: { protocol_version: 1, plugin: { id: p.plugin_id }, providers: [{ id: "p", label: "P", wire: "chat_completions" }], capabilities: { max_concurrent: ${max}, ping: true } } });
  else if (m.method === "models/list") out({ id: m.id, result: { providers: [] } });
  else if (m.method === "shutdown") { out({ id: m.id, result: {} }); process.exit(0); }
  else { ${body} }
}
`, { mode: 0o755 });
  const errors: string[] = [];
  const proc = new PluginProcess({ id: "own", command: file, args: [], enabled: true, env: [], providers: {}, settings: {}, fingerprint: "" } as any, dir, "0", (e) => errors.push((e as Error).message));
  proc.start();
  if (settle) await proc.whenSettled();
  const ask = (signal = new AbortController().signal) => (async () => {
    let text = "";
    for await (const e of proc.request({ provider: proc.providers[0]!, model: "m", sessionId: "s", operation: "turn", headers: {}, body: {}, signal })) text += e.data;
    return text;
  })().catch((e) => `${e.kind}: ${e.message}`);
  const seen = (method: string) => readFileSync(log, "utf8").split("\n").filter((l) => l === method).length;
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(25); expect(ok()).toBe(true); };
  return { proc, ask, seen, until, errors, end: () => { proc.killNow(); rmSync(dir, { recursive: true, force: true }); } };
}
// Answers a request with one event, its end when `ms` have passed.
const answer = (ms: number) => `
  if (m.method === "request/start") {
    const request_id = p.request_id;
    out({ id: m.id, result: {} });
    out({ method: "response/head", params: { request_id, status: 200 } });
    out({ method: "response/chunk", params: { request_id, data: btoa("data: hi\\n\\n") } });
    setTimeout(() => out({ method: "response/end", params: { request_id } }), ${ms});
  }`;

// A process given up as hung is alive for some seconds more, and can write what it owed after its replacement started.
test("the late answer of a plugin process that was replaced does not end the new one", async () => {
  const t = await plugged(`${answer(2000)}
    if (m.method === "ping") setTimeout(() => out({ id: m.id, result: {} }), 2500);`);
  try {
    const first = t.proc.pid;
    expect(await t.proc.call("ping", {}, 200).catch((e) => e.kind)).toBe("network");
    await t.until(() => t.proc.state === "ready");
    const second = t.proc.pid;
    expect(second).not.toBe(first);
    // Under way when the first process answers.
    expect(await t.ask()).toBe("hi");
    expect([t.proc.pid, t.proc.state, t.proc.violations.count]).toEqual([second, "ready", 0]);
  } finally { t.end(); }
}, 30_000);

test("a plugin request stopped while it waits for a slot ends at once and is never sent", async () => {
  const t = await plugged(answer(1500), 1);
  try {
    const first = t.ask();
    await t.until(() => t.seen("request/start") === 1);
    const stop = new AbortController();
    const queued = t.ask(stop.signal), next = t.ask();
    await Bun.sleep(50);
    stop.abort();
    expect(await Promise.race([queued, first])).toBe("cancelled: cancelled");
    // One stopped before it asked is not sent either, and the slot goes to the next in line.
    expect(await t.ask(stop.signal)).toBe("cancelled: cancelled");
    expect(await Promise.all([first, next])).toEqual(["hi", "hi"]);
    expect(t.seen("request/start")).toBe(2);
  } finally { t.end(); }
}, 30_000);

test("a stopped plugin fails its requests in flight, sent and queued, at once", async () => {
  const t = await plugged(answer(600_000), 1);
  try {
    const sent = t.ask(), queued = t.ask();
    await t.until(() => t.seen("request/start") === 1);
    t.proc.stop("its entry changed");
    const late = Bun.sleep(3000).then(() => "still waiting");
    expect(await Promise.race([sent, late])).toBe("network: plugin own stopped: its entry changed");
    expect(await Promise.race([queued, late])).toBe("network: plugin own is stopped");
    expect(t.seen("request/start")).toBe(1);
  } finally { t.end(); }
}, 30_000);

// The wait for a plugin that is starting ends with its stop too, and its start does not go on.
test("a plugin stopped while it starts stays stopped", async () => {
  const t = await plugged("", 0, false);
  try {
    const asked = t.ask();
    t.proc.stop("its entry changed");
    await t.proc.whenSettled();
    expect(await asked).toBe("network: plugin own is stopped: its entry changed");
    expect(t.proc.state).toBe("stopped");
  } finally { t.end(); }
}, 30_000);

// A turn keeps the provider it resolved for every attempt and every later request.
test("a retry on the provider a turn resolved goes to its plugin's restarted process", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "keel-plugins-"));
  const conf = join(dir, "config"), file = join(dir, "plugin.ts");
  mkdirSync(conf);
  // Its first argument: "hang" never ends an answer, "bare" offers another provider, any other is the reply.
  writeFileSync(file, `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const mode = process.argv[2], id = mode === "bare" ? "q" : "p";
const out = (m: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line), p = m.params;
  if (m.method === "initialize") { await Bun.sleep(300); out({ id: m.id, result: { protocol_version: 1, plugin: { id: p.plugin_id }, providers: [{ id, label: "P", wire: "chat_completions" }], capabilities: {} } }); }
  else if (m.method === "models/list") out({ id: m.id, result: { providers: [{ provider: id, models: [{ id: "m1", capabilities: { tools: true } }] }] } });
  else if (m.method === "shutdown") { out({ id: m.id, result: {} }); process.exit(0); }
  else if (m.method === "request/start") {
    const request_id = p.request_id;
    out({ id: m.id, result: {} });
    out({ method: "response/head", params: { request_id, status: 200 } });
    out({ method: "response/chunk", params: { request_id, data: btoa("data: " + JSON.stringify({ choices: [{ delta: { content: mode }, finish_reason: mode === "hang" ? null : "stop" }] }) + "\\n\\n") } });
    if (mode !== "hang") out({ method: "response/end", params: { request_id } });
  }
}
`, { mode: 0o755 });
  const write = (mode: string, more = "") => writeFileSync(join(conf, "plugins.toml"), `[plugins.own]\ncommand = "${file}"\nargs = ["${mode}"]\n${more}`);
  process.env.KEEL_CONFIG_DIR = conf;
  const fetched = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch; // the catalog is not what is tested
  write("hang");
  const providers = new Providers(dir);
  try {
    providers.plugins.load();
    await providers.plugins.settled();
    await (providers as any).refreshProvider(providers.get("own/p"), false);
    const info = providers.current().find((m) => m.id === "own/p:m1")!;
    const provider = (providers as any).wrap(providers.get("own/p"), info);
    const ask = (signal = new AbortController().signal, onDelta = () => {}): Promise<string> =>
      provider.stream({ model: "m1", system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], signal }, onDelta)
        .then((r: any) => r.blocks.map((b: any) => b.text).join(""), (e: any) => `${e.kind} ${e.retryable}: ${e.message}`);
    const begun = Promise.withResolvers<void>();
    const inFlight = ask(undefined, () => begun.resolve());
    await begun.promise;
    write("one");
    providers.plugins.load();
    expect(await inFlight).toBe("network true: plugin own stopped: its entry changed");
    // The new process is still starting: the retry waits for it, and a stopped turn does not.
    const stop = new AbortController();
    const [retry, stopped] = [ask(), ask(stop.signal)];
    stop.abort();
    expect(await stopped).toStartWith("cancelled");
    expect(providers.plugins.procs.get("own")!.state).toBe("starting");
    expect(await retry).toBe("one");
    // Replaced again while it waits: the last one answers.
    write("two");
    providers.plugins.load();
    const twice = ask();
    write("three");
    providers.plugins.load();
    expect(await twice).toBe("three");
    write("four", "[plugins.own.providers.p]\nenabled = false\n");
    providers.plugins.load();
    expect(await ask()).toBe("invalid false: provider own/p: turned off in plugins.toml");
    write("bare");
    providers.plugins.load();
    expect(await ask()).toBe("invalid false: provider own/p: no longer offered by its plugin");
  } finally {
    providers.plugins.killAll();
    providers.shutdown();
    globalThis.fetch = fetched;
    process.env.KEEL_CONFIG_DIR = CONFIG_BEFORE;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
