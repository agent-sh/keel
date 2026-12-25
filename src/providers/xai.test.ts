import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XaiProvider } from "./xai.ts";

const real = globalThis.fetch, config = process.env.KEEL_CONFIG_DIR;
let dir = "", file = "";
let revoked: string[] = [];
beforeEach(() => {
  dir = process.env.KEEL_CONFIG_DIR = mkdtempSync(join(tmpdir(), "keel-grok-"));
  file = join(dir, "xai-auth.json");
  revoked = [];
});
afterEach(() => {
  globalThis.fetch = real;
  config === undefined ? delete process.env.KEEL_CONFIG_DIR : (process.env.KEEL_CONFIG_DIR = config);
  rmSync(dir, { recursive: true, force: true });
});

const put = (n: number, left = 3600_000, more = {}) => writeFileSync(file, JSON.stringify({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_at_ms: Date.now() + left, obtained_at_ms: 1, surface: "api", ...more }));
const stored = () => JSON.parse(readFileSync(file, "utf8"));
// xAI, where every request but a revocation is answered when the test says so.
function held() {
  const asked = Promise.withResolvers<void>(), answer = Promise.withResolvers<Response>();
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/oauth2/revoke")) { revoked.push(new URLSearchParams(String(init.body)).get("token")!); return Response.json({}); }
    asked.resolve();
    return answer.promise;
  }) as unknown as typeof fetch;
  return { asked: asked.promise, answer };
}
const renewed = () => Response.json({ access_token: "access-new", refresh_token: "refresh-new", expires_in: 3600 });

test("signing out of the Grok plan while its sign-in is renewed stays signed out", async () => {
  put(1, -1000);
  const p = new XaiProvider(), xai = held();
  const asked = p.list().catch((e) => e);
  await xai.asked;
  expect(await p.signOut()).toBe(true);
  xai.answer.resolve(renewed());
  expect(await asked).toMatchObject({ kind: "auth" });
  expect(existsSync(file)).toBe(false);
  expect(revoked).toEqual(["refresh-1", "refresh-new"]);
});

test("a renewal whose answer is lost after a sign-out does not bring the grant back", async () => {
  put(1, -1000);
  const p = new XaiProvider(), xai = held();
  const asked = p.list().catch((e) => e);
  await xai.asked;
  await p.signOut();
  xai.answer.reject(new Error("the socket closed"));
  expect(await asked).toMatchObject({ kind: "auth" });
  expect(existsSync(file)).toBe(false);
});

test("a listing that ends after a sign-out or a newer sign-in leaves the stored grant as it is", async () => {
  const answers = [() => Response.json({ data: [{ id: "a-model" }] }), () => Response.json({ error: "no" }, { status: 403 })];
  for (const answer of answers) for (const newer of [false, true]) {
    put(1);
    const p = new XaiProvider(), xai = held();
    const asked = p.list().catch(() => {});
    await xai.asked;
    await p.signOut();
    if (newer) put(2);
    xai.answer.resolve(answer());
    await asked;
    if (newer) expect(stored()).toMatchObject({ access_token: "access-2", refresh_token: "refresh-2", surface: "api" });
    else expect(existsSync(file)).toBe(false);
  }
});

test("a renewal and a listing with no sign-out between them are stored", async () => {
  put(1, -1000);
  const p = new XaiProvider(), xai = held();
  const g = (p as any).fresh();
  xai.answer.resolve(renewed());
  expect((await g).access_token).toBe("access-new");
  held().answer.resolve(Response.json({ data: [{ id: "a-model" }] }));
  await p.list();
  expect(stored()).toMatchObject({ access_token: "access-new", refresh_token: "refresh-new", surface_confirmed: true });
  expect(revoked).toEqual([]);
});

test("a request the API refuses after another one renewed the sign-in moves to the proxy with the renewed tokens", async () => {
  for (const [signedIn, confirmed, moves] of [[7, undefined, true], [7, true, false], [8, undefined, false]] as const) {
    put(1, 3600_000, { signed_in_at_ms: 7 });
    const p = new XaiProvider(), xai = held();
    const asked = p.list().catch((e) => e);
    await xai.asked;
    // (Another sign-in's grant is not the one that was refused, and one the API has answered since stays there.)
    put(2, 3600_000, { signed_in_at_ms: signedIn, surface_confirmed: confirmed });
    const sent: string[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push(`${new URL(url).host} ${new Headers(init.headers).get("authorization")}`);
      return Response.json({ data: [{ id: "a-model" }] });
    }) as unknown as typeof fetch;
    xai.answer.resolve(Response.json({ error: "no" }, { status: 403 }));
    const got = await asked;
    if (moves) expect(got.map((m: any) => m.model)).toEqual(["a-model"]);
    else expect(got.status).toBe(403);
    expect(sent).toEqual(moves ? ["cli-chat-proxy.grok.com Bearer access-2"] : []);
    expect(stored()).toMatchObject({ access_token: "access-2", refresh_token: "refresh-2", surface: moves ? "cli_proxy" : "api" });
  }
});

test("a renewal keeps the sign-in it renews", async () => {
  put(1, -1000, { signed_in_at_ms: 7 });
  held().answer.resolve(renewed());
  await (new XaiProvider() as any).fresh();
  expect(stored()).toMatchObject({ access_token: "access-new", signed_in_at_ms: 7 });
});

test("a request that waits for a renewal that fails for now is not sent after a sign-out", async () => {
  put(1, 60_000);
  const p = new XaiProvider(), xai = held();
  const g = (p as any).fresh().catch((e: unknown) => e);
  await xai.asked;
  await p.signOut();
  xai.answer.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
  expect(await g).toMatchObject({ kind: "server", status: 503 });
  expect(existsSync(file)).toBe(false);
});
