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

const put = (n: number, left = 3600_000) => writeFileSync(file, JSON.stringify({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_at_ms: Date.now() + left, obtained_at_ms: 1, surface: "api" }));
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
