// What is wrong with a call's arguments that are not JSON, and where.
import { expect, test } from "bun:test";
import { callInput, jsonFault } from "./call-args.ts";

// [the text, the kind, the character it is at counting from 0, words of the reason]
const FAULTS: [string, string, number, string][] = [
  ['{"command":"grep "x" a"}', "quote", 18, "expected `,` or `}` (is a `\"` inside a string not escaped?)"],
  ['{"a":"one\ntwo"}', "would-control", 9, "a raw line break inside a string, write it as `\\n`"],
  ['{"a":"one\ttwo"}', "would-control", 9, "a raw tab"],
  ['{"a":"\u0001"}', "would-control", 6, "`\\u0001`"],
  ['{"re":"\\d+"}', "would-escape", 7, "`\\d` is not a JSON escape"],
  ['{"re":"\\users"}', "would-escape", 7, "`\\u` needs four hex digits after it, or write a backslash as `\\\\`"],
  ['{"a":1,}', "would-comma", 6, "a comma with nothing after it before `}`"],
  ["[1,]", "would-comma", 2, "before `]`"],
  ['{"a":"x\ny \\d",}', "would-comma+control+escape", 7, "a raw line break"],
  // What a repair would have to guess.
  ["{\"a\":\"it\\'s\"}", "escape", 8, "`\\'` is not a JSON escape, drop the backslash, or write it as `\\\\` if the text has one"],
  ['{"a":"\\$HOME"}', "escape", 6, "`\\$` is not a JSON escape, drop the backslash, or"],
  ['{"a":"C:\\ub"}', "escape", 8, "`\\u` needs four hex digits after it"],
  ['{"a":"\\bfoo\\d"}', "escape", 11, "`\\d`"],
  ['{"a":"never ends', "cut", 5, "a string starts that never ends"],
  ['{"a":"x\\', "cut", 5, "never ends"],
  ['{"a":[1,2', "cut", 9, "the text ends before the JSON is closed"],
  ['{"a"', "cut", 4, "the text ends before"],
  ['{"a":1}{"b":2}', "extra", 7, "more text after the end"],
  ['```json\n{}\n```', "other", 0, "expected a value"],
  ["{a:1}", "other", 1, "a field name in double quotes"],
  ["{,}", "other", 1, "a field name"],
  ["[1,,]", "other", 3, "expected a value"],
  ['{"a" 1}', "other", 5, "expected `:`"],
  ['{"a":1 2}', "other", 7, "expected `,` or `}`"],
  ['{"a":True}', "other", 5, "expected a value"],
];

test("each fault is named by its kind, its place and its reason", () => {
  for (const [text, kind, at, why] of FAULTS) {
    const f = jsonFault(text);
    expect([text, f?.kind, f?.at]).toEqual([text, kind, at]);
    expect(f!.why).toContain(why);
  }
  // A guess is offered only where a string came before.
  expect(jsonFault('{"a":1 2}')!.why).not.toContain("not escaped");
});

test("arguments that are JSON are the input; nothing and null are an empty one; anything else is kept beside an empty one", () => {
  expect(callInput('{"a":[1,"\\n"]}')).toEqual({ input: { a: [1, "\n"] } });
  expect(callInput('"*** Begin Patch"')).toEqual({ input: "*** Begin Patch" });
  for (const none of ["", " \n", "null"]) expect(callInput(none)).toEqual({ input: {} });
  expect(callInput('{"a":1,}')).toEqual({ input: {}, json: { raw: '{"a":1,}', bad: "would-comma" } });
});

test("a fault is found exactly where the strict parser refuses", () => {
  // Seeded, so a failure is the same one again.
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff, (seed >> 8) % n);
  const BITS = ['"', '"', "\\", "{", "}", "[", "]", ",", ":", "\n", "\t", " ", "a", "n", "u00e9", "\\u", "d", "'", "1", "-", ".", "0", "e5", "true", "null", '"a":', '{"a":"', '"}', "\u{1f600}", "\u0002", "\u00a0"];
  let good = 0, bad = 0;
  for (let k = 0; k < 40_000; k++) {
    let text = "";
    for (let n = 1 + rnd(9); n > 0; n--) text += BITS[rnd(BITS.length)]!;
    let valid = true;
    try { JSON.parse(text); } catch { valid = false; }
    const f = jsonFault(text);
    if ((f === undefined) !== valid) throw new Error(`${JSON.stringify(text)}: strict says ${valid}, the scan ${JSON.stringify(f)}`);
    if (f && (f.at < 0 || f.at > text.length)) throw new Error(`${JSON.stringify(text)}: ${f.at}`);
    valid ? good++ : bad++;
  }
  expect(good).toBeGreaterThan(500);
  expect(bad).toBeGreaterThan(5_000);
});

test("a deep text does not overflow the scan", () => {
  expect(jsonFault("[".repeat(200_000))?.kind).toBe("cut");
});
