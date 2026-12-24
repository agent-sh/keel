import { expect, test } from "bun:test";
import { countsOf } from "./counts.ts";

test("the summaries test tools, typecheckers and linters print", () => {
  expect(countsOf("src/a.test.ts:\n(pass) a\n\n 37 pass\n 2 fail\n 80 expect() calls\nRan 39 tests across 4 files. [1.2s]\n")).toEqual({ pass: 37, fail: 2 });
  expect(countsOf(" 12 pass\n 0 fail\n")).toEqual({ pass: 12, fail: 0 });
  expect(countsOf("Test Suites: 1 failed, 3 passed, 4 total\nTests:       2 failed, 1 skipped, 40 passed, 43 total\n")).toEqual({ pass: 40, fail: 2 });
  expect(countsOf(" Test Files  1 failed | 3 passed (4)\n      Tests  2 failed | 40 passed (42)\n")).toEqual({ pass: 40, fail: 2 });
  expect(countsOf("===== 2 failed, 40 passed, 1 error in 1.23s =====\n")).toEqual({ pass: 40, fail: 3 });
  expect(countsOf("====== 40 passed in 0.50s ======\n")).toEqual({ pass: 40, fail: 0 });
  expect(countsOf("test result: ok. 10 passed; 0 failed; 0 ignored\n...\ntest result: FAILED. 3 passed; 1 failed; 0 ignored\n")).toEqual({ pass: 13, fail: 1 });
  expect(countsOf("ok  \texample.com/a\t0.12s\nFAIL\texample.com/b\t0.30s\nok  \texample.com/c\t(cached)\n")).toEqual({ pass: 2, fail: 1 });
  expect(countsOf("Running 42 tests using 4 workers\n\n  2 failed\n    [chromium] a.spec.ts\n  40 passed (1.2m)\n")).toEqual({ pass: 40, fail: 2 });
  expect(countsOf("  40 passing (2s)\n  2 failing\n")).toEqual({ pass: 40, fail: 2 });
  expect(countsOf("not ok 2 - sums\n1..2\n# tests 6\n# suites 0\n# pass 3\n# fail 1\n# cancelled 1\n# skipped 1\n# todo 0\n# duration_ms 49.4\n")).toEqual({ pass: 3, fail: 2 });
  expect(countsOf("✖ sums (0.5ms)\nℹ tests 2\nℹ suites 0\nℹ pass 1\nℹ fail 1\nℹ cancelled 0\n\n✖ failing tests:\n")).toEqual({ pass: 1, fail: 1 });
  expect(countsOf("Ran 9 tests in 0.004s\n\nFAILED (failures=1, errors=2, skipped=1, expected failures=1)\n")).toEqual({ pass: 4, fail: 3 });
  expect(countsOf("Ran 2 tests in 0.004s\n\nOK\n")).toEqual({ pass: 2, fail: 0 });
  expect(countsOf("src/a.ts(3,1): error TS2304\n\nFound 3 errors in 2 files.\n")).toEqual({ fail: 3 });
  expect(countsOf("\n✖ 5 problems (3 errors, 2 warnings)\n")).toEqual({ fail: 3 });
});

test("colors are read through, the last summary wins, and a log with none has no counts", () => {
  expect(countsOf("\x1b[32m 5 pass\x1b[0m\n\x1b[31m 1 fail\x1b[0m\n")).toEqual({ pass: 5, fail: 1 });
  expect(countsOf(" 5 pass\n 1 fail\n...\n 6 pass\n 0 fail\n")).toEqual({ pass: 6, fail: 0 });
  expect(countsOf("built in 2.1s\n")).toBeUndefined();
});

test("the names of what failed, from each tool's failure lines", async () => {
  const { failedNames } = await import("./counts.ts");
  expect(failedNames("(pass) stamp > signs people [0.10ms]\n(fail) stamp > keeps bots [0.31ms]\n(fail) stamp > keeps bots [0.2ms]\n 1 pass\n 1 fail\n")).toEqual(["stamp > keeps bots"]);
  expect(failedNames("  ● stamp › keeps bots\n\n    expect(received)\n")).toEqual(["stamp › keeps bots"]);
  expect(failedNames("FAILED tests/test_stamp.py::test_bots - AssertionError\n")).toEqual(["tests/test_stamp.py::test_bots"]);
  expect(failedNames("--- FAIL: TestStamp (0.00s)\n    --- FAIL: TestStamp/bots (0.00s)\nFAIL\n")).toEqual(["TestStamp", "TestStamp/bots"]);
  expect(failedNames("test stamp::bots ... FAILED\ntest stamp::people ... ok\n")).toEqual(["stamp::bots"]);
  expect(failedNames("src/a.ts(3,7): error TS2322: Type 'string' is not assignable.\nsrc/b.ts:9:1 - error TS2304: Cannot find name 'x'.\n")).toEqual(["src/a.ts:3 TS2322", "src/b.ts:9 TS2304"]);
  expect(failedNames("built in 2.1s\n")).toEqual([]);
});

test("a run got to its tests when one passed or failed, not when its files could not be loaded", async () => {
  const { began } = await import("./counts.ts");
  expect(began("(fail) sums [1ms]\n 0 pass\n 1 fail\n")).toBe(true);
  expect(began("      Tests  1 failed (1)\n")).toBe(true);
  expect(began("error: Cannot find package 'gone' from 'b.test.ts'\n\n 1 pass\n 1 fail\n 1 error\n")).toBe(true);
  expect(began("error: Cannot find package 'gone' from 'a.test.ts'\n\n 0 pass\n 1 fail\n 1 error\n")).toBe(false);
  expect(began("sh: 1: vitest: not found\n")).toBe(false);
  const node = (error: string) => `not ok 1 - a\n  ---\n  error: '${error}'\n  ...\n# tests 1\n# pass 0\n# fail 1\n`;
  expect(began(node("2 == 3"))).toBe(true);
  expect(began(node("test failed"))).toBe(false); // a file that did not load
  expect(began("ℹ tests 1\nℹ pass 0\nℹ fail 1\n\n✖ failing tests:\n\n✖ a.test.mjs (27ms)\n  'test failed'\n")).toBe(false);
});

test("a log that ends in many blank lines is read in one pass", async () => {
  const { failedNames } = await import("./counts.ts");
  const blank = "\n".repeat(65_000);
  const t0 = performance.now();
  expect(countsOf(blank)).toBeUndefined();
  expect(countsOf(` 5 pass\n\t1 fail\n${blank}`)).toEqual({ pass: 5, fail: 1 });
  expect(failedNames(`--- FAIL: TestStamp (0.00s)\n${blank}`)).toEqual(["TestStamp"]);
  // (Milliseconds; reading the rest of the run from each line took over ten seconds.)
  expect(performance.now() - t0).toBeLessThan(1_000);
});
