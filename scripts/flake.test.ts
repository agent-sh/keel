import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRun, report, shuffled, table } from "./flake.ts";

const line = (mark: string, n: number, file: string, at: number, title: string, project = "") => `  ${mark}  ${n} ${project}test/e2e/${file}.spec.ts:${at}:1 › ${title} (1.2s)`;

test("a list report is read with and without a project, with a skipped test and a repeated one", () => {
  const run = parseRun([
    "Running 4 tests using 1 worker",
    line("✓", 1, "copy", 12, "copy what a session shows", "[002 copy] › "),
    line("✘", 2, "alerts", 185, "alerts: a row is title, state and one line"),
    "  -  3 test/e2e/plan.spec.ts:9:1 › plan mode",
    line("✓", 4, "alerts", 185, "alerts: a row is title, state and one line"),
    "  1 failed",
  ].join("\n"));
  expect(run.order).toEqual(["test/e2e/copy.spec.ts", "test/e2e/alerts.spec.ts", "test/e2e/plan.spec.ts"]);
  expect(Object.fromEntries(run.results)).toEqual({
    "test/e2e/copy.spec.ts:12 › copy what a session shows": ["pass"],
    "test/e2e/alerts.spec.ts:185 › alerts: a row is title, state and one line": ["fail", "pass"],
    "test/e2e/plan.spec.ts:9 › plan mode": ["skip"],
  });
});

test("a seed gives the same order again, and another seed another", () => {
  const files = Array.from({ length: 40 }, (_, i) => `f${i}`);
  expect(shuffled(files, 7)).toEqual(shuffled(files, 7));
  expect(shuffled(files, 7)).not.toEqual(shuffled(files, 8));
  expect([...shuffled(files, 7)].sort()).toEqual([...files].sort());
});

test("a test that fails only after another spec is told with that spec", () => {
  const run = (order: string[], b: string) => parseRun(order.map((f, i) => line(f === "b" ? b : "✓", i + 1, f, 1, `${f} works`)).join("\n"));
  const rows = table([run(["a", "b", "c"], "✘"), run(["b", "a", "c"], "✓"), run(["c", "a", "b"], "✘"), run(["b", "c", "a"], "✓")]);
  const b = rows.find((r) => r.test.startsWith("test/e2e/b."))!;
  expect(b).toMatchObject({ kind: "flaky", failed: 2, ran: 4, after: ["test/e2e/a.spec.ts"] });
  expect(rows.filter((r) => r.kind === "passes")).toHaveLength(2);
  const text = report(rows, 4);
  expect(text).toContain("| test/e2e/b.spec.ts:1 › b works | FAIL | pass | FAIL | pass | flaky: failed 2 of 4; only after test/e2e/a.spec.ts |");
  expect(text.split("\n").at(-1)).toBe("3 tests in 4 runs: 2 passed every time, 0 failed every time, 1 flaky, 0 skipped every time.");
});

// Runs flake.ts three times over a stand-in command: `body` sees the run's number in $n.
function flake(body: (dir: string) => string, more: (dir: string) => string[] = () => []) {
  const dir = mkdtempSync(join(tmpdir(), "flake-"));
  try {
    const cmd = join(dir, "cmd.sh");
    writeFileSync(cmd, `#!/bin/bash\nn=$(($(cat '${dir}/n' 2> /dev/null || echo 0) + 1)); echo $n > '${dir}/n'\n${body(dir)}\n`);
    chmodSync(cmd, 0o755);
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "flake.ts"), "--via", cmd, "--out", join(dir, "out"), ...more(dir), "test/e2e/a.spec.ts"], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const one = line("✓", 1, "a", 1, "first"), two = line("✓", 2, "a", 2, "second");

test("a run cut off partway is not a clean one", () => {
  const r = flake(() => `echo '${one}'; [ $n = 1 ] || exit 137; echo '${two}'`);
  expect(r.out).toContain("flake: run 2 was not complete (exit 137 with no failed test)");
  expect(r.out).toContain("| test/e2e/a.spec.ts:2 › second | pass | not run | not run | not in every run |");
  expect(r.out).toContain("2 tests in 3 runs: 1 passed every time, 0 failed every time, 0 flaky, 0 skipped every time, 1 not in every run.");
  expect(r.code).toBe(1);
  // The same tests in every run, and all of them passed: clean.
  expect(flake(() => `echo '${one}'; echo '${two}'`).code).toBe(0);
});

test("a run that leaves no --read file is not read as the run before it", () => {
  const r = flake((dir) => `[ $n = 1 ] || exit 3; echo '${one}' > '${dir}/e2e.log'`, (dir) => ["--read", join(dir, "e2e.log")]);
  expect(r.out).toContain("flake: run 2 reported no test");
  expect(r.out).toContain("flake: run 3 reported no test");
  expect(r.code).toBe(1);
});
