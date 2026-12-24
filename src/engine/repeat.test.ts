// What makes two results of one call the same (the note and the refusal themselves: test/e2e/repeat-guard.spec.ts).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResultBlock } from "../core/types.ts";
import { claudeTools } from "../tools/claude.ts";
import { geminiTools } from "../tools/gemini.ts";
import { gptTools } from "../tools/gpt.ts";
import { grokTools } from "../tools/grok.ts";
import { waitedLine } from "../tools/heavy.ts";
import { capResult, OUTPUT_CAP } from "../tools/spill.ts";
import { observe, refuse, reset } from "./repeat.ts";

const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "repeat-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const input = { command: "the same" };
// The results of one call in a row: the note's place (1 for the first), and whether the call after them is refused.
function seen(contents: ToolResultBlock["content"][], is_error?: boolean) {
  reset("s");
  const notes = contents.map((content) => observe("s", "shell", input, { type: "tool_result", tool_use_id: "t", content, is_error }, ""));
  return { note: notes.findIndex(Boolean) + 1, refused: !!refuse("s", "shell", input) };
}
const SAME = { note: 3, refused: true }, DIFFERENT = { note: 0, refused: false };

test("each family's shell giving the same output again gives the same result, long or short, failed or not", async () => {
  writeFileSync(join(root, "long.txt"), "a line of output\n".repeat(20_000));
  const shells = [
    [claudeTools, "Bash", "command"], [geminiTools, "run_shell_command", "command"],
    [grokTools, "run_terminal_command", "command"], [gptTools, "exec_command", "cmd"],
  ] as const;
  await Promise.all(shells.flatMap(([tools, name, field]) => ["echo same; exit 1", "cat long.txt; exit 1", "cat long.txt"].map(async (command, i) => {
    const tool = tools.find((t) => t.name === name)!;
    const sized = { cap: 10_000, head: 0.25 };
    const ctx: any = { sessionId: `repeat-${name}-${i}`, cwd: root, spillDir: join(root, "spill", name), signal: new AbortController().signal, seen: new Map(), inline: sized };
    const results: ToolResultBlock["content"][] = [];
    for (let n = 0; n < 5; n++) {
      const r = await tool.run({ [field]: command }, ctx);
      results.push(await capResult(r.content, tool.resultCap ?? OUTPUT_CAP, ctx.spillDir, name, r.is_error || tool.resultCap !== undefined ? undefined : sized));
    }
    return [name, command, results] as const;
  }))).then((runs) => { for (const [name, command, results] of runs) expect(seen(results), `${name}: ${command}`).toEqual(SAME); });
});

test("the wait for a slot is no change, wherever a family's result has it", () => {
  const waits = [3000, 64_000, 0, 9000, 5000].map((waitedMs, ahead) => waitedLine({ waitedMs, ahead } as any));
  expect(waits[0]).toStartWith("[Waited 3s for");
  for (const wrap of [(w: string) => `${w}same`, (w: string) => `Exit code 1\n${w}same`, (w: string) => `Command: a\nb\nDirectory: /w\nOutput: ${w}same\nExit Code: 1`, (w: string) => `${w}Chunk ID: ${w.length}\nWall time: 0.1 seconds\nProcess exited with code 1\nOutput:\nsame`])
    expect(seen(waits.map(wrap))).toEqual(SAME);
  expect(seen(waits.map((w) => [{ type: "text" as const, text: `${w}same` }]))).toEqual(SAME);
});

test("what the program printed still counts: a changed body, exit code or the harness's own words from a program", () => {
  const five = (f: (n: number) => string) => [1, 2, 3, 4, 5].map(f);
  const gpt = (n: number, exit: number, body: string) => `Chunk ID: ${n}\nWall time: 0.${n} seconds\nProcess exited with code ${exit}\nOutput:\n${body}`;
  const cut = (n: number, tail: string) => `Exit code 1\nhead\n\n[... 9 chars cut; full output (9 lines) saved to /s/jobs/b${n}.log; search it before running the command again ...]\n\n${tail}`;
  expect(seen(five((n) => cut(n, "same")), true)).toEqual(SAME);
  expect(seen(five((n) => cut(n, `${n} fail`)), true)).toEqual(DIFFERENT);
  expect(seen(five((n) => gpt(n, 1, `${n} fail`)))).toEqual(DIFFERENT);
  expect(seen(five((n) => gpt(n, n, "same")))).toEqual(DIFFERENT);
  expect(seen(five((n) => `log\nChunk ID: ${n}\nWall time: ${n}\n`))).toEqual(DIFFERENT);
  expect(seen(five((n) => `Report saved to /s/part-${n}.txt`))).toEqual(DIFFERENT);
  expect(seen(five((n) => `Full output saved to: /work/out/part-${n}.log`))).toEqual(DIFFERENT);
});
