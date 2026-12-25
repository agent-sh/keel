// The replay of stored turns through the rule for repeated steps (scripts/bench/repeat-replay.ts): what it
// counts, that it prints no words of a session, and that the store is only read.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { storePath } from "../src/core/store-files.ts";
import { Store } from "../src/core/store.ts";
import { printed, replayStore } from "./bench/repeat-replay.ts";

test("counts cycles, would-be stops and what followed them, and prints event ids and numbers only", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "repeat-replay-"));
  try {
    const store = new Store(dir);
    // (As src/automation/agents.ts makes it.)
    store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    const turn = (steps: { command: string; out: string; error?: boolean }[], reason = "end_turn", parent?: string) => {
      const s = store.createSession({ model: "secret-model", workspace: dir, title: "secret title" });
      if (parent) store.db.query("UPDATE sessions SET parent_id = ? WHERE id = ?").run(parent, s.id);
      store.append(s.id, "turn_start", {});
      const ids = steps.map((c, i) => {
        const e = store.append(s.id, "assistant", { blocks: [{ type: "tool_use", id: `c${i}`, name: "Bash", input: { command: `secret ${c.command}` } }], stop: "tool_use", usage: { cost: 0.5 } });
        store.append(s.id, "tool_result", { results: [{ type: "tool_result", tool_use_id: `c${i}`, content: c.out, ...(c.error ? { is_error: true } : {}) }] });
        return e.id;
      });
      store.append(s.id, "turn_end", { reason });
      return { session: s.id, ids };
    };
    // The harness's own note on the third result does not make it another one.
    const { session, ids: alternating } = turn(Array.from({ length: 20 }, (_, i) => ({ command: i % 2 ? "b" : "a", out: `secret output${i === 4 ? "\n\n[harness] A line of the harness." : ""}` })));
    turn(Array.from({ length: 9 }, (_, i) => ({ command: "test", out: `1 fail in ${i}.5s`, error: true })), "interrupted", session);
    turn([{ command: "a", out: "Not run: this exact Bash call returned the same result 5 times in a row this turn, and asking again will not change it.", error: true }]);
    turn([{ command: "a", out: "ok\n\n<diagnostics>\nx\n</diagnostics>" }]);
    store.db.close();

    const db = new Database(storePath(dir), { readonly: true });
    const r = replayStore(db);
    db.close();
    expect([r.turns, r.cutShort, r.steps, r.added]).toEqual([4, 1, 30, 1]);
    expect(r.on).toMatchObject({ notes: 2, refused: 6, refusedTurns: 2, changed: 0, stops: 2, stopEdited: 0, stopFinished: 1, requests: 6, dollars: 3 });
    expect([...r.on.reached]).toEqual([["claude\towner\t2\t3", 1], ["claude\towner\t2\t6", 1], ["claude\towner\t2\t8", 1], ["claude\tagent\t1\t3", 1], ["claude\tagent\t1\t6", 1], ["claude\tagent\t1\t8", 1]]);
    // With the times left in, only the alternating calls are seen.
    expect(r.off).toMatchObject({ notes: 1, stops: 1 });
    expect(r.on.hits[0]).toEqual({ id: alternating[12]!, requests: 6, dollars: 3 });
    const text = printed(r);
    expect(text).toContain(alternating[12]!);
    expect(text).not.toContain("secret");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
