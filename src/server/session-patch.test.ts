// A change of a session writes the settings it names and no others: what is merged into them while the change is
// checked, or while the turn it stops ends, is kept. The routes are the daemon's; the engine and the models are stood in.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { ErrorTracker } from "../core/errors.ts";
import { onConfigRefused, setSessionFolders } from "../core/named-config.ts";
import { Store } from "../core/store.ts";
import { allHooks } from "../engine/hooks.ts";
import { onProxyTrouble } from "../safety/net-proxy.ts";
import { serve } from "./app.ts";
import { marksRoutes } from "./routes/marks.ts";
import { profileRoutes } from "./routes/profile.ts";

const root = tempTree("keel-session-patch-");
const store = new Store(join(root, "state"));
const bus = new Bus();
const errors = new ErrorTracker(store, bus);
const info = (id: string) => ({ id: `p:${id}`, model: id, name: id, provider: "p", family: "other", efforts: ["low", "high"], speeds: [], context: 1000, output: 100 });
const infos = [info("a"), info("b")];
// The listing of the models waits on `gate` when a test holds it; `asked` says one is out.
let gate: Promise<void> | undefined, asked = () => {};
const wait = async () => { asked(); await gate; };
const providers = {
  models: async () => (await wait(), infos), cachedModel: (id: string) => infos.find((m) => m.id === id), statuses: () => [], get: () => undefined,
  resolve: async (id: string) => (await wait(), { info: infos.find((m) => m.id === id), provider: { id: "p" } }), shut: () => undefined, listingFailure: () => undefined,
};
let running = "";
const engine = {
  isRunning: (id: string) => id === running, queued: () => [], isHeld: () => false, statusOf: () => undefined, runningIds: () => [], lineage: () => [],
  interrupt: async (id: string, by: string) => {
    if (id !== running) return;
    running = "";
    bus.emit({ t: "event", event: store.append(id, "turn_end", { reason: "interrupted", stopped_by: by }) });
  },
  whileClosing: (_ids: string[], f: () => Promise<unknown>) => f(),
};
const before = new Set(allHooks());
const server = serve({ store, bus, errors, engine, providers, workspace: root } as any, { hostname: "127.0.0.1", port: 0 }, [marksRoutes, profileRoutes]);
for (const h of [...allHooks()]) if (!before.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
afterAll(() => {
  server.stop(true);
  // (What the daemon's start ties to its store is the process's; its timers go on, so the store stays open.)
  setSessionFolders(() => []);
  onConfigRefused(undefined);
  onProxyTrouble(undefined);
});

const send = (id: string, method: string, body: object, path = "") => fetch(`http://127.0.0.1:${server.port}/api/sessions/${id}${path}`, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const make = (settings: object = {}) => store.createSession({ workspace: root, model: "p:a", title: "task", settings: settings as any }).id;

test("archiving a session whose turn runs keeps how that turn ended", async () => {
  const id = make({ last_end: "end_turn" });
  store.append(id, "turn_start", {});
  running = id;
  expect((await send(id, "PATCH", { archived: true })).status).toBe(200);
  expect(store.session(id)).toMatchObject({ archived: true, settings: { last_end: "interrupted", stopped_by: "archive" } });
});

// Each change waits on the models; a cap is merged meanwhile.
for (const [name, method, body, path, want] of [
  ["a setting taken away", "PATCH", { settings: { effort: "" } }, "", { cap_usd: 5 }],
  ["a setting given", "PATCH", { settings: { effort: "low" } }, "", { effort: "low", cap_usd: 5 }],
  ["another model", "PATCH", { model: "p:b" }, "", { effort: "high", cap_usd: 5 }],
  ["another profile", "POST", { model: "p:b", reasoning: "low" }, "/profile", { effort: "low", cap_usd: 5 }],
  ["the standard speed", "POST", { speed: "standard" }, "/speed", { effort: "high", cap_usd: 5 }],
] as const) test(`${name}: a cap set while the change is checked is kept`, async () => {
  const id = make({ effort: "high" });
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const out = new Promise<void>((r) => (asked = r));
  const answer = send(id, method, body, path);
  await out;
  store.mergeSettings(id, { cap_usd: 5 });
  open();
  gate = undefined;
  await answer;
  expect(store.session(id)!.settings as object).toEqual(want);
});
