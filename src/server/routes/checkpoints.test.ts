// The rewind route refuses while a turn runs in the same folder, however the
// two sessions spell it: a link to the folder is the folder. And no turn starts
// in a session while its rewind puts the files back.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Bus } from "../../core/bus.ts";
import { ErrorTracker } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import { allHooks } from "../../engine/hooks.ts";
import { Engine } from "../../engine/turn.ts";
import { checkpointRoutes, checkpoints } from "./checkpoints.ts";

const root = join(process.env.HOME!, ".cache/keel-work/bun/unit", `ckpt-route-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a rewind is refused while another session works in the same folder through a link", async () => {
  for (const linked of ["busy", "target"] as const) {
    const base = join(root, linked);
    const real = join(base, "real"), alias = join(base, "alias");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, alias, "dir");
    const store = new Store(join(base, "state"));
    const hooks = allHooks().length; // the routes register tool hooks on this store: taken off before it closes
    const bus = new Bus();
    const target = linked === "target" ? alias : real;
    const s = store.createSession({ workspace: target, model: "m", title: "rewind" });
    const other = store.createSession({ workspace: linked === "busy" ? alias : real, model: "m", title: "working" });
    const routes = checkpointRoutes({ store, bus, errors: new ErrorTracker(store, bus), engine: { isRunning: (id: string) => id === other.id, whileRewinding: (_id: string, work: () => unknown) => work() } } as any) as any;
    writeFileSync(join(real, "note.txt"), "alpha\n");
    store.append(s.id, "user", { text: "edit" });
    const turn = store.append(s.id, "turn_start", {}).seq;
    const call = { id: "c", tool: { name: "Edit", kind: "edit", readOnly: false }, input: { file_path: join(target, "note.txt") }, ctx: { cwd: target, sessionId: s.id } } as any;
    await checkpoints!.before(s, call);
    writeFileSync(join(real, "note.txt"), "beta\n");
    await checkpoints!.after(s, call);
    await checkpoints!.end(s);
    const req = Object.assign(new Request(`http://x/api/sessions/${s.id}/rewind`, { method: "POST", body: JSON.stringify({ turn }), headers: { "content-type": "application/json" } }), { params: { id: s.id } });
    const res = await routes["/api/sessions/:id/rewind"].POST(req);
    expect(res.status).toBe(409);
    expect(readFileSync(join(real, "note.txt"), "utf8")).toBe("beta\n");
    allHooks().splice(hooks);
    store.db.close();
  }
});

test("a message sent while a rewind or its undo puts the files back waits in the queue, and the branch shown is whole", async () => {
  const base = join(root, "sent"), workspace = join(base, "ws");
  mkdirSync(workspace, { recursive: true });
  const store = new Store(join(base, "state")), bus = new Bus(), errors = new ErrorTracker(store, bus);
  const hooks = allHooks().length;
  const engine = new Engine(store, bus, {} as any, errors, join(base, "spill"));
  const routes = checkpointRoutes({ store, bus, errors, engine } as any) as any;
  allHooks().push({ external: () => async () => ({ reason: "end_turn" }) });
  const s = store.createSession({ workspace, model: "m", title: "rewind" });
  const file = join(workspace, "note.txt");
  writeFileSync(file, "alpha\n");
  const first = store.append(s.id, "user", { text: "first" }), before = store.session(s.id)!.head;
  const prompt = store.append(s.id, "user", { text: "edit" });
  store.append(s.id, "turn_start", {});
  const call = { id: "c", tool: { name: "Edit", kind: "edit", readOnly: false }, input: { file_path: file }, ctx: { cwd: workspace, sessionId: s.id } } as any;
  await checkpoints!.before(s, call);
  writeFileSync(file, "beta\n");
  await checkpoints!.after(s, call);
  await checkpoints!.end(s);
  const end = store.append(s.id, "turn_end", { reason: "end_turn" });
  // The restore waits until the test has sent its message.
  const restore = checkpoints!.rewind.bind(checkpoints!);
  let under = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  checkpoints!.rewind = async (...a) => { under.resolve(); await go.promise; return restore(...a); };
  const rewind = (body: object) => {
    under = Promise.withResolvers(); go = Promise.withResolvers();
    return routes["/api/sessions/:id/rewind"].POST(Object.assign(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), { params: { id: s.id } })) as Promise<Response>;
  };
  const line = () => store.lineage(s.id).map((e) => e.id);
  try {
    const back = rewind({ prompt_event: prompt.id });
    await under.promise;
    expect(engine.send(s.id, "sent meanwhile")).toMatchObject({ queued: { text: "sent meanwhile" } });
    expect(engine.isRunning(s.id)).toBe(false);
    expect(() => engine.resume(s.id)).toThrow("being rewound");
    go.resolve();
    const done = await back;
    expect(done.status).toBe(200);
    const { note } = (await done.json()) as any;
    expect(line()).toContain(first.id);
    expect(line()).not.toContain(prompt.id);
    expect(store.lineage(s.id).findLast((e) => e.kind === "user")!.id).toBe(before!);
    // It was written on the branch the rewind left: the owner says where it goes.
    expect(engine.isRunning(s.id)).toBe(false);
    expect(engine.isHeld(s.id)).toBe(true);
    expect(store.queue(s.id).map((q) => q.text)).toEqual(["sent meanwhile"]);

    const undone = rewind({ undo_rewind: note });
    await under.promise;
    engine.send(s.id, "sent in the undo");
    expect(engine.isRunning(s.id)).toBe(false);
    go.resolve();
    expect((await undone).status).toBe(200);
    expect(line()).toContain(end.id);
    expect(readFileSync(file, "utf8")).toBe("beta\n");
    expect(store.queue(s.id).map((q) => q.text)).toEqual(["sent meanwhile", "sent in the undo"]);
    // Once it is over the session takes a message again.
    engine.send(s.id, "after");
    await engine.idle(s.id);
    expect(store.lineage(s.id).some((e) => e.kind === "user" && e.data.text === "after")).toBe(true);
  } finally {
    await engine.interrupt(s.id, "owner");
    allHooks().splice(hooks);
    store.db.close();
  }
});
