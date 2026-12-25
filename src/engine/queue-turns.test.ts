// What starts a turn in a session, and what must not: a declined reply's calls, an edit of an earlier prompt, the
// queue's next row, a provider's wait that is over. On the real engine and database, a stand-in as the model.
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { allHooks, registerHooks } from "./hooks.ts";
import { Engine } from "./turn.ts";

const dir = tempTree("queue-turns-");
const hooksBefore = allHooks().length;
afterEach(() => { allHooks().length = hooksBefore; });

const INFO = { id: "st:one", provider: "st", model: "one", name: "One", family: "other", context: 200_000, output: 1_000, efforts: [], billing: "per_token", tools: false };
const text = (t: string) => ({ blocks: [{ type: "text", text: t }] as any[], stop: "end_turn" });
let rigs = 0;
// `reply`: what the stand-in answers its nth request (from 1) with.
function rig(reply: (n: number, req: any) => Promise<{ blocks: any[]; stop: string }> = async (n) => text(`r${n}`)) {
  const at = join(dir, String(++rigs));
  const store = new Store(at);
  const seen = { requests: 0, live: 0, most: 0 };
  const stream = async (req: any) => {
    seen.most = Math.max(seen.most, ++seen.live);
    try { return { model: "one", usage: { input: 1, cache_read: 0, cache_write: 0, output: 1 }, ...(await reply(++seen.requests, req)) }; } finally { seen.live--; }
  };
  const provider = { id: "st", wire: "anthropic_messages", available: () => true, list: async () => [], stream };
  const providers = { resolve: async () => ({ provider, info: INFO }), models: async () => [INFO], current: () => [INFO] };
  const errors = { capture: (_s: string, e: any) => ({ id: "err", message: String(e?.message ?? e) }) };
  const engine = new Engine(store, new Bus(), providers as any, errors as any, join(at, "spill"));
  (engine as any).systemOf = async () => ({ text: "A stand-in system prompt.", split: 0 });
  const id = store.createSession({ title: "Fixture", model: INFO.id, workspace: at }).id;
  // The prompts and the turns' starts and ends of the whole session, in the order they were stored.
  const told = () => store.events(id).flatMap((e) => (e.kind === "user" ? [`user:${e.data.text}`] : e.kind === "turn_start" || e.kind === "turn_end" ? [e.kind] : []));
  const queued = () => store.queue(id).map((q) => q.text);
  const until = async (f: () => boolean) => { for (let n = 0; n < 400 && !f(); n++) await Bun.sleep(5); return f(); };
  const quiet = async () => { await until(() => !engine.isRunning(id)); await Bun.sleep(20); await engine.idle(id); };
  return { store, engine, id, seen, told, queued, until, quiet };
}

test("a question in a declined reply is not asked at the next turn", async () => {
  const r = rig(async (n) => (n === 1 ? { blocks: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [] } }], stop: "refusal" } : text("done")));
  r.engine.send(r.id, "one");
  await r.quiet();
  r.engine.send(r.id, "two");
  await r.quiet();
  expect(r.seen.requests).toBe(2);
  expect(r.store.events(r.id).filter((e) => e.kind === "tool_result")).toEqual([]);
});

const promptId = (r: ReturnType<typeof rig>, t: string) => r.store.events(r.id).find((e) => e.kind === "user" && e.data.text === t)!.id;

test("an edit whose files cannot be put back leaves the owner's Stop and the held queue as they were", async () => {
  let stopped = false;
  const r = rig(async (n, req) => {
    if (n === 1) { r.engine.send(r.id, "queued", { mode: "queue" }); stopped = true; await new Promise((_, no) => req.signal.addEventListener("abort", () => no(new Error("aborted")), { once: true })); }
    return text(`r${n}`);
  });
  r.engine.send(r.id, "one");
  await r.until(() => stopped);
  await r.engine.interrupt(r.id, "owner");
  registerHooks({ restoreFiles: async () => { throw Object.assign(new Error("changed no files"), { status: 400 }); } });
  expect(r.engine.isHeld(r.id)).toBe(true);
  await expect(r.engine.edit(r.id, promptId(r, "one"), "edited", { files: true })).rejects.toThrow("changed no files");
  await r.quiet();
  expect(r.engine.isHeld(r.id)).toBe(true);
  expect(r.queued()).toEqual(["queued"]);
  expect(r.seen.requests).toBe(1);
});

test("input that comes while an edit puts the files back waits for the edit's turn", async () => {
  const r = rig(async (n) => { await Bun.sleep(30); return text(`r${n}`); });
  r.engine.send(r.id, "one");
  await r.quiet();
  registerHooks({ restoreFiles: async () => { await Bun.sleep(60); return undefined; } });
  const edit = r.engine.edit(r.id, promptId(r, "one"), "edited", { files: true });
  await Bun.sleep(10);
  expect(r.engine.send(r.id, "typed meanwhile")).toMatchObject({ queued: { text: "typed meanwhile" } });
  expect(r.engine.message(r.id, "from a parent", { kind: "steer", agent_id: "ag_1" })).toMatchObject({ queued: { text: "from a parent" } });
  expect(() => r.engine.resume(r.id)).toThrow("a turn is running");
  await edit;
  await r.quiet();
  expect(r.told().slice(0, 6)).toEqual(["user:one", "turn_start", "turn_end", "user:edited", "turn_start", "turn_end"]);
  expect(r.seen.most).toBe(1);
  // (Both were written on the branch the edit left: they wait for the owner to say where they go.)
  expect(r.queued()).toEqual(["typed meanwhile", "from a parent"]);
});

test("of two edits made at once the later one's turn takes the other's place", async () => {
  const r = rig(async (n, req) => { await new Promise<void>((ok, no) => { setTimeout(ok, 60); req.signal.addEventListener("abort", () => no(new Error("aborted")), { once: true }); }); return text(`r${n}`); });
  r.engine.send(r.id, "one");
  await r.quiet();
  let waits = 20;
  registerHooks({ restoreFiles: async () => { await Bun.sleep((waits += 20)); return undefined; } });
  const at = promptId(r, "one");
  await Promise.all([r.engine.edit(r.id, at, "A", { files: true }), r.engine.edit(r.id, at, "B", { files: true })]);
  await r.quiet();
  expect(r.told()).toEqual(["user:one", "turn_start", "turn_end", "user:A", "turn_start", "turn_end", "user:B", "turn_start", "turn_end"]);
  expect(r.seen.most).toBe(1);
  expect(r.engine.isRunning(r.id)).toBe(false);
});

test("a peer's message a hook keeps back does not keep the owner's queued prompts waiting behind it", async () => {
  const r = rig(async (n) => { if (n === 1) r.engine.send(r.id, "queued", { mode: "queue" }); return text(`r${n}`); });
  registerHooks({ holdsInput: (s) => s.id === r.id });
  r.engine.send(r.id, "peer", { mode: "queue", meta: { kind: "peer", message_id: "m1" } });
  r.engine.send(r.id, "one");
  await r.quiet();
  expect(r.told().filter((t) => t.startsWith("user:"))).toEqual(["user:one", "user:queued"]);
  expect(r.queued()).toEqual(["peer"]);
  // Nor one queued later, with no turn running.
  r.engine.send(r.id, "later", { mode: "queue" });
  await r.quiet();
  expect(r.told()).toContain("user:later");
  expect(r.queued()).toEqual(["peer"]);
});

test.each([["a note", "note", 2], ["a prompt", "user", 1]] as const)("%s stored while a provider's wait runs: the session continues by itself only if nothing was sent", async (_, kind, requests) => {
  const r = rig(async (n) => {
    if (n === 1) throw Object.assign(new Error("rate limited"), { name: "ProviderError", status: 429, kind: "rate_limit", retryAfterMs: 301_000 });
    return text(`r${n}`);
  });
  r.engine.send(r.id, "one");
  await r.quiet();
  const c = r.store.session(r.id)!.settings.continue_at!;
  expect(c).toBeTruthy();
  r.store.append(r.id, kind, kind === "note" ? { kind: "model", text: "The model changed." } : { text: "two" });
  r.store.mergeSettings(r.id, { continue_at: { ...c, at: Date.now() - 1 } });
  (r.engine as any).continueDue(r.id);
  await r.quiet();
  expect(r.seen.requests).toBe(requests);
});

test("a prompt queued behind a turn that ends while the store takes no writes starts when it takes them again", async () => {
  const r = rig(async (n) => {
    if (n === 1) {
      r.engine.send(r.id, "queued", { mode: "queue" });
      r.store.db.exec("PRAGMA query_only = ON");
      r.store.refuse(true);
    }
    return text(`r${n}`);
  });
  r.engine.send(r.id, "one");
  await r.quiet();
  expect(r.queued()).toEqual(["queued"]);
  r.store.db.exec("PRAGMA query_only = OFF");
  r.store.refuse(false);
  await r.quiet();
  expect(r.queued()).toEqual([]);
  expect(r.seen.requests).toBe(2);
});
