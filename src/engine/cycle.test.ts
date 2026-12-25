// The rule for steps that go round (src/engine/cycle.ts), on made-up steps: what is noticed, refused and ended.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResultBlock } from "../core/types.ts";
import { after, callOf, isRefusal, noteText, quiet, refusalText, refuses, repeatsOf, START, stepOf, type Call, type State } from "./cycle.ts";
import { observe, refuse, reset } from "./repeat.ts";

type Made = { name?: string; input: unknown; out?: string; error?: boolean; denied?: boolean };
const result = (content: string, is_error = false): ToolResultBlock => ({ type: "tool_result", tool_use_id: "t", content, ...(is_error ? { is_error } : {}) });
const call = (c: Made): Call => callOf(c.name ?? "Bash", c.input, result(c.out ?? "same", c.error), "", { denied: c.denied });

// A model that goes on with `made(i)` whatever it is told, at most 60 steps.
function run(made: (i: number) => Made[]) {
  let state: State = START;
  const out = { ran: 0, refused: 0, notes: 0, stop: false };
  for (let i = 0; i < 60 && !out.stop; i++) {
    const calls = made(i).map(call);
    const no = refuses(state, calls.map((c) => c.key));
    if (no) out.refused++; else out.ran++;
    const next = after(state, no?.step ?? stepOf(calls));
    state = next.state;
    if (next.note) out.notes++;
    out.stop = next.stop;
  }
  return out;
}
const STOPS = (ran: number) => ({ ran, refused: 3, notes: 1, stop: true });
const NOTED = { ran: 60, refused: 0, notes: 1, stop: false }, NEVER = { ran: 60, refused: 0, notes: 0, stop: false };
const bash = (command: string, out?: string, error?: boolean): Made => ({ input: { command }, out, error });
const edit = (to: string): Made => ({ name: "Edit", input: { to }, out: "ok" });

test("a cycle of one to five steps is told once, refused at its sixth round and ended at the third refusal", () => {
  for (const p of [1, 2, 3, 4, 5]) expect(run((i) => [bash(`k${i % p}`)]), `period ${p}`).toEqual(STOPS(5 * p));
  expect(run((i) => [bash(`k${i % 6}`)])).toEqual(NEVER);
  // Parallel calls finish in any order.
  expect(run((i) => (i % 2 ? [bash("a"), bash("b")] : [bash("b"), bash("a")]))).toEqual(STOPS(5));
});

test("a failure that differs in its times alone counts as the same, and a success that does is only told", () => {
  const took = (i: number) => `2 fail\nRan 9 tests in ${i * 37}.0${i}ms`;
  expect(run((i) => [bash("bun test", took(i), true)])).toEqual(STOPS(5));
  expect(run((i) => [bash("gh run view", `in progress, ${i}m 3s`)])).toEqual(NOTED);
  // A GPT shell says a failure in its text alone.
  expect(run((i) => [{ name: "exec_command", input: { cmd: "make" }, out: `Chunk ID: ${i}\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nfailed after ${i}.5s` }])).toEqual(STOPS(5));
});

test("an edit is part of the history: the same one round and round is caught, another one is progress", () => {
  expect(run((i) => [i % 2 ? bash("bun test", "1 fail", true) : edit("x")])).toEqual(STOPS(10));
  expect(run((i) => [[edit("x")], [bash("bun test", "1 fail", true)], [edit("y")], [bash("bun test", "1 fail", true)]][i % 4]!)).toEqual(STOPS(20));
  expect(run((i) => [i % 2 ? bash("bun test", "1 fail", true) : edit(`x${i}`)])).toEqual(NEVER);
  expect(run((i) => [i % 2 ? bash("bun test", `${60 - i} fail`, true) : bash("cat f")])).toEqual(NEVER);
  expect(run((i) => [i < 4 ? bash("a") : bash(`new ${i}`)])).toEqual(NOTED);
});

test("a call whose answer says nothing of its effect, or that only waits, is told and never refused, unless it fails", () => {
  const click = (out: string, error?: boolean): Made => ({ name: "mcp__browser__click", input: { at: 1 }, out, error });
  expect(run(() => [click("ok")])).toEqual(NOTED);
  expect(run(() => [click("no such element", true)])).toEqual(STOPS(5));
  expect(run(() => [bash("sleep 30", "")])).toEqual(NOTED);
});

test("a step a gate denied is asked again each time, and still ends the turn", () => {
  expect(run(() => [{ input: { command: "deploy" }, out: "The owner denied this call", error: true, denied: true }])).toEqual({ ran: 8, refused: 0, notes: 1, stop: true });
});

test("a step wholly refused by the rule for one call counts towards the end, whatever the tool, and one that ran starts the count again", () => {
  const step = stepOf([call({ name: "mcp__x__y", input: 1 })]);
  let s = after(START, step, true);
  s = after(s.state, step, true);
  expect([s.stop, after(s.state, step, true).stop]).toEqual([false, true]);
  expect(after(after(s.state, stepOf([call(bash("other"))])).state, step, true).stop).toBe(false);
});

test("a long failed output saved to a file is the same when the file differs in its times alone", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "cycle-"));
  try {
    const cut = (n: number, tail: string) => {
      writeFileSync(join(dir, `${n}-Bash-${"0".repeat(7)}${n}.txt`), `head\nstep took ${n}.25s\n${tail}`);
      return callOf("Bash", {}, result(`head\n\n[... 9 chars cut; full output (3 lines) saved to ${dir}/${n}-Bash-${"0".repeat(7)}${n}.txt ...]\n\ntail`, true), dir);
    };
    expect(cut(1, "a").quiet).toBe(cut(2, "a").quiet);
    expect(cut(1, "a").raw).not.toBe(cut(2, "a").raw);
    expect(cut(1, "a").quiet).not.toBe(cut(2, "b").quiet);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("times, process ids and temporary names are noise; every other number stays", () => {
  for (const [a, b] of [
    ["Ran 9 tests across 2 files. [412.00ms]", "Ran 9 tests across 2 files. [9.10ms]"], ["done in 1m 3.2s", "done in 12m 40s"], ["took 5 minutes", "took 6 minutes"],
    ["2026-12-24T10:11:12.123Z x", "2026-12-25T01:02:03Z x"], ["at 10:11:12", "at 9:00:01"], ["(node:4312) Warning", "(node:77) Warning"], ["pid 991 up", "pid 4 up"],
    ["/tmp/tmp.Ab3dE9xQ/out", "/tmp/tmp.zzYx81Qq/out"], ["/tmp/keel-x7Yq2Z/a.ts:12", "/tmp/keel-B1c2D3/a.ts:12"],
  ]) expect(quiet(a!), a).toBe(quiet(b!));
  for (const same of ["3 fail 12 pass", "/tmp/out/part-17", "port 3000", "3 files changed", "v1.2s3", "a.ts:12"]) expect(quiet(same)).toBe(same);
});

test("a hostile output is cleaned in one pass", () => {
  const n = 30_000;
  for (const text of [`/tmp/${"a-".repeat(n / 2)}`, "1".repeat(n), `/tmp/${"ab/".repeat(n / 3)}`, "/tmp/a".repeat(n / 6), "pid ".repeat(n / 4), "1m ".repeat(n / 3), "1:".repeat(n / 2), `/var/folders/${"a".repeat(n)}`, "/var/folders/a/".repeat(n / 15)]) {
    const t = performance.now();
    quiet(text);
    expect(performance.now() - t, text.slice(0, 20)).toBeLessThan(2000);
  }
});

test("a turn's row counts the notes and refusals of both rules, and no output that quotes them", () => {
  reset("s");
  const answers = [1, 2, 3, 4, 5].map(() => { const r = result("same"); const note = observe("s", "Bash", 1, r, "", ""); return note ? result(`same\n\n${note}`) : r; });
  const refused = result(refuse("s", "Bash", 1)!, true);
  reset("s");
  const event = (kind: string, data: unknown) => ({ kind, data }) as any;
  const quoted = [result(refusalText(2)), result(`log: ${refusalText(2)}`, true)];
  const single = event("tool_result", { results: [...answers, refused, ...quoted] });
  expect(repeatsOf([single])).toEqual({ notes: 1, refusals: 1, period: 1 });
  const cycle = { period: 3, rounds: 3 };
  expect(repeatsOf([single, event("note", { kind: "repeat", ...cycle, text: noteText(cycle, "") }), event("tool_result", { results: [result(refusalText(3), true), result(refusalText(1), true)] })])).toEqual({ notes: 2, refusals: 3, period: 3 });
  expect(repeatsOf([event("tool_result", { results: quoted })])).toEqual({ notes: 0, refusals: 0, period: null });
  expect(isRefusal(quoted[1]!)).toBe(false);
});
