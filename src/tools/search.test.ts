import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ripgrep, type RgOpts } from "./files.ts";
import { geminiTools } from "./gemini.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "keel-search-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const rgHere = !!Bun.which("rg");
const put = (p: string, text: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); };
const ctx = (o: object = {}) => ({ cwd: root, sessionId: "s", signal: new AbortController().signal, seen: new Map(), spillDir: root, credential: () => null, ...o }) as any;
const search = (o: Partial<RgOpts>, c = ctx()) => ripgrep({ pattern: "hit", path: root, ...o }, c);
// A stand-in for rg's output and exit code, through the wrapper a sandbox uses.
const said = (out: string, err: string, code: number, o: object = {}) => ctx({ ...o, wrapSpawn: () => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(out)}); process.stderr.write(${JSON.stringify(err)}); process.exitCode = ${code}`] });

test.skipIf(!rgHere)("the pages of a search are the whole list, in path order", async () => {
  for (let i = 0; i < 400; i++) put(`many/d${i % 13}/f${i}.txt`, "hit\na\nb\nc\nhit\n");
  for (const mode of ["files_with_matches", "count", "content"] as const) {
    const o = { path: join(root, "many"), mode, context: mode === "content" ? 1 : undefined };
    const whole = (await search({ ...o, headLimit: 1e6 })).text.split("\n").filter((l) => !l.startsWith("Total:"));
    const pages: string[] = [];
    for (let offset = 0; offset < whole.length; offset += 97) pages.push(...(await search({ ...o, headLimit: 97, offset })).text.split("\n").filter((l) => !/^(\[|Total:)/.test(l)));
    expect(pages).toEqual(whole);
    const files = [...new Set(whole.filter((l) => l !== "--").map((l) => /^.*?\.txt/.exec(l)![0]))];
    expect(files).toEqual([...files].sort());
    expect(files.length).toBe(400);
    if (mode === "content") expect(whole.slice(0, 6).map((l) => l.replace(/^.*?\.txt/, ""))).toEqual([":1:hit", "-2-a", "--", "-4-c", ":5:hit", "--"]);
  }
});

test("a search keeps its matches when some paths could not be read", async () => {
  const err = `rg: ${root}/x/b: Permission denied (os error 13)\nrg: ${root}/x/.env: Permission denied (os error 13)\n`;
  const some = await search({}, said(`${root}/x/c\0${root}/x/a\0`, err, 2, { credential: (p: string) => (p.endsWith(".env") ? { what: "x" } : null) }));
  expect(some.error).toBeUndefined();
  expect(some.text).toStartWith("x/a\nx/c\n[1 path could not be read, so matches there are missing: x/b]");
  expect(some.text).toContain("Left out 1 file that holds credentials: x/.env");
  const none = await search({}, said("", err, 2));
  expect([none.error, none.text]).toEqual([undefined, "No matches found.\n[2 paths could not be read, so matches there are missing: x/.env, x/b]"]);
  expect((await search({ offset: 9 }, said(`${root}/x/a\0`, err, 2))).text).toContain("could not be read");
  // Nothing was searched: still an error.
  for (const [e, code] of [["rg: regex parse error:\n", 2], [`rg: ${root}: Permission denied (os error 13)\n`, 2], ["", 137]] as const) expect((await search({}, said("", e, code))).error).toBe(true);
  expect((await search({}, said(`${root}/x/a\0`, "", 137))).error).toBe(true);
  // The sandbox could not start ripgrep, and ends with 1 as "no match" does.
  expect((await search({}, said("", "bwrap: execvp rg: No such file or directory\n", 1))).error).toBe(true);
  // An error it does not know is told beside the paths, not hidden by them.
  expect((await search({}, said(`${root}/x/a\0`, `rg: ${root}/x/b: Permission denied (os error 13)\nrg: something else\n`, 2))).text).toBe("x/a\n[1 path could not be read, so matches there are missing: x/b]\n[ripgrep reported an error part-way, so matches may be missing.]");
  // A broken ignore file beside no match is not an empty answer.
  const ignore = `rg: ${root}/.ignore: line 1: error parsing glob '[': unclosed character class; missing ']'\n`;
  expect((await search({}, said("", ignore, 1))).text).toBe("No matches found.");
  // One above the searched folder makes the exit 2, and nothing went unread for it.
  expect(await search({}, said("", ignore, 2))).toEqual({ text: "No matches found." });
  expect(await search({}, said(`${root}/x/a\0`, ignore, 2))).toEqual({ text: "x/a" });
});

test("grep_search's exclude_pattern leaves out matches, before they are counted, and none of the search's own notes", async () => {
  const grep = geminiTools.find((t) => t.name === "grep_search")!;
  const run = async (o: object) => (await grep.run({ pattern: "hit", dir_path: root, ...o }, said(`${root}/x/a\0${"1:hit locked\n"}${root}/x/c\0${"2:hit\n"}`, `rg: ${root}/x/locked: Permission denied (os error 13)\n`, 2))).content;
  const note = "\n[1 path could not be read, so matches there are missing: x/locked]";
  expect(await run({ exclude_pattern: "locked", total_max_matches: 1 })).toBe(`x/c:2:hit${note}`);
  expect(await run({ exclude_pattern: "hit|locked" })).toBe(`No matches found.${note}`);
  expect(await run({ exclude_pattern: "(" })).toBe(`x/a:1:hit locked\nx/c:2:hit${note}`);
});

test("a search of one file without line numbers keeps blank lines, and says so when it found nothing else", async () => {
  put("blank", "a\n\n\nhit\n\n");
  const one = (out: string, o: Partial<RgOpts> = {}) => search({ path: join(root, "blank"), mode: "content", lineNumbers: false, ...o }, said(out, "", out ? 0 : 1));
  expect((await one("\n\n\n", { pattern: "^$" })).text).toBe("[3 matching lines, all blank]");
  expect((await one("\n", { pattern: "^$" })).text).toBe("[1 matching line blank]");
  expect((await one("\n\nhit\n\n", { context: 2 })).text).toBe("\n\nhit\n");
  expect((await one("")).text).toBe("No matches found.");
  // A page of no lines says nothing of what matched.
  for (const mode of ["content", "files_with_matches", "count"] as const) expect((await one("x:1\ny:1\n", { mode, headLimit: 0 })).text).toStartWith("\n[2 more; continue with offset 0]");
});

test.skipIf(!rgHere || process.getuid?.() === 0)("a real unreadable file", async () => {
  put("real/a", "hit\n"); put("real/b", "hit\n"); chmodSync(join(root, "real/b"), 0);
  try { expect((await search({ path: join(root, "real") })).text).toContain("[1 path could not be read, so matches there are missing: real/b]"); } finally { chmodSync(join(root, "real/b"), 0o600); }
});

test.skipIf(!rgHere)("grep_search's no_ignore reads ignored files but no credential, and max_matches_per_file limits each file", async () => {
  put("g/.ignore", "out\n.env\n"); put("g/a", "hit\nhit\n"); put("g/out", "hit\nhit\n"); put("g/.env", "hit\n");
  const grep = geminiTools.find((t) => t.name === "grep_search")!;
  const run = async (o: object) => (await grep.run({ pattern: "hit", dir_path: join(root, "g"), ...o }, ctx({ credential: (p: string) => (p.endsWith(".env") ? { what: "x" } : null) }))).content;
  for (const o of [{}, { no_ignore: "false" }]) expect(await run(o)).toBe("g/a:1:hit\ng/a:2:hit");
  const all = await run({ no_ignore: true, max_matches_per_file: 1 });
  expect(all).toStartWith("g/a:1:hit\ng/out:1:hit\n[Left out 1 file");
  // A number sent as text reads as the number: 0 is no limit.
  expect(await run({ max_matches_per_file: "0" })).toBe("g/a:1:hit\ng/a:2:hit");
});
