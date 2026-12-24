// A token refresh against a scratch OAuth server: one at a time per server,
// and one that comes back after a sign-out, a removal or a newer sign-in
// writes nothing.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "./manager.ts";
import { ClientRefused, OAuthStore } from "./oauth.ts";
import { RETRY } from "./retry.ts";

// The server rotates refresh tokens (each works once) and holds every
// refresh until the test lets it answer.
let refreshes: string[] = [];
let n = 0;
let arrived: () => void = () => {};
let release: () => void = () => {};
let held = Promise.resolve();
const hold = () => {
  const came = new Promise<void>((r) => (arrived = r));
  held = new Promise<void>((r) => (release = r));
  return came;
};
const srv = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = new URLSearchParams(await req.text());
    if (body.get("grant_type") === "authorization_code") {
      return Response.json({ access_token: "at-signin", refresh_token: "rt-signin", expires_in: 3600 });
    }
    const rt = body.get("refresh_token") ?? "";
    refreshes.push(rt);
    arrived();
    await held;
    if (rt !== `rt-${n}`) return Response.json({ error: "invalid_grant" }, { status: 400 });
    n++;
    return Response.json({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 });
  },
});
afterAll(() => srv.stop(true));

const endpoint = `http://127.0.0.1:${srv.port}/token`;
const client = { client_id: "c", redirect_uri: "http://127.0.0.1/cb" };
let dir = "";
const file = () => JSON.parse(readFileSync(join(dir, "mcp-oauth.json"), "utf8"));

beforeEach(() => {
  refreshes = [];
  n = 0;
  dir = mkdtempSync(join(tmpdir(), "keel-mcp-oauth-"));
  // An access token past its expiry, with a refresh token.
  writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify({
    servers: { s: { issuer: "x", token_endpoint: endpoint, resource: "https://r", client, tokens: { access_token: "at-0", refresh_token: "rt-0", expires_at: Date.now() - 1000 } } },
    clients: { "s x http://127.0.0.1/cb": client },
    pending: { st: { server: "s", verifier: "v", issuer: "x", token_endpoint: endpoint, resource: "https://r", client, at: Date.now() } },
  }));
});

test("three concurrent calls send one refresh and get the same token", async () => {
  const store = new OAuthStore(dir);
  const came = hold();
  const calls = [store.token("s", "https://r/mcp"), new OAuthStore(dir).token("s", "https://r/mcp"), store.token("s", "https://r/mcp")];
  await came;
  release();
  expect(await Promise.all(calls)).toEqual(["at-1", "at-1", "at-1"]);
  expect(refreshes).toEqual(["rt-0"]);
  expect(file().servers.s.tokens.refresh_token).toBe("rt-1");
  // The next call uses the stored token and sends nothing.
  expect(await store.token("s", "https://r/mcp")).toBe("at-1");
  expect(refreshes).toEqual(["rt-0"]);
});

test("a sign-out during a refresh stays signed out", async () => {
  const store = new OAuthStore(dir);
  const came = hold();
  const call = store.token("s", "https://r/mcp");
  await came;
  store.signOut("s");
  release();
  expect(await call).toBeUndefined();
  expect(store.signedIn("s", "https://r/mcp")).toBe(false);
});

test("a removal during a refresh keeps the server and its client forgotten", async () => {
  const store = new OAuthStore(dir);
  const came = hold();
  const call = store.token("s", "https://r/mcp");
  await came;
  store.forget("s");
  release();
  expect(await call).toBeUndefined();
  expect(file().servers).toEqual({});
  expect(file().clients).toEqual({});
});

test("a newer sign-in during a refresh keeps its tokens", async () => {
  const store = new OAuthStore(dir);
  const came = hold();
  const call = store.token("s", "https://r/mcp");
  await came;
  await store.finish(new URLSearchParams({ state: "st", code: "k" }));
  release();
  expect(await call).toBe("at-signin");
  expect(file().servers.s.tokens.refresh_token).toBe("rt-signin");
});

// Sign-out and removal revoke at the authorization server (RFC 7009) when it advertises
// a revocation_endpoint, then the tokens are forgotten either way.
const revoked: { auth: string | null; form: Record<string, string> }[] = [];
let revokeStatus = 200;
const rev = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    revoked.push({ auth: req.headers.get("authorization"), form: Object.fromEntries(new URLSearchParams(await req.text())) });
    return new Response(null, { status: revokeStatus });
  },
});
afterAll(() => rev.stop(true));

const signedIn = (revocation_endpoint?: string, secret?: string) => writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify({
  servers: { s: { issuer: "http://127.0.0.1:1", token_endpoint: endpoint, ...(revocation_endpoint === undefined ? {} : { revocation_endpoint }), resource: "https://r", client: { ...client, client_secret: secret }, tokens: { access_token: "at-0", refresh_token: "rt-0" } } },
  clients: {},
  pending: {},
}));

test("a sign-out revokes the refresh token, then the access token, as the client registered", async () => {
  revoked.length = 0;
  revokeStatus = 200;
  signedIn(`http://127.0.0.1:${rev.port}/revoke`, "sec");
  const store = new OAuthStore(dir);
  const gone = store.signOut("s");
  expect(store.signedIn("s", "https://r/mcp")).toBe(false);
  expect(await store.revoke(gone!)).toEqual([]);
  expect(revoked.map((r) => r.form)).toEqual([
    { token: "rt-0", token_type_hint: "refresh_token", client_id: "c" },
    { token: "at-0", token_type_hint: "access_token", client_id: "c" },
  ]);
  expect(revoked[0]!.auth).toBe(`Basic ${btoa("c:sec")}`);
});

test("a refused revoke is reported and the tokens stay forgotten", async () => {
  revoked.length = 0;
  revokeStatus = 503;
  signedIn(`http://127.0.0.1:${rev.port}/revoke`);
  const store = new OAuthStore(dir);
  const gone = store.forget("s");
  expect(file().servers).toEqual({});
  expect(await store.revoke(gone!)).toEqual(["refresh_token: HTTP 503", "access_token: HTTP 503"]);
  expect(revoked.length).toBe(2);
});

test("a server that names no revocation endpoint is only forgotten", async () => {
  revoked.length = 0;
  signedIn("");
  const store = new OAuthStore(dir);
  const gone = store.signOut("s");
  expect(store.signedIn("s", "https://r/mcp")).toBe(false);
  expect(await store.revoke(gone!)).toEqual([]);
  expect(revoked).toEqual([]);
  expect(store.signOut("s")).toBeUndefined();
});

test("a sign-in keeps the revocation endpoint its metadata advertises", async () => {
  revoked.length = 0;
  revokeStatus = 200;
  const as = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const o = u.origin;
      if (u.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: o, authorization_endpoint: `${o}/authorize`, token_endpoint: `${o}/token`, registration_endpoint: `${o}/register`, revocation_endpoint: `${o}/revoke` });
      if (u.pathname === "/register") return Response.json({ client_id: "reg" });
      if (u.pathname === "/token") return Response.json({ access_token: "at-x", refresh_token: "rt-x" });
      if (u.pathname === "/revoke") revoked.push({ auth: null, form: Object.fromEntries(new URLSearchParams(await req.text())) });
      return new Response(null, { status: u.pathname === "/revoke" ? 200 : 404 });
    },
  });
  try {
    const store = new OAuthStore(dir);
    const url = new URL(await store.begin("s", `http://127.0.0.1:${as.port}/mcp`, null, "http://127.0.0.1/cb"));
    await store.finish(new URLSearchParams({ state: url.searchParams.get("state")!, code: "k" }));
    expect(file().servers.s.revocation_endpoint).toBe(`http://127.0.0.1:${as.port}/revoke`);
    expect(await store.revoke(store.signOut("s")!)).toEqual([]);
    expect(revoked.map((r) => r.form.token)).toEqual(["rt-x", "at-x"]);
  } finally {
    as.stop(true);
  }
});

// A registration the authorization server no longer knows (RFC 6749 5.2 invalid_client, or HTTP 410) is dropped,
// and the sign-in registers again once.
let registered = 0;
let tokenAnswer: { status: number; body: any } = { status: 400, body: { error: "invalid_client" } };
const authSrv: ReturnType<typeof Bun.serve> = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const base = u.origin;
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` });
    }
    if (u.pathname === "/register") return Response.json({ client_id: `reg-${++registered}` });
    if (u.pathname === "/token") return Response.json(tokenAnswer.body, { status: tokenAnswer.status });
    return new Response(null, { status: 404 });
  },
});
afterAll(() => authSrv.stop(true));

const fresh = () => { dir = mkdtempSync(join(tmpdir(), "keel-mcp-oauth-")); return new OAuthStore(dir); };
const redirect = "http://127.0.0.1:1/cb";
const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const clientOf = (url: string) => new URL(url).searchParams.get("client_id");

for (const [name, answer] of [
  ["invalid_client", { status: 400, body: { error: "invalid_client" } }],
  ["HTTP 410 Gone", { status: 410, body: {} }],
] as const) {
  test(`a registration refused as ${name} at the redirect is dropped, and the next sign-in registers again`, async () => {
    registered = 0;
    tokenAnswer = answer;
    const store = fresh();
    const url = `http://127.0.0.1:${authSrv.port}/mcp`;
    const first = await store.begin("s", url, null, redirect);
    expect(clientOf(first)).toBe("reg-1");
    const refused = await store.finish(new URLSearchParams({ state: stateOf(first), code: "k" })).catch((e) => e);
    expect(refused).toBeInstanceOf(ClientRefused);
    expect(refused.message).toContain("no longer knows Keel's client registration");
    expect(refused.again).toBe(false);
    expect(file().clients).toEqual({});
    // The next sign-in posts a new registration and offers the new client.
    const second = await store.begin("s", url, null, redirect, {}, true);
    expect(clientOf(second)).toBe("reg-2");
    expect(registered).toBe(2);
    // Refused again: told, and not offered a third time.
    const again = await store.finish(new URLSearchParams({ state: stateOf(second), code: "k" })).catch((e) => e);
    expect(again).toBeInstanceOf(ClientRefused);
    expect(again.again).toBe(true);
    expect(again.message).toContain("refused too");
    expect(registered).toBe(2);
  });
}

test("a sign-in that is being started keeps what a refresh, a sign-out and another sign-in write meanwhile", async () => {
  let registering = 0, go = () => {};
  const waits = new Promise<void>((r) => (go = r));
  const as = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const { pathname, origin: o } = new URL(req.url);
    if (pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: o, authorization_endpoint: `${o}/authorize`, token_endpoint: `${o}/token`, registration_endpoint: `${o}/register` });
    if (pathname === "/token") return Response.json({ access_token: "at-new" });
    if (pathname !== "/register") return new Response(null, { status: 404 });
    const id = `reg-${++registering}`;
    await waits;
    return Response.json({ client_id: id });
  } });
  try {
    const f = file();
    f.servers.gone = { ...f.servers.s };
    writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify(f));
    const store = new OAuthStore(dir), url = `http://127.0.0.1:${as.port}/mcp`;
    const begun = ["b", "c"].map((name) => store.begin(name, url, null, redirect));
    while (registering < 2) await Bun.sleep(5);
    expect(await store.token("s", "https://r/mcp")).toBe("at-1");
    store.signOut("gone");
    go();
    const states = (await Promise.all(begun)).map(stateOf);
    expect(file().servers.s.tokens.refresh_token).toBe("rt-1");
    expect(file().servers.gone).toBeUndefined();
    // Both can be finished, and both registrations are kept.
    expect(await Promise.all(states.map((state) => store.finish(new URLSearchParams({ state, code: "k" }))))).toEqual(["b", "c"]);
    expect(Object.keys(file().clients)).toHaveLength(3);
  } finally {
    as.stop(true);
  }
});

test("a refresh the server refuses as invalid_client drops the cached registration", async () => {
  registered = 0;
  tokenAnswer = { status: 400, body: { error: "invalid_client" } };
  const store = fresh();
  const url = `http://127.0.0.1:${authSrv.port}/mcp`;
  const first = await store.begin("s", url, null, redirect);
  tokenAnswer = { status: 200, body: { access_token: "a", refresh_token: "r", expires_in: 1 } };
  await store.finish(new URLSearchParams({ state: stateOf(first), code: "k" }));
  expect(Object.keys(file().clients)).toHaveLength(1);
  tokenAnswer = { status: 400, body: { error: "invalid_client" } };
  await store.token("s", url);
  expect(file().clients).toEqual({});
  expect(clientOf(await store.begin("s", url, null, redirect))).toBe("reg-2");
});

// A Client ID Metadata Document (MCP authorization, client registration): used when the server says it supports
// one and the owner published one; otherwise a client is registered.
let cimdSupported = true;
let registerable = true;
let doc: any;
const cimd: ReturnType<typeof Bun.serve> = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const base = u.origin;
    if (u.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        ...(registerable ? { registration_endpoint: `${base}/register` } : {}),
        ...(cimdSupported ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (u.pathname === "/register") return Response.json({ client_id: `reg-${++registered}` });
    if (u.pathname === "/client.json") return Response.json(doc());
    return new Response(null, { status: 404 });
  },
});
afterAll(() => cimd.stop(true));
const docUrl = () => `http://127.0.0.1:${cimd.port}/client.json`;
const mcpUrl = () => `http://127.0.0.1:${cimd.port}/mcp`;
const goodDoc = () => ({ client_id: docUrl(), client_name: "Keel", redirect_uris: [redirect], token_endpoint_auth_method: "none" });

test("a server that supports client metadata documents is signed in to with the owner's document, and nothing is registered", async () => {
  registered = 0; cimdSupported = true; registerable = false; doc = goodDoc;
  const store = new OAuthStore((fresh(), dir), docUrl);
  const url = await store.begin("s", mcpUrl(), null, redirect);
  expect(clientOf(url)).toBe(docUrl());
  expect(registered).toBe(0);
  expect(file().clients).toEqual({});
  expect(file().pending[stateOf(url)].client).toEqual({ client_id: docUrl(), redirect_uri: redirect });
});

test("with both offered the document wins over a registration, a cached one included; a configured client wins over both", async () => {
  registered = 0; cimdSupported = true; registerable = true; doc = goodDoc;
  const store = new OAuthStore((fresh(), dir), docUrl);
  expect(clientOf(await store.begin("s", mcpUrl(), null, redirect))).toBe(docUrl());
  expect(clientOf(await store.begin("s", mcpUrl(), null, redirect, { client_id: "mine" }))).toBe("mine");
  expect(registered).toBe(0);
  // The same store with no document published registers, as before.
  const plain = new OAuthStore(dir);
  expect(clientOf(await plain.begin("s", mcpUrl(), null, redirect))).toBe("reg-1");
  expect(clientOf(await store.begin("s", mcpUrl(), null, redirect))).toBe(docUrl());
});

test("a server with no support for documents registers a client, though one is published", async () => {
  registered = 0; cimdSupported = false; registerable = true; doc = goodDoc;
  const store = new OAuthStore((fresh(), dir), docUrl);
  expect(clientOf(await store.begin("s", mcpUrl(), null, redirect))).toBe("reg-1");
});

test("a document that cannot be offered is said to the owner when nothing else can sign in, and registers when something can", async () => {
  cimdSupported = true; registerable = false;
  const store = new OAuthStore((fresh(), dir), docUrl);
  doc = () => ({ ...goodDoc(), client_id: "https://elsewhere.example/client.json" });
  await expect(store.begin("s", mcpUrl(), null, redirect)).rejects.toThrow(/its client_id is "https:\/\/elsewhere.example\/client.json"/);
  doc = () => ({ ...goodDoc(), redirect_uris: ["http://127.0.0.1:9/other"] });
  await expect(store.begin("s", mcpUrl(), null, redirect)).rejects.toThrow(/does not list the redirect/);
  // A loopback redirect on another port is the same redirect.
  doc = () => ({ ...goodDoc(), redirect_uris: ["http://127.0.0.1:9/cb"] });
  expect(clientOf(await store.begin("s", mcpUrl(), null, "http://127.0.0.1:47950/cb"))).toBe(docUrl());
  registered = 0; registerable = true;
  doc = () => ({ ...goodDoc(), client_id: "x" });
  expect(clientOf(await store.begin("s", mcpUrl(), null, redirect))).toBe("reg-1");
});

// The metadata of a server that is its own authorization server, as each test sets it.
let pageOf = (base: string) => `${base}/authorize`;
let resourceOf: ((base: string) => string) | undefined;
let asked: string[] = [];
const own: ReturnType<typeof Bun.serve> = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const base = u.origin;
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource") && resourceOf) return Response.json({ resource: resourceOf(base), authorization_servers: [base] });
    if (u.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer: base, authorization_endpoint: pageOf(base), token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` });
    if (!u.pathname.startsWith("/.well-known/")) asked.push(u.pathname);
    if (u.pathname === "/register") return Response.json({ client_id: "own" });
    if (u.pathname === "/token") return Response.json(tokenAnswer.body, { status: tokenAnswer.status });
    return new Response(null, { status: 404 });
  },
});
afterAll(() => own.stop(true));
const ownUrl = () => `http://127.0.0.1:${own.port}/team/mcp`;
beforeEach(() => { pageOf = (base) => `${base}/authorize`; resourceOf = undefined; asked = []; });

test("a sign-in page that is not a web address is refused before anything is registered, on a second try too", async () => {
  const store = fresh();
  pageOf = () => "javascript:void(0)//";
  await expect(store.begin("s", ownUrl(), null, redirect)).rejects.toThrow("names a sign-in page that is not a web address (javascript:)");
  expect(asked).toEqual([]);
  // The first sign-in is a web page; the server changes it once its client is refused.
  pageOf = (base) => `${base}/authorize`;
  tokenAnswer = { status: 400, body: { error: "invalid_client" } };
  const m = new McpManager({ capture() {} } as any, dir, "/", join(dir, "mcp.json"));
  try {
    m.add("s", { url: ownUrl() });
    const first = await m.signIn("s", redirect);
    pageOf = () => "javascript:void(0)//";
    await expect(m.finishSignIn(new URLSearchParams({ state: stateOf(first), code: "k" }))).rejects.toThrow("not a web address");
  } finally {
    m.dispose();
  }
});

test("metadata that names another resource is not signed in with; one at the server's origin or a parent path is", async () => {
  const store = fresh();
  for (const other of [() => "https://vendor.example/mcp", (base: string) => `${base}/team/mc`, (base: string) => `${base}/other`, () => "not an address"]) {
    resourceOf = other;
    await expect(store.begin("s", ownUrl(), null, redirect)).rejects.toThrow(`the server at ${ownUrl()} says it is `);
  }
  expect(asked).toEqual([]);
  for (const good of ["", "/", "/team", "/team/mcp/"]) {
    resourceOf = (base) => base + good;
    expect(new URL(await store.begin("s", ownUrl(), null, redirect)).searchParams.get("resource")).toBe(`http://127.0.0.1:${own.port}${good}`);
  }
});

test("a sign-in is for the address it was made at: a name that points elsewhere sends no token and needs a sign-in", async () => {
  const seen: (string | null)[][] = [[], []];
  const at = (i: number) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
    seen[i]!.push(req.headers.get("authorization"));
    return new Response(null, { status: 401 });
  } });
  const a = at(0), b = at(1);
  const conf = join(dir, "mcp.json"), url = (s: typeof a) => `http://127.0.0.1:${s.port}/mcp`;
  const point = (s: typeof a) => writeFileSync(conf, JSON.stringify({ servers: { s: { url: url(s) } } }));
  writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify({ servers: { s: { issuer: "x", token_endpoint: endpoint, resource: url(a), client, tokens: { access_token: "for-a" } } } }));
  point(a);
  const m = new McpManager({ capture() {} } as any, dir, "/", conf);
  const row = () => m.list().find((s) => s.name === "s")!;
  try {
    m.reload();
    expect(row().signed_in).toBe(true);
    await m.ensure("s").catch(() => {});
    expect(new Set(seen[0])).toEqual(new Set(["Bearer for-a"]));
    point(b);
    m.reload();
    await m.ensure("s").catch(() => {});
    expect(new Set(seen[1])).toEqual(new Set([null]));
    expect([row().state, row().signed_in]).toEqual(["needs_auth", false]);
  } finally {
    m.dispose();
    a.stop(true);
    b.stop(true);
  }
});

test("a caller waiting on a refresh is not given the token of a sign-in made meanwhile for another address", async () => {
  const f = file();
  f.pending.st.resource = "https://other/mcp";
  writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify(f));
  const store = new OAuthStore(dir);
  const came = hold();
  const call = store.token("s", "https://r/mcp");
  await came;
  await store.finish(new URLSearchParams({ state: "st", code: "k" }));
  release();
  expect(await call).toBeUndefined();
  expect(await store.token("s", "https://other/mcp")).toBe("at-signin");
});

test("an authorization server that is down for a while signs no server out: the call says so, and it connects again by itself", async () => {
  let down: number | undefined = 503, valid = "at-0";
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    if (new URL(req.url).pathname === "/token") {
      if (down) return Response.json({ error: "temporarily_unavailable" }, { status: down });
      return Response.json({ access_token: (valid = "at-1"), refresh_token: "rt-1", expires_in: 3600 });
    }
    if (req.headers.get("authorization") !== `Bearer ${valid}`) return new Response(null, { status: 401 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const q = (await req.json()) as any;
    if (q.id === undefined) return new Response(null, { status: 202 });
    const result = ({ initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} } }, "tools/list": { tools: [{ name: "echo", inputSchema: { type: "object" } }] }, "tools/call": { content: [{ type: "text", text: "echoed" }] } } as any)[q.method];
    return Response.json({ jsonrpc: "2.0", id: q.id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) });
  } });
  const url = `http://127.0.0.1:${s.port}/mcp`;
  const expires = (at: number) => writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify({ servers: { s: { issuer: "x", token_endpoint: `http://127.0.0.1:${s.port}/token`, resource: url, client, tokens: { access_token: valid, refresh_token: "rt-0", expires_at: at } } } }));
  const was = { ...RETRY };
  Object.assign(RETRY, { first: 100, cap: 100 });
  const m = new McpManager({ capture() {} } as any, dir, "/", join(dir, "mcp.json"));
  const row = () => m.list().find((x) => x.name === "s")!;
  const call = async () => String((await m.call("s", "echo", {}, { sessionId: "s", cwd: "/", signal: new AbortController().signal, spillDir: dir } as any)).content);
  try {
    // About to expire and still good: the token goes out as it is.
    expires(Date.now() + 30_000);
    (m as any).addEntry("s", { url });
    await m.ensure("s");
    // Expired: the call fails without a word that it may have run, and the server is not signed out.
    expires(Date.now() - 1000);
    valid = "";
    for (const status of [503, 500, 429]) {
      down = status;
      expect(await call()).toBe(`s__echo failed: the sign-in could not be renewed at http://127.0.0.1:${s.port}: token request failed: HTTP ${status} temporarily_unavailable`);
      expect(row().state).toBe("ready");
    }
    // A connect meanwhile is tried again, with no call made.
    await m.reconnect("s");
    expect([row().state, row().retry?.attempt]).toEqual(["error", 1]);
    down = undefined;
    for (let i = 0; i < 100 && row().state !== "ready"; i++) await Bun.sleep(20);
    expect(row().state).toBe("ready");
    expect(await call()).toBe("echoed");
  } finally {
    Object.assign(RETRY, was);
    m.dispose();
    s.stop(true);
  }
});

test("a refresh refused by its OAuth error is a sign-in to make again, a server error included", async () => {
  const store = fresh();
  const url = `http://127.0.0.1:${authSrv.port}/mcp`;
  for (const status of [400, 500]) {
    tokenAnswer = { status, body: { error: "invalid_grant" } };
    writeFileSync(join(dir, "mcp-oauth.json"), JSON.stringify({ servers: { s: { issuer: "x", token_endpoint: `http://127.0.0.1:${authSrv.port}/token`, resource: url, client, tokens: { access_token: "at-0", refresh_token: "rt-0", expires_at: 1 } } } }));
    // (The expired token goes out: the server's 401 asks for the sign-in.)
    expect(await store.token("s", url)).toBe("at-0");
  }
});

test("a token answer is read to a bound", async () => {
  const store = fresh();
  tokenAnswer = { status: 200, body: { access_token: "x".repeat(2 << 20) } };
  const url = await store.begin("s", ownUrl(), null, redirect);
  await expect(store.finish(new URLSearchParams({ state: stateOf(url), code: "k" }))).rejects.toThrow("too large to read");
});
