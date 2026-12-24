// A request that kept a waiting session's cache warm read the context as it was then: after a clear or a
// compaction that context is gone, and the next request takes what waited for a cold cache.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownEnv } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import type { ProviderRequest } from "../providers/types.ts";
import { ScriptedProvider } from "../providers/scripted.ts";
import { Engine } from "./turn.ts";

const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "warm-checkpoint-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
ownEnv({ KEEL_SCRIPTED_CACHE: "prefix" });

for (const how of ["clear", "compact"] as const) {
  test(`a ${how} after a warm request takes the edited instructions into the prompt`, async () => {
    const work = join(dir, how);
    mkdirSync(work, { recursive: true });
    const store = new Store(join(dir, `state-${how}`));
    if (!store.columnExists("sessions", "parent_id")) store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT");
    const scripted = new ScriptedProvider();
    const info = { id: "scripted:stand-in", provider: "scripted", model: "stand-in", name: "Scripted stand-in", family: "other", context: 1_000_000, output: 2_000, tools: false, efforts: [], billing: "unknown" };
    const sent: ProviderRequest[] = [];
    const provider = { id: "scripted", family: "other" as const, available: () => true, list: () => scripted.list(), stream: (req: ProviderRequest, d: any) => { sent.push(req); return scripted.stream(req, d); } };
    const providers = { resolve: async () => ({ provider, info }), models: async () => [info], current: () => [info] };
    const engine = new Engine(store, new Bus(), providers as any, { capture: (_s: string, e: unknown) => ({ id: "captured", message: String((e as Error)?.message ?? e) }) } as any, join(dir, "spill"));
    writeFileSync(join(work, "AGENTS.md"), "# Rules\n\nOLD RULE\n");
    const s = store.createSession({ model: info.id, workspace: work, title: "Warm" });
    const run = async (text: string) => { engine.send(s.id, text); await engine.idle(s.id); return String(sent.at(-1)!.system); };
    for (let i = 0; i < 3; i++) expect(await run(`prompt ${i} ${"x".repeat(5_000)}`)).toContain("OLD RULE");
    const warmed = () => store.db.run("INSERT OR REPLACE INTO cache_warm (session_id, model, ts, since, spent, pings) VALUES (?, ?, ?, ?, 0, 1)", [s.id, info.id, Date.now(), Date.now()]);
    warmed();
    writeFileSync(join(work, "AGENTS.md"), "# Rules\n\nNEW RULE\n");
    // On a warm cache the prompt keeps its bytes: the edit waits.
    expect(await run("while warm")).toContain("OLD RULE");
    warmed();
    await Bun.sleep(5);
    if (how === "clear") engine.clear(s.id); else await engine.compactNow(s.id);
    expect(await run("after it")).toContain("NEW RULE");
  }, 30_000);
}
