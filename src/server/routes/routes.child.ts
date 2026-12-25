// Routes that tie the process to their store (the gate, the MCP manager), asked in a process of their own by the
// tests beside them. Run: bun routes.child.ts <case> <state dir>; it prints the answers as one line of JSON.
import { Bus } from "../../core/bus.ts";
import { ErrorTracker } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";

const [name, dir] = process.argv.slice(2) as [string, string];
const store = new Store(dir), bus = new Bus(), errors = new ErrorTracker(store, bus);
const deps = { store, bus, errors, workspace: dir, engine: { byOwner: () => true }, providers: { get: () => undefined, resolve: async (id: string) => { throw new Error(`no model ${id}`); } } } as any;
const id = store.createSession({ workspace: dir, model: "m", title: "task" }).id;
const said: unknown[] = [];
const ask = (route: any, method: string, body: object, params: object = {}, host = "localhost:47960"): Promise<Response> =>
  route[method](Object.assign(new Request(`http://${host}/x`, { method, headers: { host, "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) }), { params }));

if (name === "permissions") {
  const permissions = await import("./permissions.ts");
  const routes = permissions.permissionRoutes(deps) as any;
  const g = permissions.gate!;
  // A setting refused leaves the others of its request as they were.
  const kept = () => ({ mode: g.defaultMode(), sandbox: g.defaultSandbox(), policy: g.setting("reviewer_policy") ?? null });
  const before = kept();
  for (const bad of [{ default_sandbox: "bogus" }, { reviewer_model: "p:none" }]) {
    const status = await ask(routes["/api/permissions/settings"], "PUT", { default_mode: "full-auto", reviewer_policy: "all", ...bad }).then((r) => r.status, () => "refused");
    said.push({ status, same: JSON.stringify(kept()) === JSON.stringify(before) });
  }
  said.push((await ask(routes["/api/permissions/settings"], "PUT", { default_mode: "auto", default_sandbox: "read-only" })).status, kept());
  // From a remote device, with a passkey enrolled.
  store.db.query("INSERT INTO passkeys (id, rp_id, origin, public_key, counter, created) VALUES ('k', 'keel.example.com', 'https://keel.example.com', '', 0, 1)").run();
  g.setPerm(id, { mode: "ask", sandbox: "read-only", network: false });
  for (const patch of [{ network: true }, { network: 1 }, { sandbox: "off" }, { sandbox: "workspace-write" }]) said.push((await ask(routes["/api/sessions/:id/permissions"], "PUT", patch, { id }, "keel.example.com")).status);
  const { sandbox, network } = g.perm(id);
  said.push({ sandbox, network });
  // A tighter one needs none.
  g.setPerm(id, { sandbox: "off", network: true });
  said.push((await ask(routes["/api/sessions/:id/permissions"], "PUT", { sandbox: "workspace-write", network: false }, { id }, "keel.example.com")).status);
}

if (name === "sign-in") {
  const { mcpRoutes } = await import("./mcp.ts");
  const routes = mcpRoutes(deps) as any;
  // The manager's sign-in stood in: each page has a state of its own, and it finishes as `finish` says.
  const m = (globalThis as any).__keelMcp;
  let n = 0, finish: () => object = () => { throw new Error("sign-in refused"); };
  Object.assign(m, { has: () => true, list: () => [{ name: "s", sign_in: true, state: "ready" }], signIn: async () => `https://as.example/authorize?state=${++n}`, finishSignIn: async () => finish(), ensure: async () => {} });
  const press = async () => ((await (await ask(routes["/api/mcp/servers/:name/sign-in"], "POST", { session_id: id }, { name: "s" })).json()) as { url: string }).url.split("=")[1];
  const callback = (state: string) => routes["/api/mcp/oauth/callback"].GET(new Request(`http://localhost/cb?state=${state}&error=access_denied`));
  said.push([await press(), await press()]);
  // Another sign-in's page that fails leaves this one open.
  await callback("other");
  said.push(await press());
  await callback("1");
  said.push([await press(), await press()]);
  await ask(routes["/api/mcp/sign-in/finish"], "POST", { redirect: "http://localhost/cb?state=2&error=access_denied" });
  said.push(await press());
  finish = () => ({ server: "s", retry: "https://as.example/authorize?state=again" });
  await callback("3");
  said.push(await press());
}

// A prompt of a server, in a session archived before it was asked for or while the server answers.
if (name === "archived-prompt") {
  const { mcpRoutes } = await import("./mcp.ts");
  const routes = mcpRoutes(deps) as any;
  let sent = 0, answering = () => {};
  deps.engine.send = () => { sent++; return { id: "sent" }; };
  Object.assign((globalThis as any).__keelMcp, { has: () => true, prompts: async () => [{ name: "greet" }], getPrompt: async () => { answering(); return "Say hello."; } });
  const run = async () => said.push([(await ask(routes["/api/sessions/:id/mcp-prompt"], "POST", { server: "s", prompt: "greet" }, { id })).status, store.events(id).length, sent]);
  await run();
  answering = () => store.updateSession(id, { archived: true });
  await run();
  await run();
}

// The owner's command on a paired machine whose link drops while it runs.
if (name === "far-command") {
  const { fleetRoutes } = await import("./fleet.ts");
  const { terminalRoutes } = await import("./terminal.ts");
  const { LinkError } = await import("../../fleet/link.ts");
  const { drainNotices } = await import("../../tools/jobs.ts");
  fleetRoutes({ ...deps, engine: { ...deps.engine, isRunning: () => false } });
  const routes = terminalRoutes(deps) as any;
  const far = { id: "m1", name: "far", workspace_root: dir };
  store.db.query("UPDATE sessions SET machine = 'm1' WHERE id = ?").run(id);
  let waits: (() => Response)[] = [];
  Object.assign((globalThis as any).__keelFleet, {
    row: () => far,
    hands: async (_id: string, _path: string, init: { body: string }) => JSON.parse(init.body).op === "run" ? Response.json({ job: { id: "j1" } }) : waits.shift()!(),
  });
  const ended = () => Response.json({ job: { id: "j1", command: "make", cwd: dir, running: false, exit_code: 3, tail: "" }, log: "/far/j1.log" });
  for (const answers of [
    [() => { throw new LinkError("cannot reach far"); }, () => new Response("  "), ended], // refused, then cut on its way
    [() => Response.json({ log: "/far/j1.log" })], // the machine no longer knows the command
  ]) {
    waits = answers;
    const status = (await ask(routes["/api/sessions/:id/terminal/run"], "POST", { command: "make" }, { id })).status;
    let told: { text: string }[] = [];
    for (let i = 0; i < 100 && !told.length; i++) { await Bun.sleep(100); told = drainNotices(id); }
    said.push([status, waits.length, told.map((n) => /exited with code 3|could not be read/.exec(n.text)?.[0])]);
  }
}
console.log(JSON.stringify(said));
process.exit(0);
