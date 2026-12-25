import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownEnv } from "../../../test/env.ts";
import { Store } from "../../core/store.ts";
import { personTyped } from "../../safety/imported.ts";
import { accessToken, addAllowedHosts, admit, initAccess } from "../admission.ts";
import { runRoutes } from "./run.ts";

// A prompt of `keel run` is a program's as often as a person's: what the route sends is never marked as the owner's
// typing in the memory transcript, and it carries no origin (whose words the gate counts it stays as it was).
test("a prompt POST /api/run sends is not marked as a person's typing, and carries no origin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-route-"));
  const store = new Store(dir);
  try {
    const s = store.createSession({ workspace: dir, model: "p:m" });
    const sent: any[] = [];
    const engine = { send: (id: string, text: string, o: any) => { sent.push({ id, data: { text, ...o?.meta } }); return {}; } };
    const routes = runRoutes({ store, bus: { emit() {} }, engine, providers: { models: async () => [] }, workspace: dir } as any) as any;
    const r = await routes["/api/run"].POST(new Request("http://keel/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "go on", session_id: s.id }) }));
    expect(r.status).toBe(201);
    expect(sent.map((x) => [x.id, x.data.text, x.data.origin])).toEqual([[s.id, "go on", undefined]]);
    expect(personTyped({ own: false, until: 0 }, { kind: "user", seq: 1, ts: Date.now(), data: sent[0].data })).toBe(false);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a retry that comes while its first request is still at work gets that one's answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-route-"));
  const store = new Store(dir);
  try {
    let listed = Promise.withResolvers<void>();
    const engine = { send: (id: string, text: string) => ({ event: store.append(id, "user", { text }) }) };
    const providers = { models: async () => { await listed.promise; return [{ id: "p:m", provider: "p", model: "m", name: "M", efforts: [] }]; }, resolve: async () => ({}) };
    const routes = runRoutes({ store, bus: { emit() {} }, engine, providers, workspace: dir } as any) as any;
    const run = (b: object): Promise<Response> => routes["/api/run"].POST(new Request("http://keel/api/run", { method: "POST", body: JSON.stringify({ text: "go", model: "p:m", idempotency_key: "k1", ...b }) }));
    const both = [run({}), run({})];
    // Another request under the key is refused at once.
    expect(await run({ text: "other" }).catch((e) => e)).toMatchObject({ status: 409 });
    listed.resolve();
    const [first, retry] = await Promise.all(both.map(async (r) => (await r).json()));
    expect([first.replayed, retry.replayed]).toEqual([false, true]);
    expect({ ...retry, replayed: false }).toEqual(first);
    expect(store.sessions().length).toBe(1);

    // A first request that is refused leaves the key to the one that waited.
    listed = Promise.withResolvers();
    const { resolve } = providers;
    providers.resolve = async () => { providers.resolve = resolve; throw new Error("no such model"); };
    const again = [run({ idempotency_key: "k2" }).catch((e) => e.message), run({ idempotency_key: "k2" }).then((r) => r.status)];
    listed.resolve();
    expect(await Promise.all(again)).toEqual(["no such model", 201]);
    expect(store.sessions().length).toBe(2);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that needs a worktree or another machine works for a caller under a public name, with the token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-route-"));
  const store = new Store(dir);
  initAccess(dir);
  addAllowedHosts(() => ["keel.example.com"]);
  const seen: string[] = [];
  const routes = runRoutes({ store, bus: { emit() {} }, engine: { send: () => ({}) }, providers: { models: async () => [{ id: "p:m", provider: "p", model: "m", name: "M", efforts: [] }], resolve: async () => ({}) }, workspace: dir } as any) as any;
  // The other routes a run calls, behind the same door.
  const srv = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (req, s) => {
      const refused = await admit(req, s);
      if (refused) return refused;
      const path = new URL(req.url).pathname;
      if (path === "/api/run") return routes[path].POST(req, s);
      seen.push(`${req.method} ${path.replace(/[0-9a-f-]{36}/, "ID")}`);
      if (path === "/api/worktrees") return Response.json({ session: store.createSession({ workspace: dir, model: "p:m" }) }, { status: 201 });
      if (path === "/api/fleet/machines") return Response.json({ machines: [{ id: "m1", name: "far" }] });
      return Response.json({ handoff: { state: "done" } });
    },
  });
  // The proxy the environment names gets none of them.
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { seen.push("proxy"); return new Response(null, { status: 502 }); } });
  ownEnv({ HTTP_PROXY: proxy.url.href, http_proxy: proxy.url.href, NO_PROXY: undefined, no_proxy: undefined });
  const run = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${srv.port}/api/run`, { proxy: false, method: "POST", headers: { host: "keel.example.com", ...headers }, body: JSON.stringify({ text: "go", model: "p:m", worktree: "x", peer: "far" }) });
  try {
    expect((await run({})).status).toBe(403);
    expect(seen).toEqual([]);
    const r = await run({ authorization: `Bearer ${accessToken()}` });
    expect([r.status, seen]).toEqual([201, ["POST /api/worktrees", "GET /api/fleet/machines", "POST /api/sessions/ID/handoff", "GET /api/sessions/ID/handoff"]]);
  } finally {
    srv.stop(true);
    proxy.stop(true);
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
