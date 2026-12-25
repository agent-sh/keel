// A worktree's folder is not parked away under a background command that
// still runs in it: the route names the command, and stops it only when asked.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bus } from "../../core/bus.ts";
import { ErrorTracker } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import { running, startJob, stopJob } from "../../tools/jobs.ts";
import { SetupPins, setupHook } from "../../worktree/setup.ts";
import { worktreeRoutes, worktreeTitle } from "./worktrees.ts";

// Each test here runs git a dozen times or more, and on a busy disk one git
// command takes half a second: the 5 s default was passed in whole-suite runs.
setDefaultTimeout(20_000);

const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `wt-route-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...a: string[]) => expect(Bun.spawnSync(["git", ...a], { cwd, stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);

test("park refuses while a background command runs in the worktree, and stops it when told to", async () => {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
  const store = new Store(join(root, "state"));
  store.db.run("CREATE TABLE IF NOT EXISTS perm_settings (key TEXT PRIMARY KEY, value TEXT)"); // the gate's, where the retention setting lives
  const bus = new Bus();
  const providers = { defaultModel: async () => "m", resolve: async () => ({ provider: { id: "p" }, info: { id: "p:m" } }) };
  const routes = worktreeRoutes({ store, bus, errors: new ErrorTracker(store, bus), providers, workspace: repo, engine: { isRunning: () => false, send() {} } } as any) as any;
  const call = (path: string, method: string, body: unknown, params: Record<string, string> = {}) =>
    routes[path][method](Object.assign(new Request(`http://x${path}`, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } }), { params }));
  const made = await (await call("/api/worktrees", "POST", { workspace: repo, title: "w" })).json();
  const s = made.session;
  const job = startJob({ sessionId: s.id, command: "sleep 30", cwd: s.workspace, logDir: join(root, "jobs"), background: true });
  try {
    const refused = await call("/api/sessions/:id/worktree/park", "POST", {}, { id: s.id });
    expect(refused.status).toBe(409);
    expect((await refused.json()).jobs.map((j: any) => j.command)).toEqual(["sleep 30"]);
    expect(existsSync(s.workspace)).toBe(true);
    const parked = await call("/api/sessions/:id/worktree/park", "POST", { stop_shells: true }, { id: s.id });
    expect(parked.status).toBe(200);
    expect(running(job)).toBe(false);
    expect(existsSync(s.workspace)).toBe(false);
  } finally {
    await stopJob(job);
  }
  // Another session's command in that worktree, and another session working in it.
  const made2 = await (await call("/api/worktrees", "POST", { workspace: repo, title: "w2" })).json();
  const s2 = made2.session;
  const guest = store.createSession({ workspace: join(root, "elsewhere"), model: "m", title: "guest" });
  const other = startJob({ sessionId: guest.id, command: "sleep 31", cwd: s2.workspace, logDir: join(root, "jobs"), background: true });
  try {
    const refused = await call("/api/sessions/:id/worktree/park", "POST", {}, { id: s2.id });
    expect(refused.status).toBe(409);
    expect((await refused.json()).jobs.map((j: any) => [j.command, j.session_id])).toEqual([["sleep 31", guest.id]]);
  } finally {
    await stopJob(other);
  }
  const sharer = store.createSession({ workspace: s2.workspace, model: "m", title: "sharer" });
  const shared = await call("/api/sessions/:id/worktree/park", "POST", { stop_shells: true }, { id: s2.id });
  expect(shared.status).toBe(409);
  expect((await shared.json()).sessions.map((x: any) => x.id)).toEqual([sharer.id]);
  expect(existsSync(s2.workspace)).toBe(true);
});

// The first message of a session made in a worktree goes with its images, and
// a message of images alone is still sent.
test("a worktree create sends the first message with its images", async () => {
  const repo = join(root, "repo-send");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
  const store = new Store(join(root, "state-send"));
  store.db.run("CREATE TABLE IF NOT EXISTS perm_settings (key TEXT PRIMARY KEY, value TEXT)");
  const bus = new Bus();
  const sent: unknown[][] = [];
  const providers = { defaultModel: async () => "m", resolve: async () => ({ provider: { id: "p" }, info: { id: "p:m" } }) };
  const routes = worktreeRoutes({ store, bus, errors: new ErrorTracker(store, bus), providers, workspace: repo, engine: { isRunning: () => false, send: (...a: unknown[]) => void sent.push(a) } } as any) as any;
  const make = async (body: unknown) => (await (await routes["/api/worktrees"].POST(new Request("http://x/api/worktrees", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }))).json()).session.id as string;
  const image = { type: "image", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" };
  const both = await make({ workspace: repo, text: " look at this ", images: [image] });
  const alone = await make({ workspace: repo, title: "image only", images: [image] });
  expect(sent).toEqual([[both, "look at this", { images: [image] }], [alone, "", { images: [image] }]]);
});

// A session the start box makes in a worktree is named by the owner's first words until its reply, and a small
// model titles it then (title_by "prompt"); a name the owner gave stays theirs (title_by empty).
test("a worktree create marks a title taken from the prompt, not one the owner gave", async () => {
  const repo = join(root, "repo-title");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
  const store = new Store(join(root, "state-title"));
  store.db.run("CREATE TABLE IF NOT EXISTS perm_settings (key TEXT PRIMARY KEY, value TEXT)");
  const bus = new Bus();
  const providers = { defaultModel: async () => "m", resolve: async () => ({ provider: { id: "p" }, info: { id: "p:m" } }) };
  const routes = worktreeRoutes({ store, bus, errors: new ErrorTracker(store, bus), providers, workspace: repo, engine: { isRunning: () => false, send() {} } } as any) as any;
  const make = async (body: unknown) => (await (await routes["/api/worktrees"].POST(new Request("http://x/api/worktrees", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }))).json()).session.id as string;
  const said = await make({ workspace: repo, text: "Fix the cart rounding\nand the tax" });
  const named = await make({ workspace: repo, title: "Mine", text: "Fix the cart rounding" });
  expect(store.session(said)).toMatchObject({ title: "Fix the cart rounding", title_by: "prompt" });
  expect(store.session(named)).toMatchObject({ title: "Mine", title_by: "" });
});

test("worktreeTitle: the owner's name, the prompt's words, a pull request's number", () => {
  expect(worktreeTitle({ title: "Mine", text: "x" })).toEqual({ title: "Mine", title_by: "" });
  expect(worktreeTitle({ text: "  \nFix it\nmore" })).toEqual({ title: "Fix it", title_by: "prompt" });
  expect(worktreeTitle({ prompt: "Fix it" })).toEqual({ title: "Fix it", title_by: "prompt" });
  expect(worktreeTitle({}, "https://github.com/a/b/pull/12")).toEqual({ title: "Pull request 12", title_by: "" });
  expect(worktreeTitle({}).title_by).toBe("");
});

// A repository with one commit, a session in it, and the routes over its store (again: a start of the daemon).
function moved(name: string) {
  const repo = join(root, name);
  mkdirSync(join(repo, ".keel"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".keel", "worktree.json"), JSON.stringify({ setup: ["echo ran >> marker; sleep 1"] }));
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
  const store = new Store(join(root, `${name}-state`));
  store.db.run("CREATE TABLE IF NOT EXISTS perm_settings (key TEXT PRIMARY KEY, value TEXT)");
  const bus = new Bus();
  const s = store.createSession({ workspace: repo, model: "m", title: name });
  const start = () => {
    const routes = worktreeRoutes({ store, bus, errors: new ErrorTracker(store, bus), providers: {}, workspace: repo, engine: { isRunning: () => false, send() {} }, boot: {} } as any) as any;
    return async (path: string, method: string, body?: unknown) =>
      (await routes[path][method](Object.assign(new Request(`http://x${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), { params: { id: s.id } }))).json();
  };
  const said = (kind: string) => store.events(s.id).filter((e) => e.kind === "note" && e.data.kind === kind).map((e) => String(e.data.text));
  return { repo, store, s, start, said };
}

test("a moved session's setup says it runs, and one the daemon stopped in is told as cut short at the next start", async () => {
  const t = moved("cut");
  const pins = new SetupPins(t.store);
  expect(pins.pin(t.repo, pins.show(t.repo).sha256!)).toBeNull();
  const hooks = { ...setupHook };
  try {
    const first = t.start();
    setupHook.confine = () => ({});
    const move = first("/api/sessions/:id/worktree/handoff", "POST", { to: "worktree" });
    const setup = async (call: typeof first) => (await call("/api/sessions/:id/worktree", "GET")).worktree?.setup;
    while ((await setup(first))?.state !== "running") await Bun.sleep(20);
    // The store as a stop now leaves it: the next start reads it.
    const next = t.start();
    expect(await setup(next)).toMatchObject({ state: "failed" });
    expect((await setup(next)).pending).toBeUndefined();
    expect(t.said("worktree-setup")).toHaveLength(1);
    expect(t.said("worktree-setup")[0]).toStartWith("The repository's worktree setup failed: the daemon stopped while it ran");
    t.start(); // told once
    expect(t.said("worktree-setup")).toHaveLength(1);
    await move;
  } finally {
    for (const k of Object.keys(setupHook)) delete (setupHook as any)[k];
    Object.assign(setupHook, hooks);
  }
});

test("a worktree restored off its branch says so on the session", async () => {
  const t = moved("rewritten");
  const hooks = { ...setupHook };
  try {
    const call = t.start();
    const { worktree: w } = await call("/api/sessions/:id/worktree/handoff", "POST", { to: "worktree" });
    const commit = (m: string, ...a: string[]) => git(w.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", m, ...a);
    commit("work");
    await call("/api/sessions/:id/worktree/park", "POST", {});
    await call("/api/sessions/:id/worktree/restore", "POST", {});
    expect(t.said("handoff")).toHaveLength(1); // the move alone: it came back on its branch
    await call("/api/sessions/:id/worktree/park", "POST", {});
    git(t.repo, "branch", "-f", w.branch, "main"); // rewritten while the worktree was parked
    await call("/api/sessions/:id/worktree/restore", "POST", {});
    expect(t.said("handoff")).toHaveLength(2);
    expect(t.said("handoff")[1]).toContain(`not on its branch ${w.branch}`);
  } finally {
    for (const k of Object.keys(setupHook)) delete (setupHook as any)[k];
    Object.assign(setupHook, hooks);
  }
});
