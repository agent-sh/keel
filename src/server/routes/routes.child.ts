// Routes that tie the process to their store (the MCP manager), asked in a process of their own by the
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
console.log(JSON.stringify(said));
process.exit(0);
