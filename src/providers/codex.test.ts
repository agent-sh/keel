// The ChatGPT backend lists only the models a client of the version asked for
// knows. Codex's models cache names the version of whichever Codex wrote it
// last, which can be an older install than the one this daemon runs.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexProvider, newerVersion } from "./codex.ts";
import { accountState } from "../admin/classes.ts";
import { configDir } from "./config.ts";
import { XaiProvider } from "./xai.ts";

test("newer of two versions compares numbers, not text", () => {
  expect(newerVersion("0.9.0", "0.10.0")).toBe("0.10.0");
  expect(newerVersion("1.2.3", undefined)).toBe("1.2.3");
  expect(newerVersion(undefined, undefined)).toBeUndefined();
});

test("the listing asks for the installed Codex's version over an older cache, and sees an upgrade without a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-codex-"));
  const home = join(dir, "home"), bin = join(dir, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" }, last_refresh: new Date().toISOString() }));
  writeFileSync(join(home, "models_cache.json"), JSON.stringify({ client_version: "0.1.0", models: [] }));
  const codex = (v: string) => { writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "codex-cli ${v}"\n`); chmodSync(join(bin, "codex"), 0o755); };
  codex("0.3.0");
  const asked: string[] = [];
  const server = Bun.serve({ port: 0, fetch: (req) => { asked.push(new URL(req.url).searchParams.get("client_version") ?? ""); return Response.json({ models: [] }); } });
  const env = { home: process.env.CODEX_HOME, base: process.env.KEEL_CODEX_BASE_URL, path: process.env.PATH };
  process.env.CODEX_HOME = home;
  process.env.KEEL_CODEX_BASE_URL = `http://127.0.0.1:${server.port}`;
  process.env.PATH = `${bin}:${env.path}`;
  try {
    const p = new CodexProvider();
    await p.list();
    expect(asked.at(-1)).toBe("0.3.0");
    // Codex upgraded while the daemon runs: the next listing asks for the new version.
    codex("0.4.10");
    await p.list();
    expect(asked.at(-1)).toBe("0.4.10");
    // A cache written by a newer Codex than the one on PATH wins.
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ client_version: "0.5.0", models: [] }));
    await p.list();
    expect(asked.at(-1)).toBe("0.5.0");
  } finally {
    server.stop(true);
    for (const [k, v] of [["CODEX_HOME", env.home], ["KEEL_CODEX_BASE_URL", env.base], ["PATH", env.path]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

// A stand-in for the backend's Responses route over HTTP and WebSocket. Like
// the documented stream, each response event carries the response object, and
// in it the tool catalog the request sent and the usage's attribution per item,
// unless the request's x-codex-exclude names them.
function echoingBackend() {
  const seen: { via: string; exclude: string | null; fields: string | null }[] = [];
  let bytes = 0;
  const events = (body: any, exclude: string, fields = "") => {
    const drop = new Set(exclude.split(",").map((s) => s.trim()));
    const usage = { input_tokens: 1200, output_tokens: 7, input_tokens_details: { cached_tokens: 1000 }, ...(drop.has("usage.attribution") ? {} : { attribution: (body.tools ?? []).map((t: any) => ({ tool: t.name, input_tokens: 40 })) }) };
    const response = (status: string, more: object = {}) => ({ id: "resp_1", status, model: body.model, ...(drop.has("tools") ? {} : { tools: body.tools ?? [] }), ...more });
    const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] };
    // A reasoning item: the ciphertext comes with it when added unless the request
    // asked to drop it, and always on the done item.
    const rs = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "think" }] };
    const addedFields = fields.includes("reasoning.added.encrypted_content") ? rs : { ...rs, encrypted_content: "ENC-ADDED" };
    return [
      { type: "response.created", response: response("in_progress") },
      { type: "response.in_progress", response: response("in_progress") },
      { type: "response.output_item.added", output_index: 0, item: addedFields },
      { type: "response.output_item.done", output_index: 0, item: { ...rs, encrypted_content: "ENC-DONE" } },
      { type: "response.output_item.done", output_index: 1, item },
      { type: "response.completed", response: response("completed", { output: [item], usage }) },
    ].map((e) => JSON.stringify(e));
  };
  const srv = Bun.serve({
    port: 0,
    async fetch(req, s) {
      const exclude = req.headers.get("x-codex-exclude");
      const fields = req.headers.get("x-codex-exclude-stream-fields");
      if (req.headers.get("upgrade") === "websocket") {
        seen.push({ via: "ws", exclude, fields });
        return s.upgrade(req, { data: { exclude: exclude ?? "", fields: fields ?? "" } }) ? undefined : new Response("no", { status: 400 });
      }
      seen.push({ via: new URL(req.url).pathname, exclude, fields });
      const out = events(await req.json(), exclude ?? "", fields ?? "").map((e) => `data: ${e}\n\n`).join("");
      bytes += out.length;
      return new Response(out, { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      data: {} as { exclude: string; fields: string },
      message(ws, raw) {
        for (const e of events(JSON.parse(String(raw)), ws.data.exclude, ws.data.fields)) { bytes += e.length; ws.send(e); }
      },
    },
  });
  return { base: `http://127.0.0.1:${srv.port}`, seen, bytes: () => bytes, stop: () => srv.stop(true) };
}

// Codex asks the backend not to echo the tool catalog or the attribution per
// item on every Responses request and handshake (openai/codex#62863, #63219):
// each response event of a stream repeats the whole catalog otherwise.
test("a response is asked without the echoed tool catalog over HTTP and the socket, and its usage is still read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-codex-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" }, last_refresh: new Date().toISOString() }));
  const b = echoingBackend();
  const env = { home: process.env.CODEX_HOME, base: process.env.KEEL_CODEX_BASE_URL, broker: process.env.KEEL_PROVIDER_ENV_FILE };
  process.env.CODEX_HOME = dir;
  process.env.KEEL_CODEX_BASE_URL = b.base;
  delete process.env.KEEL_PROVIDER_ENV_FILE;
  // A catalog of 40 tools of about 4 KB each: the size a turn's tools zone has.
  const tools = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, description: "d".repeat(3000), input_schema: { type: "object", properties: { a: { type: "string", description: "x".repeat(1000) } } } }));
  const ask = (sessionKey?: string) => new CodexProvider().stream({ model: "gpt-test", system: "be brief", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools, signal: new AbortController().signal, sessionKey }, () => {});
  try {
    const http = await ask();
    const ws = await ask("s1");
    const fields = "reasoning.added.encrypted_content,delta.sequence_number";
    expect(b.seen).toEqual([{ via: "/responses", exclude: "tools,usage.attribution", fields }, { via: "ws", exclude: "tools,usage.attribution", fields }]);
    // The ciphertext replays from the done item, though the added one carried none.
    for (const r of [http, ws]) expect((r.blocks.find((c) => c.type === "thinking") as any)?.opaque).toMatchObject({ type: "reasoning", encrypted_content: "ENC-DONE" });
    for (const r of [http, ws]) expect(r.usage).toMatchObject({ input: 200, cache_read: 1000, output: 7 });
    // Four response events with the catalog in three would be over 450 KB a call.
    expect(b.bytes()).toBeLessThan(4000);
  } finally {
    b.stop();
    for (const [k, v] of [["CODEX_HOME", env.home], ["KEEL_CODEX_BASE_URL", env.base], ["KEEL_PROVIDER_ENV_FILE", env.broker]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

// A request over the socket's message limit: the server closes with 1009 before
// any text (openai/codex#60840). It goes over HTTP once with the session's cache
// key, no retry is counted, and the size is remembered so the next one that large
// is not uploaded again. Smaller requests keep using the socket.
test("a request over the socket's message limit goes over HTTP once with its cache key, and the socket serves the next", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-codex-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-access", refresh_token: "fixture-refresh" }, last_refresh: new Date().toISOString() }));
  const LIMIT = 20_000;
  const log: string[] = [];
  const httpKeys: unknown[] = [];
  const answer = (id: string) => [
    { type: "response.created", response: { id, status: "in_progress" } },
    { type: "response.completed", response: { id, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 5, output_tokens: 1 } } },
  ].map((e) => JSON.stringify(e));
  const srv = Bun.serve({
    port: 0,
    async fetch(req, s) {
      if (req.headers.get("upgrade") === "websocket") {
        log.push("handshake");
        return s.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 });
      }
      const body: any = await req.json();
      log.push("http");
      httpKeys.push(body.prompt_cache_key);
      return new Response(answer("resp_http").map((e) => `data: ${e}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      data: {} as Record<string, never>,
      message(ws, raw) {
        const text = String(raw);
        log.push(`ws ${text.length > LIMIT ? "big" : "small"}`);
        if (text.length > LIMIT) { ws.close(1009, "message too big"); return; }
        for (const e of answer("resp_ws")) ws.send(e);
      },
    },
  });
  const env = { home: process.env.CODEX_HOME, base: process.env.KEEL_CODEX_BASE_URL, broker: process.env.KEEL_PROVIDER_ENV_FILE };
  process.env.CODEX_HOME = dir;
  process.env.KEEL_CODEX_BASE_URL = `http://127.0.0.1:${srv.port}`;
  delete process.env.KEEL_PROVIDER_ENV_FILE;
  const p = new CodexProvider();
  const ask = (size: number) => p.stream({ model: "gpt-test", system: "be brief", messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(size) }] }], tools: [], signal: new AbortController().signal, sessionKey: "s1" }, () => {});
  try {
    await ask(10);
    expect(log).toEqual(["handshake", "ws small"]);
    log.length = 0;
    // Over the limit: the socket is closed on it, this request goes over HTTP.
    expect((await ask(LIMIT * 2)).blocks).toMatchObject([{ type: "text", text: "ok" }]);
    expect(log).toEqual(["ws big", "http"]);
    log.length = 0;
    // The refused size is not uploaded again: the new socket it opened is left open.
    await ask(LIMIT * 2);
    expect(log).toEqual(["handshake", "http"]);
    log.length = 0;
    // The session's key still has its socket: a small request uses it.
    await ask(10);
    expect(log).toEqual(["ws small"]);
    expect(httpKeys.every((k) => typeof k === "string" && k.length > 0)).toBe(true);
  } finally {
    srv.stop(true);
    for (const [k, v] of [["CODEX_HOME", env.home], ["KEEL_CODEX_BASE_URL", env.base], ["KEEL_PROVIDER_ENV_FILE", env.broker]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

const jwt = (msLeft: number, n = "") => `h.${Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + msLeft) / 1000), n })).toString("base64url")}.s`;

// The sign-in server's own fault says nothing of the sign-in: the token in hand is used while it lasts.
test("a sign-in server that fails for now does not end the ChatGPT or Grok sign-in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-renew-"));
  const env = { CODEX_HOME: process.env.CODEX_HOME, KEEL_CONFIG_DIR: process.env.KEEL_CONFIG_DIR };
  process.env.CODEX_HOME = process.env.KEEL_CONFIG_DIR = dir;
  const real = globalThis.fetch;
  let answer = { status: 503, error: "unavailable" };
  globalThis.fetch = (async () => Response.json({ error: answer.error }, { status: answer.status })) as unknown as typeof fetch;
  const codex = (left: number) => {
    const token = jwt(left);
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: token, refresh_token: "fixture-refresh" } }));
    return { token, ask: (force = false) => new CodexProvider().signIn(force).then((s) => s.token) };
  };
  const grok = (left: number) => {
    writeFileSync(join(configDir(), "xai-auth.json"), JSON.stringify({ access_token: "fixture-grok", refresh_token: "fixture-refresh", expires_at_ms: Date.now() + left, obtained_at_ms: 1, surface: "api" }));
    return { token: "fixture-grok", ask: (force = false): Promise<string> => (new XaiProvider() as any).fresh(force).then((g: any) => g.access_token) };
  };
  try {
    for (const make of [codex, grok]) {
      for (const [status, kind] of [[503, "server"], [429, "rate"]] as const) {
        answer = { status, error: "unavailable" };
        const live = make(4 * 60_000);
        expect(await live.ask()).toBe(live.token);
        // The backend refused the token, or it has expired: the renewal is tried again, not given up.
        for (const e of [await live.ask(true).catch((x) => x), await make(-1000).ask().catch((x) => x)]) {
          expect(e).toMatchObject({ kind, status, retryable: true });
          expect(accountState(e)).toBeUndefined();
        }
      }
      answer = { status: 400, error: "invalid_grant" };
      const e = await make(4 * 60_000).ask().catch((x) => x);
      expect(e).toMatchObject({ kind: "auth", retryable: false });
      expect(accountState(e)).toBe("auth");
    }
  } finally {
    globalThis.fetch = real;
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

// A socket is authenticated once, at its handshake: another account's requests never go over it.
test("a session that goes on after a sign-in to another account opens a socket for that account", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-codex-"));
  const signIn = (account_id: string) => writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: `fixture-${account_id}`, refresh_token: "fixture-refresh", account_id } }));
  const accounts: (string | null)[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req, s) { return s.upgrade(req, { data: { account: req.headers.get("chatgpt-account-id") } }) ? undefined : new Response("no", { status: 400 }); },
    websocket: {
      data: {} as { account: string | null },
      message(ws) {
        accounts.push(ws.data.account);
        ws.send(JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 1 } } }));
      },
    },
  });
  const env = { CODEX_HOME: process.env.CODEX_HOME, KEEL_CODEX_BASE_URL: process.env.KEEL_CODEX_BASE_URL, KEEL_PROVIDER_ENV_FILE: process.env.KEEL_PROVIDER_ENV_FILE };
  process.env.CODEX_HOME = dir;
  process.env.KEEL_CODEX_BASE_URL = `http://127.0.0.1:${srv.port}`;
  delete process.env.KEEL_PROVIDER_ENV_FILE;
  try {
    const p = new CodexProvider();
    for (const account of ["acct-A", "acct-A", "acct-B"]) {
      signIn(account);
      await p.stream({ model: "gpt-test", system: "be brief", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [], signal: new AbortController().signal, sessionKey: "s1" }, () => {});
    }
    expect(accounts).toEqual(["acct-A", "acct-A", "acct-B"]);
  } finally {
    srv.stop(true);
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
