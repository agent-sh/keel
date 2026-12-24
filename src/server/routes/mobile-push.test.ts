// A push about something that waits on the owner reaches the phone while it waits: a plan and a secret as a
// question does. The push service is a stand-in on this machine.
import { afterAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../../test/env.ts";
import { Bus } from "../../core/bus.ts";
import { Store } from "../../core/store.ts";
import { allHooks } from "../../engine/hooks.ts";
import * as activity from "../../automation/activity.ts";
import * as alerts from "../../automation/alerts.ts";
import { setDeps } from "../../automation/core.ts";
import * as snooze from "../../automation/snooze.ts";
import { MobileStore } from "../../integrations/mobile/store.ts";
import { vault } from "../../safety/secrets.ts";
import { toolsFor } from "../../tools/registry.ts";
import { mobileRoutes } from "./mobile.ts";
import { waitPlan } from "./plan.ts";
import { secretRoutes } from "./secrets.ts";

const root = tempTree("keel-mobile-push-");
const pushed: Record<string, string>[] = [];
let down = false; // the push service refuses every message
const fcm = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: async (req) => {
    if (new URL(req.url).pathname === "/token") return Response.json({ access_token: "t", expires_in: 3600 });
    if (down) return Response.json({}, { status: 500 });
    pushed.push(((await req.json()) as any).message.data);
    return Response.json({});
  },
});
const base = `http://127.0.0.1:${fcm.port}`;
ownEnv({ KEEL_CONFIG_DIR: join(root, "config"), KEEL_FCM_URL: base });
mkdirSync(join(root, "config"), { recursive: true });
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
writeFileSync(join(root, "config", "fcm-service-account.json"), JSON.stringify({ project_id: "p", client_email: "mobile-push@test", private_key: privateKey, token_uri: `${base}/token` }));

const hooksBefore = new Set(allHooks());
const store = new Store(join(root, "state"));
const bus = new Bus();
const failed: unknown[] = [];
const errors = { capture: (_s: string, e: unknown) => void failed.push(e), unwritten: () => [], list: () => [] };
const deps = { store, bus, errors, engine: { runningIds: () => [], isRunning: () => false } } as any;
setDeps(deps);
alerts.migrate(); activity.migrate(); snooze.migrate();
secretRoutes(deps);
mobileRoutes(deps);
const phone = new MobileStore(store);
const { device_id } = phone.claimPairCode(phone.createPairCode(600), "phone", "pub", "apub", false)!;
phone.setPushToken(device_id, "device-token");
afterAll(() => {
  for (const h of [...allHooks()]) if (!hooksBefore.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
  vault.ledger = null;
  vault.parentOf = () => null;
  fcm.stop(true);
});

// The push of an alert as the away reminder sends it (no wait of its own; the budget settles for two seconds).
const remind = async (data: object, session: string) => {
  pushed.length = 0;
  const a = alerts.raise("question", session, "Waits", "for the owner", { ...data, open_session: session })!;
  await alerts.channelOf("push")!.deliver(alerts.get(a.id)!, { reminder: true });
  return pushed.filter((p) => p.ek === "question");
};

test("a plan and a secret that wait are pushed, and neither is once it was answered", async () => {
  const s = store.createSession({ workspace: root, model: "m", title: "task" }).id;
  const plan = new AbortController(), secret = new AbortController();
  const planned = waitPlan({ id: "p1", session_id: s, plan: "Do it.", created: Date.now() }, plan.signal);
  expect(await remind({ plan_id: "p1" }, s)).toMatchObject([{ aid: `plan-${s}.p1`, hold: "plan" }]);
  plan.abort();
  await planned;
  expect(await remind({ plan_id: "p1" }, s)).toEqual([]);

  const ask = toolsFor("claude").find((t) => t.name === "request_secret")!;
  const asked = ask.run({ name: "DEPLOY_KEY" }, { sessionId: s, callId: "k1", signal: secret.signal } as any);
  expect(await remind({ secret_id: "k1" }, s)).toHaveLength(1);
  secret.abort();
  await asked;
  expect(await remind({ secret_id: "k1" }, s)).toEqual([]);
  expect(failed).toEqual([]);
}, 30_000);

test("a push no phone took is a failed delivery, said once, and is sent again when asked", async () => {
  const s = store.createSession({ workspace: root, model: "m", title: "task" }).id;
  const a = alerts.raise("failed", s, "Stopped", "the turn failed", {})!;
  const state = async (want: string) => {
    for (const until = Date.now() + 10_000; alerts.get(a.id)!.delivery?.push?.state !== want && Date.now() < until;) await Bun.sleep(20);
    return alerts.get(a.id)!.delivery?.push;
  };
  failed.length = 0;
  down = true;
  alerts.deliverTo(a, ["push"], { reminder: true });
  expect(await state("failed")).toMatchObject({ state: "failed", error: expect.stringContaining("answered 500") });
  expect(failed).toHaveLength(1);
  down = false;
  alerts.retry(a.id);
  expect(await state("sent")).toEqual({ state: "sent" });
}, 30_000);
