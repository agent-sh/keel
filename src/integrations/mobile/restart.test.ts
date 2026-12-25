// A push held for the hour's budget when the daemon stopped: the next daemon over the same store sends it.
import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ownEnv, tempTree } from "../../../test/env.ts";
import * as alerts from "../../automation/alerts.ts";
import { setDeps } from "../../automation/core.ts";
import * as snooze from "../../automation/snooze.ts";
import { Bus } from "../../core/bus.ts";
import { Store } from "../../core/store.ts";
import { mobileRoutes } from "../../server/routes/mobile.ts";
import * as push from "./push.ts";
import { MobileStore } from "./store.ts";

const dir = tempTree("keel-push-restart-");
const got: any[] = [];
const fcm = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  if (new URL(req.url).pathname === "/token") return Response.json({ access_token: "t", expires_in: 3600 });
  got.push((await req.json() as any).message.data);
  return Response.json({ name: "m" });
} });
afterAll(() => void fcm.stop(true));
ownEnv({ KEEL_CONFIG_DIR: `${dir}/config`, KEEL_FCM_URL: `http://127.0.0.1:${fcm.port}` });

test("an alert held for the push budget is sent by the daemon that starts next, and one already sent, read or old is not", async () => {
  mkdirSync(dirname(push.accountPath()), { recursive: true });
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(push.accountPath(), JSON.stringify({ project_id: "p", client_email: "k@p", private_key: key, token_uri: `http://127.0.0.1:${fcm.port}/token` }));
  const store = new Store(`${dir}/state`);
  store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT");
  const errors: unknown[] = [];
  const bus = new Bus();
  const deps = { store, bus, errors: { capture: (_s: string, e: unknown) => void errors.push(e), list: () => [], unwritten: () => [] }, engine: { runningIds: () => [] } } as any;
  setDeps(deps);
  alerts.migrate();
  snooze.migrate();
  const mobile = new MobileStore(store);
  const paired = mobile.claimPairCode(mobile.createPairCode(600), "Phone", "pub", "apub", false)!;
  mobile.setPushToken(paired.device_id, "token-1");
  alerts.saveSettings({ routes: Object.fromEntries(alerts.KINDS.map((k) => [k, ["push"]])) as any });
  // The daemon that stops: its push channel holds what it is given.
  alerts.registerChannel({ id: "push", label: "held", available: () => true, deliver: (a) => (a.title === "sent" ? undefined : new Promise(() => {})) });
  const raise = (title: string) => alerts.raise("failed", store.createSession({ title, model: "m", workspace: dir }).id, title, "It failed.")!;
  const held = raise("held"), read = raise("read"), old = raise("old"), sent = raise("sent");
  await Bun.sleep(20);
  alerts.markRead({ ids: [read.id], seen: alerts.currentRev() });
  store.db.query("UPDATE alerts SET ts = ? WHERE id = ?").run(Date.now() - 2 * 3600_000, old.id);
  const state = (id: string) => alerts.get(id)!.delivery!.push!.state;
  expect([held, read, old, sent].map((a) => state(a.id))).toEqual(["pending", "pending", "pending", "sent"]);

  mobileRoutes(deps);
  for (let i = 0; i < 100 && state(held.id) === "pending"; i++) await Bun.sleep(100);
  expect(state(held.id)).toBe("sent");
  expect(got.filter((d) => d.t !== "live").map((d) => d.title)).toEqual(["held"]);
  expect(errors).toEqual([]);
}, 20_000);
