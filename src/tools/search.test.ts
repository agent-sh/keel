import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const said = (out: string, err: string, code: number, o: object = {}) => ctx({ ...o, wrapSpawn: (argv: string[]) => argv.includes("-v") ? argv : [process.execPath, "-e", `process.stdout.write(${JSON.stringify(out)}); process.stderr.write(${JSON.stringify(err)}); process.exitCode = ${code}`] });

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
  expect(await run({ exclude_pattern: "(" })).toContain("refused the pattern of lines to exclude");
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

test.skipIf(!rgHere)("a search that matches most lines of a big file asks about the file once, gives its page and lets the loop go on", async () => {
  put("big/app.log", "hit\n".repeat(2_000_000));
  put("big/z.txt", "hit\n"); put("big/k.env", "hit\n".repeat(1000)); put("big/b.env", "hit\n");
  const asked: string[] = [];
  let gap = 0, at = performance.now();
  const beat = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - at); at = now; }, 5);
  try {
    const credential = (p: string) => { asked.push(p); return p.endsWith(".env") ? { what: "x" } : null; };
    const o = { path: join(root, "big"), mode: "content" as const };
    const lines = (await search(o, ctx({ credential }))).text.split("\n");
    expect(lines.slice(0, 250)).toEqual(Array.from({ length: 250 }, (_, i) => `big/app.log:${i + 1}:hit`));
    expect(lines.slice(250)).toEqual(["[1999751 more; continue with offset 250]", expect.stringContaining("Left out 2 files that hold credentials: big/b.env, big/k.env.")]);
    expect(asked.sort()).toEqual(["app.log", "b.env", "k.env", "z.txt"].map((f) => join(root, "big", f)));
    expect((await search({ ...o, offset: 1_999_999 })).text).toBe("big/app.log:2000000:hit\nbig/b.env:1:hit\n" + Array.from({ length: 248 }, (_, i) => `big/k.env:${i + 1}:hit`).join("\n") + "\n[753 more; continue with offset 2000249]");
    expect((await search({ ...o, mode: "count" }, ctx({ credential }))).text).toStartWith("big/app.log:2000000\nbig/z.txt:1\nTotal: 2000001 matches in 2 files");
    expect((await search({ ...o, path: join(root, "big/app.log"), headLimit: 1 })).text).toBe("1:hit\n[1999999 more; continue with offset 1]");
  } finally { clearInterval(beat); }
  // (About 20 ms alone, and a second when the whole output was gone through at the end.)
  expect(gap).toBeLessThan(400);
}, 30_000);

test.skipIf(!rgHere)("a glob with folders in it is read from the searched folder, as Glob reads it", async () => {
  put("mono/pkg/app/src/x.ts", "hit\n"); put("mono/pkg/app/lib/y.ts", "hit\n");
  const at = join(root, "mono/pkg/app");
  expect((await search({ path: at, glob: "src/**/*.ts" })).text).toBe("mono/pkg/app/src/x.ts");
  const said = await geminiTools.find((t) => t.name === "grep_search")!.run({ pattern: "hit", dir_path: "mono/pkg/app", include_pattern: "src/**" }, ctx());
  expect(said.content).toBe("mono/pkg/app/src/x.ts:1:hit");
  // The session's own folder, reached through a link.
  symlinkSync(at, join(root, "linked"));
  expect((await search({ path: undefined, glob: "src/**/*.ts" }, ctx({ cwd: join(root, "linked") }))).text).toBe("src/x.ts");
});

test.skipIf(!rgHere)("a glob narrows a search and brings in no ignored file and nothing of .git", async () => {
  const repo = join(root, "ignoring");
  for (const p of [".git/z", "x.ts", "gen.ts", "node_modules/dep/y.ts", "pkg/a.ts", "pkg/node_modules/dep/y.ts", ".env.sample"]) put(`ignoring/${p}`, "hit\n");
  put("ignoring/.gitignore", "node_modules\ngen.ts\n");
  const of = async (o: Partial<RgOpts>) => { const r = await search({ path: repo, ...o }, ctx({ cwd: repo })); return r.text.split("\n"); };
  const one = (p: string) => `[1 file that matches is not shown, because an ignore file leaves it out: ${p}. Name one as the path to search it.]`;
  expect(await of({ glob: "**/*.ts" })).toEqual(["pkg/a.ts", "x.ts", one("gen.ts")]);
  expect(await of({ glob: "*.ts" })).toEqual(["pkg/a.ts", "x.ts", one("gen.ts")]);
  expect(await of({ glob: "pkg/**" })).toEqual(["pkg/a.ts", one("pkg/node_modules/dep/y.ts")]);
  expect(await of({ glob: "**/*" })).toEqual([".env.sample", "pkg/a.ts", "x.ts", "[3 files that match are not shown, because ignore files leave them out: gen.ts, node_modules/dep/y.ts, pkg/node_modules/dep/y.ts. Name one as the path to search it.]"]);
  expect(await of({ glob: "*.ts,!pkg/**" })).toEqual(["x.ts", one("gen.ts")]);
  expect(await of({ glob: "**/*.ts", mode: "count" })).toEqual(["pkg/a.ts:1", "x.ts:1", "Total: 2 matches in 2 files", one("gen.ts")]);
  // What the call asks for by itself is searched: ignored files with noIgnore, a folder named as the path.
  expect(await of({ glob: "**/*", noIgnore: true })).toEqual([".env.sample", "gen.ts", "node_modules/dep/y.ts", "pkg/a.ts", "pkg/node_modules/dep/y.ts", "x.ts"]);
  expect(await of({ path: join(repo, "node_modules/dep"), glob: "*.ts" })).toEqual(["node_modules/dep/y.ts"]);
});

test.skipIf(!rgHere)("a log with a NUL byte some way in is counted whole, and a search says it was read only up to the byte", async () => {
  const lines = Array.from({ length: 30_000 }, (_, i) => (i % 10_000 === 5 ? "hit" : `line ${i} filler filler`));
  lines[12_000] = "cut\0short";
  put("nul/big.log", lines.join("\n") + "\n"); put("nul/k.env", lines.join("\n") + "\n"); put("nul/a", "hit\n");
  const c = () => ctx({ credential: (p: string) => (p.endsWith(".env") ? { what: "x" } : null) });
  const path = join(root, "nul");
  const text = (await search({ path, mode: "content" }, c())).text;
  expect(text).toStartWith("nul/a:1:hit\nnul/big.log:6:hit\nnul/big.log:10006:hit\n[1 file has a NUL byte and was searched only up to it, so matches after it are missing: nul/big.log. ");
  expect((await search({ path, mode: "count" }, c())).text).toStartWith("nul/a:1\nnul/big.log:3\nTotal: 4 matches in 2 files");
});

test.skipIf(!rgHere)("grep_search's exclude_pattern takes any pattern without holding the loop, and says when it is not one", async () => {
  put("ex/a", `${"a".repeat(28)}!\n`.repeat(3) + "aa end\nkeep aa\n-v aa\n");
  const grep = geminiTools.find((t) => t.name === "grep_search")!;
  const run = (exclude_pattern: string) => grep.run({ pattern: "aa", dir_path: join(root, "ex"), exclude_pattern }, ctx());
  let gap = 0, at = performance.now();
  const beat = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - at); at = now; }, 5);
  try { expect(String((await run("(a+)+$")).content).split("\n")).toHaveLength(3 + 1); await Bun.sleep(10); } finally { clearInterval(beat); }
  expect(gap).toBeLessThan(400);
  expect((await run("!$|end")).content).toBe("ex/a:5:keep aa\nex/a:6:-v aa");
  expect((await run("-v")).content).not.toContain("-v");
  expect((await run("a")).content).toBe("No matches found.");
  const bad = await run("(");
  expect(bad.is_error).toBe(true);
  expect(bad.content).toContain("refused the pattern of lines to exclude");
});

test.skipIf(!rgHere)("a search whose glob names ignored files says that they match and are not shown", async () => {
  const repo = join(root, "logs");
  for (const p of ["app.log", "kept.txt"]) put(`logs/${p}`, "hit\n");
  for (let i = 0; i < 7; i++) put(`logs/many/${i}.out`, "hit\n");
  put("logs/quiet.log", "nothing\n");
  put("logs/.gitignore", "*.log\n*.out\n");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const of = async (o: Partial<RgOpts>) => (await search({ path: repo, ...o }, ctx({ cwd: repo }))).text;
  const note = "[1 file that matches is not shown, because an ignore file leaves it out: app.log. Name one as the path to search it.]";
  for (const glob of ["app.log", "*.log"]) {
    expect(await of({ glob })).toBe(`No matches found.\n${note}`);
    expect(await of({ glob, mode: "content" })).toBe(`No matches found.\n${note}`);
    expect(await of({ glob, mode: "count" })).toBe(`No matches. Total: 0\n${note}`);
  }
  expect(await of({ glob: "*.log,*.txt" })).toBe(`kept.txt\n${note}`);
  expect(await of({ glob: "*.out" })).toBe("No matches found.\n[7 files that match are not shown, because ignore files leave them out: many/0.out, many/1.out, many/2.out, many/3.out, many/4.out and 2 more. Name one as the path to search it.]");
  // Nothing to say: the ignored file holds no match, the call names it as the path, or it asks for ignored files.
  expect(await of({ glob: "quiet.log" })).toBe("No matches found.");
  expect(await of({ path: join(repo, "app.log"), mode: "content" })).toBe("1:hit");
  expect(await of({ glob: "*.log", noIgnore: true })).toBe("app.log");
  expect(await of({})).toBe("kept.txt");
});
