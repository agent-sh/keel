// The sweep after a call the owner was not asked about, with the hooks the daemon registers.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTree } from "../../../test/env.ts";
import { Bus } from "../../core/bus.ts";
import { ErrorTracker } from "../../core/errors.ts";
import { Store } from "../../core/store.ts";
import type { Session } from "../../core/types.ts";
import { allHooks, type ToolCall } from "../../engine/hooks.ts";
import { headHold } from "../../safety/head-trust.ts";
import { instructionFilter } from "../../engine/turn.ts";
import { skillFilter } from "../../tools/skills.ts";
import type { Tool } from "../../tools/types.ts";
import { headHeld, setupHook } from "../../worktree/setup.ts";
import { gate, permissionRoutes } from "./permissions.ts";
import { trustRoutes } from "./trust.ts";

const before = new Set(allHooks());
afterAll(() => {
  // (The routes register turn hooks, process-wide: taken off with the filters they set.)
  for (const h of [...allHooks()]) if (!before.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
  instructionFilter.file = undefined; headHold.of = undefined; headHeld.of = undefined; setupHook.headTrusted = undefined; setupHook.confine = undefined; for (const k of Object.keys(skillFilter)) delete (skillFilter as any)[k];
});

test("the owner's yes to one call leaves the files of a later call with the same id to the sweep", async () => {
  const root = tempTree("keel-sweep-");
  const store = new Store(join(root, "state")), bus = new Bus();
  const deps = { store, bus, errors: new ErrorTracker(store, bus), providers: {}, workspace: root, engine: { byOwner: () => true, isRunning: () => false, send() {} } } as any;
  permissionRoutes(deps);
  trustRoutes(deps);
  const hooks = allHooks().filter((h) => !before.has(h));
  const g = gate!;
  const make = (name: string) => {
    const workspace = join(root, name);
    mkdirSync(workspace);
    const s = store.createSession({ workspace, model: "fixture:m" });
    g.setPerm(s.id, { mode: "ask", sandbox: "off", network: true });
    return s;
  };
  const tool: Tool = { name: "maker", readOnly: false, description: "", input_schema: { type: "object", properties: {} }, run: async () => ({ content: "" }) };
  // One run of a call: the hooks before it, the file it writes, the hooks after it. `answer`: the owner's yes on its card.
  const run = async (s: Session, file: string, answer = false) => {
    const call: ToolCall = { id: "call_0", tool, input: {}, ctx: { sessionId: s.id, cwd: s.workspace, signal: new AbortController().signal, spillDir: s.workspace, seen: new Map() } };
    const ready = (async () => { for (const h of hooks) await h.beforeTool?.(s, call); })();
    if (answer) {
      for (let i = 0; i < 200 && !g.approvals({ session: s.id, pending: true }).length; i++) await Bun.sleep(5);
      expect(g.resolve(g.approvals({ session: s.id, pending: true })[0]!.id, s.id, { choice: "once" })).toEqual({ ok: true });
    }
    await ready;
    writeFileSync(join(s.workspace, file), "echo hi\n");
    for (const h of hooks) await h.afterTool?.(s, call, { type: "tool_result", tool_use_id: call.id, content: "" });
    return existsSync(join(s.workspace, file));
  };
  const a = make("a"), b = make("b");
  expect(await run(a, ".envrc", true)).toBe(true); // the owner allowed this one
  g.addRule(a, "tool", "maker", "always");
  g.addRule(b, "tool", "maker", "always");
  expect(await run(b, ".envrc")).toBe(false);
  expect(await run(a, ".npmrc")).toBe(false);
});
