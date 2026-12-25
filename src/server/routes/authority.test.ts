// What a remote device may change without the owner's passkey: with one enrolled, a setting that names a program
// Keel runs or widens what passes without asking is not among it. The desk needs none.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../../test/env.ts";
import { Bus } from "../../core/bus.ts";
import { ErrorTracker } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import { allHooks } from "../../engine/hooks.ts";
import { unregisterCatalog } from "../../tools/catalog.ts";
import { Presence } from "../../safety/presence.ts";
import { loadSettings, settings } from "../../admin/settings.ts";
import { accountRoutes } from "./accounts.ts";
import { changeSettings } from "./admin.ts";
import { driveRoutes } from "./drive.ts";
import { usePresence } from "./permissions.ts";
import { trustRoutes } from "./trust.ts";
import "../../integrations/terminal-open.ts";
import "./lsp.ts";

const root = tempTree("keel-authority-");
loadSettings(root, (e) => { throw e; });
const store = new Store(join(root, "state"));
usePresence(new Presence(store));
store.db.query("INSERT INTO passkeys (id, rp_id, origin, public_key, counter, created) VALUES ('k', 'keel.example.com', 'https://keel.example.com', '', 0, 1)").run();
afterAll(() => {
  usePresence(undefined);
  loadSettings(process.env.KEEL_STATE_DIR!, () => {});
  store.db.close();
});

const ask = (method: string, host: string, body: unknown) =>
  new Request(`http://${host}/x`, { method, headers: { host, "content-type": "application/json" }, body: JSON.stringify(body) });
const AWAY = "keel.example.com", DESK = "localhost:47960";

test("a setting of the owner's authority needs the passkey from a remote device", async () => {
  const before = settings();
  for (const patch of [{ terminal: { command: "/bin/true" } }, { terminal: null }, { accounts: { namespaces: ["someone"] } }, { worktree_setup: { env: ["*"] } }, { diagnostics: { servers: { gopls: { command: ["/bin/true"] } } } }]) {
    const r = await changeSettings(ask("PATCH", AWAY, patch));
    expect([patch, r.status]).toEqual([patch, 428]);
    expect((await r.json()).presence).toEqual({ action: "settings" });
  }
  expect(settings()).toEqual(before);
  // A setting that is none of it is saved from there, and the desk saves any.
  expect((await changeSettings(ask("PATCH", AWAY, { diagnostics: { mode: "errors" } }))).status).toBe(200);
  expect((await changeSettings(ask("PATCH", DESK, { terminal: { command: "/bin/true" } }))).status).toBe(200);
  expect(settings().terminal.command).toBe("/bin/true");
});

test("adding a namespace of the owner's needs the passkey from a remote device", async () => {
  const add = (accountRoutes({ store } as any) as any)["/api/accounts/namespaces"].POST;
  expect((await add(ask("POST", AWAY, { namespace: "someone" }))).status).toBe(428);
  expect(settings().accounts.namespaces).toEqual([]);
  expect((await add(ask("POST", DESK, { namespace: "mine" }))).status).toBe(200);
  expect(settings().accounts.namespaces).toEqual(["mine"]);
});

test("naming the agent view, a program Keel runs, needs the passkey from a remote device", async () => {
  ownEnv({ KEEL_CONFIG_DIR: join(root, "config") });
  const before = new Set(allHooks());
  const bus = new Bus();
  const at = (driveRoutes({ store, bus, errors: new ErrorTracker(store, bus) } as any) as any)["/api/fleet/outside/settings"];
  for (const h of [...allHooks()]) if (!before.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
  unregisterCatalog("keel");
  expect((await at.PUT(ask("PUT", AWAY, { agent_view: "/bin/true" }))).status).toBe(428);
  expect(await at.GET().json()).toEqual({ agent_view: "" });
  expect((await at.PUT(ask("PUT", DESK, { agent_view: "/bin/true" }))).status).toBe(200);
  expect(await at.GET().json()).toEqual({ agent_view: "/bin/true" });
});
