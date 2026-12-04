import { expect, test } from "bun:test";
import { finishedLength, mend } from "./mdstream.ts";

test("mend closes what a half-written block left open", () => {
  expect(mend("This is **bold")).toBe("This is **bold**");
  expect(mend("This is **")).toBe("This is ");
  expect(mend("Run `bun te")).toBe("Run `bun te`");
  expect(mend("See [the spec](https://spec.common")).toBe("See the spec");
  expect(mend("See [the sp")).toBe("See the sp");
  expect(mend("Old ~~way")).toBe("Old ~~way~~");
  expect(mend("A `**` mark")).toBe("A `**` mark");
  expect(mend("Done **bold** and `code`.")).toBe("Done **bold** and `code`.");
  expect(mend("```ts\nconst a = `x")).toBe("```ts\nconst a = `x");
});

test("only blocks before the last one with text are finished", () => {
  const t = (type: string, raw: string) => ({ type, raw });
  expect(finishedLength([t("paragraph", "a\n"), t("space", "\n"), t("list", "- b\n")])).toEqual({ done: 3, count: 2 });
  expect(finishedLength([t("paragraph", "a\n"), t("space", "\n\n")])).toEqual({ done: 0, count: 0 });
  expect(finishedLength([])).toEqual({ done: 0, count: 0 });
});

test("streamed terminal styles and their written notation keep their brackets", () => {
  const reading = "\x1b[2;32mstable\x1b[0m";
  expect(mend(reading)).toBe(reading);
  for (const part of ["\x1b", "\x1b[", "\x1b[38;2;"]) expect(mend(`Reading ${part}`)).toBe("Reading ");
  expect(mend(`Reading ${reading}. See [the spec`)).toBe(`Reading ${reading}. See the spec`);
  expect(mend("Try `\\x1b[32m` or `\\u001b[0m`.")).toBe("Try `\\x1b[32m` or `\\u001b[0m`.");
  expect(mend("```text\n\x1b[3")).toBe("```text\n\x1b[3");
});
