import { expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeTools } from "./claude.ts";
import { applyEdit, changing, editFile, fileId, GLOB_SCAN_MAX, globFiles, hold, lineRange, readFile, writeFile, writeHeld } from "./files.ts";
import { geminiTools } from "./gemini.ts";
import { gptTools } from "./gpt.ts";
import { grokTools } from "./grok.ts";
import { notFound, similar } from "./missing.ts";
import { gather } from "./readers.ts";

test("an edit whose lines differ only in trailing whitespace applies once", () => {
  const file = "a\n  b  \nc\n";
  const r = applyEdit(file, "  b\nc\n", "  B\nC\n");
  expect(r).toEqual({ text: "a\n  B\nC\n", count: 1, note: "matched ignoring trailing whitespace" });
  expect("error" in applyEdit("x  \ny\nx \ny\n", "x\ny\n", "z\n")).toBe(true);   // two loose places: refused
});

test("a missed edit names the closest lines and the first difference", () => {
  const file = ["one", "function f() {", "  return 1;", "}", "two"].join("\n");
  const r = applyEdit(file, "function f() {\n  return 2;\n}", "x") as { error: string };
  expect(r.error).toContain("lines 2-4");
  expect(r.error).toContain("1 of 3 lines differ");
  expect(r.error).toContain('file:       "  return 1;"');
  expect((applyEdit(file, "nothing like it", "x") as { error: string }).error).toContain("No part of the file is close");
});

test("a missing file suggests near names, a moved root and the nearest folder", () => {
  expect(similar(["voice.svelte.ts", "voice.ts", "other.ts"], "voice.test.ts").sort()).toEqual(["voice.svelte.ts", "voice.ts"]);
  expect(similar(["config.toml"], "confg.toml")).toEqual(["config.toml"]);
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "miss-"));
  mkdirSync(join(root, "repo/src"), { recursive: true });
  writeFileSync(join(root, "repo/src/a.ts"), "");
  expect(notFound(join(root, "src/a.ts"), join(root, "repo"))).toContain(join(root, "repo/src/a.ts"));
  const gone = notFound(join(root, "repo/wt-1/src/a.ts"), root);
  expect(gone).toContain(`The folder ${join(root, "repo/wt-1")} does not exist. The nearest folder that does is ${join(root, "repo")}.`);
});

test("an edit keeps the file's line ends and byte-order mark; a read decodes UTF-16 by its mark", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "enc-"));
  const ctx = { seen: new Map(), cwd: root } as any;
  const crlf = "one\r\nold\r\nthree\r\n";
  for (const repl of ["new\nextra", "new\r\nextra"]) {
    const p = join(root, "crlf.txt");
    writeFileSync(p, crlf);
    expect("ok" in (await editFile(p, "old", repl, false, ctx))).toBe(true);
    expect(readFileSync(p, "latin1")).toBe("one\r\nnew\r\nextra\r\nthree\r\n");
  }
  const bom = join(root, "bom.txt");
  writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\r\nold\r\n")]));
  await editFile(bom, "old", "new", false, ctx);
  expect([...readFileSync(bom)]).toEqual([0xef, 0xbb, 0xbf, ...Buffer.from("a\r\nnew\r\n")]);
  const plain = join(root, "plain.txt");
  writeFileSync(plain, "old\n");
  await editFile(plain, "old", "new", false, ctx);
  expect(readFileSync(plain, "latin1")).toBe("new\n");
  const line = "Status: מוכן 🌍";
  const le = join(root, "le.txt"), be = join(root, "be.txt");
  writeFileSync(le, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(line, "utf16le")]));
  writeFileSync(be, Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(line, "utf16le").swap16()]));
  for (const p of [le, be]) expect((await readFile(p, ctx, {})).content).toBe(`1\t${line}`);
  expect("error" in (await editFile(le, "Status", "State", false, ctx))).toBe(true); // not written as UTF-8
});

test("a straight-quote edit takes the exact match first and never guesses between curly ones", () => {
  expect(applyEdit('say "old"\nsay “old”\n', 'say "old"', 'say "new"')).toEqual({ text: 'say "new"\nsay “old”\n', count: 1 });
  expect((applyEdit("say “old”\nsay “old”\n", 'say "old"', 'say "new"') as { error: string }).error).toContain("matches 2 places (lines 1, 2)");
  expect((applyEdit("say “old”\nsay “old”\n", 'say "old"', 'say "new"', true) as { text: string }).text).toBe("say “new”\nsay “new”\n");
});

// Claude Code's allow_large: a read past one page and the whole-file limit,
// sized to the context the model has left.
test("a large read fills the room left in the context, not one page", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "large-"));
  const p = join(dir, "big.txt");
  writeFileSync(p, Array.from({ length: 20_000 }, (_, i) => `line ${i} ${"x".repeat(5)}`).join("\n"));
  const ctx: any = { cwd: dir, seen: new Map(), room: 200_000 };
  expect((await readFile(p, ctx)).error).toBe(true); // over 256 KB: refused whole
  const r = await readFile(p, ctx, { large: true });
  expect(r.partial).toBeFalsy();
  expect(String(r.content)).toContain("20000\tline 19999");
  expect((await readFile(p, { ...ctx, room: 20_000 }, { large: true })).error).toBe(true); // more than the room

  const small = join(dir, "small.txt");
  writeFileSync(small, Array.from({ length: 20 }, (_, i) => `line ${i} xxxxx`).join("\n"));
  for (const file of [small, p]) {
    const narrow = { ...ctx, room: 16, seen: new Map() }; // 48 characters, including numbers and separators
    const partial = await readFile(file, narrow, { large: true, offset: 10 });
    expect(partial.error).toBe(true);
    expect(partial.content).toContain("Try offset 10 and limit 2.");
    expect(narrow.seen.size).toBe(0);
    expect((await readFile(file, narrow, { large: true, offset: 10, limit: 2 })).content).toBe("10\tline 9 xxxxx\n11\tline 10 xxxxx");
    expect((await readFile(file, { ...ctx, room: 1 }, { large: true, limit: 1 })).content).toContain("Even the first row exceeds that budget.");
    expect((await readFile(file, narrow, { large: true, offset: 20, limit: 1 })).content).toBe("20\tline 19 xxxxx");
  }
  // The requested range can exceed a normal page if the session has room for all its rows.
  const long = await readFile(p, ctx, { large: true, offset: 101, limit: 8000 });
  expect(long.error).toBeFalsy();
  expect(String(long.content).length).toBeGreaterThan(100_000);
  expect(String(long.content)).toEndWith("8100\tline 8099 xxxxx");
});

test("a glob in a folder that is not there says where to look, and one stopped part-way says so", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "glob-"));
  mkdirSync(join(root, "crate/src"), { recursive: true });
  writeFileSync(join(root, "crate/src/lib.rs"), "");
  const ctx = { cwd: root } as any;
  for (const [tool, dir] of [[geminiTools.find((t) => t.name === "glob")!, "dir_path"], [claudeTools.find((t) => t.name === "Glob")!, "path"]] as const) {
    const gone = await tool.run({ pattern: "**/*.rs", [dir]: join(root, "crate/tests") }, ctx);
    expect(gone.is_error).toBe(true);
    expect(gone.content).toStartWith(`Directory does not exist: ${join(root, "crate/tests")}`);
    const file = await tool.run({ pattern: "**/*.rs", [dir]: join(root, "crate/src/lib.rs") }, ctx);
    expect(file.content).toBe(`${join(root, "crate/src/lib.rs")} is a file, not a directory. Search in ${join(root, "crate/src")}.`);
    const found = await tool.run({ pattern: "**/*.rs", [dir]: join(root, "crate") }, ctx);
    expect(found.is_error).toBeFalsy();
    expect(found.content).toContain(join(root, "crate/src/lib.rs"));
  }
  expect(notFound(join(root, "crate/srcs"), root, "Directory")).toContain(join(root, "crate/src"));
  mkdirSync(join(root, "crate/locked"));
  chmodSync(join(root, "crate/locked"), 0o000);
  const part = await globFiles("**/*.rs", join(root, "crate"), root);
  chmodSync(join(root, "crate/locked"), 0o755);
  if (process.getuid?.() !== 0) expect("stopped" in part && part.stopped).toContain("EACCES");
});

// A range of a file too large to read whole: the rows asked for, by the same
// 1-based offsets and in the file's encoding, without reading what lies after
// them (the bytes this process read say so) and with a scan that can be stopped.
test("a ranged read of a large file reads up to its page and no further, and can be stopped", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "range-"));
  const p = join(dir, "big.txt");
  const N = 400_000;
  writeFileSync(p, Array.from({ length: N }, (_, i) => `line ${i} ${"x".repeat(60)}`).join("\n") + "\n");
  const size = statSync(p).size;
  const ctx: any = { cwd: dir, seen: new Map(), signal: new AbortController().signal };
  // Bytes read by this process (Linux): what a read took from the disk.
  const rchar = () => (existsSync("/proc/self/io") ? Number(/rchar: (\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]) : 0);
  const reading = async <T>(f: () => Promise<T>) => { const before = rchar(); const r = await f(); return { r, read: rchar() - before }; };

  const head = await reading(() => readFile(p, ctx, { offset: 3, limit: 2 }));
  expect(head.r.content).toBe(`3\tline 2 ${"x".repeat(60)}\n4\tline 3 ${"x".repeat(60)}`);
  expect(head.read).toBeLessThan(1024 * 1024);
  expect((await lineRange(p, { offset: 3, limit: 2 })).bytes).toBeLessThanOrEqual(64 * 1024);
  // The default first page: cut by its size, it says where to go on without counting the file's lines.
  const page = await reading(() => readFile(p, ctx, { limit: 2000 }));
  expect(page.r.partial).toBe(true);
  expect(String(page.r.content)).toMatch(/\n\nPARTIAL view: lines 1-(\d+), ending \d+% into the file's [\d.]+ (KB|MB)\. Continue with offset \d+\.$/);
  expect(page.read).toBeLessThan(1024 * 1024);
  // A range in the middle reads up to it, not the half after it.
  const mid = await reading(() => readFile(p, ctx, { offset: N / 2 + 1, limit: 1 }));
  expect(mid.r.content).toBe(`${N / 2 + 1}\tline ${N / 2} ${"x".repeat(60)}`);
  if (mid.read) expect(mid.read).toBeLessThan(size * 0.6);
  // The file's end: its last lines whole, and an offset past it named with the line count.
  expect((await readFile(p, ctx, { offset: N - 1 })).content).toBe(`${N - 1}\tline ${N - 2} ${"x".repeat(60)}\n${N}\tline ${N - 1} ${"x".repeat(60)}`);
  expect((await readFile(p, ctx, { offset: N + 5, limit: 1 })).content).toBe(`${p} has ${N} lines; offset ${N + 5} is past the end.`);
  // Stopped on its way to a far offset: the scan ends there.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 0);
  const cut = await reading(() => readFile(p, { ...ctx, signal: stop.signal }, { offset: N, limit: 1 }));
  expect(cut.r).toEqual({ content: `The read of ${p} was stopped before it reached line ${N}.`, error: true });
  if (cut.read) expect(cut.read).toBeLessThan(size / 2);

  // UTF-16 by its mark, one very long line cut to what is shown, a last line with no line end.
  const wide = join(dir, "wide.txt");
  const rows = ["Status: מוכן 🌍", "y".repeat(300_000), "last"];
  writeFileSync(wide, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(rows.join("\n"), "utf16le")]));
  expect((await readFile(wide, ctx, { limit: 1 })).content).toBe(`1\t${rows[0]}`);
  expect((await readFile(wide, ctx, { offset: 2 })).content).toBe(`2\t${"y".repeat(2000)} [line cut at 2000 of 300000 chars]\n3\tlast`);
  const g = geminiTools.find((t) => t.name === "read_file")!;
  expect((await g.run({ file_path: p, start_line: 3, end_line: 4 }, ctx)).content).toBe(`line 2 ${"x".repeat(60)}\nline 3 ${"x".repeat(60)}`);
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

// More matches than a result shows is ordinary truncation. A scan that stopped
// at its ceiling is something else: it never examined every match, so the
// result says files may be missing and that newest first holds only among
// the ones examined. The two are told apart.
test("a glob that reaches the scan ceiling says the scan was cut, unlike one that only shows fewer", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "ceil-"));
  const ctx = { cwd: root } as any;
  const claude = claudeTools.find((t) => t.name === "Glob")!, gemini = geminiTools.find((t) => t.name === "glob")!;
  const cut = `The scan stopped after ${GLOB_SCAN_MAX} matches, before it had examined them all`;
  try {
    mkdirSync(join(root, "few"));
    for (let i = 0; i < 250; i++) writeFileSync(join(root, "few", `f${i}.log`), "");
    // Shown fewer than found, every match examined: the ordinary note, no warning.
    const few = await globFiles("**/*.log", join(root, "few"), root) as any;
    expect([few.files.length, few.truncated, few.ceiling]).toEqual([100, true, undefined]);
    const c = String((await claude.run({ pattern: "**/*.log", path: join(root, "few") }, ctx)).content);
    expect(c).toEndWith("(Results are truncated. Consider using a more specific path or pattern.)");
    const g = String((await gemini.run({ pattern: "**/*.log", dir_path: join(root, "few") }, ctx)).content);
    expect(g).toStartWith(`Found 200+ file(s) matching "**/*.log" within ${join(root, "few")}, sorted by modification time (newest first):`);
    for (const text of [c, g]) expect(text).not.toContain("The scan stopped");

    // One match more than the ceiling: the scan was cut.
    mkdirSync(join(root, "many"));
    for (let i = 0; i <= GLOB_SCAN_MAX; i++) writeFileSync(join(root, "many", `m${i}.log`), "");
    const many = await globFiles("**/*.log", join(root, "many"), root) as any;
    expect([many.files.length, many.truncated]).toEqual([100, true]);
    expect(many.ceiling).toStartWith(cut);
    const cm = String((await claude.run({ pattern: "**/*.log", path: join(root, "many") }, ctx)).content);
    expect(cm).toContain(`${cut}: files that match may be missing here, and newest first holds only among the ${GLOB_SCAN_MAX} examined.`);
    expect(cm).not.toContain("Results are truncated");
    const gm = String((await gemini.run({ pattern: "**/*.log", dir_path: join(root, "many") }, ctx)).content);
    expect(gm).toStartWith(`Found 200+ file(s) matching "**/*.log" within ${join(root, "many")}, newest first among the matches examined:`);
    expect(gm).toContain(cut);
    // Exactly the ceiling: every match was examined, nothing was cut.
    rmSync(join(root, "many", "m0.log"));
    expect((await globFiles("**/*.log", join(root, "many"), root) as any).ceiling).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("a glob from a folder named through a link lists its files under that name, and none past a link inside it", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "linked-")));
  mkdirSync(join(root, "data/src"), { recursive: true });
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "data/src/a.ts"), "");
  writeFileSync(join(root, "other/b.ts"), "");
  symlinkSync(join(root, "data"), join(root, "proj"));
  symlinkSync(join(root, "other"), join(root, "data/out"));
  const cwd = join(root, "proj"), ctx = { cwd, seen: new Map(), signal: new AbortController().signal } as any;
  const run = async (tools: any[], name: string, pattern: string) => (await tools.find((t) => t.name === name)!.run({ pattern }, ctx)).content;
  expect(await run(claudeTools, "Glob", "**/*.ts")).toBe(join(cwd, "src/a.ts"));
  expect(await run(geminiTools, "glob", "**/*.ts")).toContain(join(cwd, "src/a.ts"));
  expect(await run(claudeTools, "Glob", "out/*.ts")).toBe("No files found");
});

test("a notebook cell with two images gives no empty text block between them", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "nb-"));
  try {
    const p = join(root, "plots.ipynb");
    writeFileSync(p, JSON.stringify({ cells: [{ cell_type: "code", source: "plot()", outputs: [{ data: { "image/png": "iVBORw0KGgo=" } }, { data: { "image/png": "iVBORw0KGgo=" } }] }] }));
    const blocks = (await readFile(p, { seen: new Map(), cwd: root } as any, {})).content as any[];
    expect(blocks.map((b) => b.type)).toEqual(["text", "image", "image"]);
    expect(blocks.every((b) => b.type !== "text" || b.text)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A read is the same read whichever path takes it: a file under the
// whole-file limit is read whole and cut, one over it is read in chunks. A
// limit below zero and a start past the end are the cases the two answered
// differently.
test("a negative limit and a start past the end read the same for a small file and a large one", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "parity-"));
  const row = (i: number) => `line ${i} ${"x".repeat(60)}`;
  const make = (name: string, n: number) => { const p = join(dir, name); writeFileSync(p, Array.from({ length: n }, (_, i) => row(i + 1)).join("\n") + "\n"); return { p, n }; };
  const small = make("small.txt", 200), large = make("large.txt", 6_000);
  expect(statSync(small.p).size).toBeLessThan(256 * 1024);
  expect(statSync(large.p).size).toBeGreaterThan(256 * 1024);
  const ctx: any = { cwd: dir, seen: new Map(), signal: new AbortController().signal };
  const g = geminiTools.find((t) => t.name === "read_file")!;
  for (const { p, n } of [small, large]) {
    const read = async (o: { offset?: number; limit?: number }) => { const r = await readFile(p, ctx, o); return [r.content, r.error ?? false]; };
    // A limit below 1 is said, with what a limit is: not an empty result a model would read as an empty range.
    for (const [offset, limit] of [[5, -1], [n, -3], [n + 1, -1], [1, 0]]) {
      expect([p, await read({ offset, limit })]).toEqual([p, [`limit is the number of lines to read, 1 or more (it was ${limit}). Leave it out to read on from the offset.`, true]]);
    }
    // A start past the end is named with the line count.
    for (const limit of [undefined, 1]) expect([p, limit, await read({ offset: n + 1, limit })]).toEqual([p, limit, [`${p} has ${n} lines; offset ${n + 1} is past the end.`, true]]);
    // The last line is not past the end.
    expect([p, await read({ offset: n, limit: 1 })]).toEqual([p, [`${n}\t${row(n)}`, false]]);
    // The Gemini profile's read_file, by start and end line.
    const lines = async (input: Record<string, number>) => { const r = await g.run({ file_path: p, ...input }, ctx); return [r.content, r.is_error ?? false]; };
    expect([p, await lines({ start_line: n + 1 })]).toEqual([p, [`${p} has ${n} lines; line ${n + 1} is past the end.`, true]]);
    expect([p, await lines({ start_line: n + 4, end_line: n + 9 })]).toEqual([p, [`${p} has ${n} lines; line ${n + 4} is past the end.`, true]]);
    expect([p, await lines({ start_line: n, end_line: n + 9 })]).toEqual([p, [row(n), false]]);
    expect([p, await lines({ start_line: 9, end_line: 5 })]).toEqual([p, ["end_line 5 is before start_line 9: no line is in that range. Leave end_line out to read on from start_line.", true]]);
  }
  // Claude's Read takes a limit of 0 as not given (its default page); a negative one is refused with the reason.
  const Read = claudeTools.find((t) => t.name === "Read")!;
  expect((await Read.run({ file_path: small.p, offset: 199, limit: 0 }, ctx)).content).toBe(`199\t${row(199)}\n200\t${row(200)}`);
  expect(await Read.run({ file_path: small.p, limit: -1 }, ctx)).toMatchObject({ is_error: true, content: expect.stringContaining("limit is the number of lines to read, 1 or more (it was -1)") });
  // An empty file is empty to both tools, from any line asked for.
  const empty = join(dir, "empty.txt");
  writeFileSync(empty, "");
  expect([(await readFile(empty, ctx, { offset: 2 })).content, (await readFile(empty, ctx, { offset: 2 })).error ?? false]).toEqual([`${empty} exists but is empty.`, false]);
  for (const input of [{ start_line: 2 }, { start_line: 1, end_line: 3 }, {}]) {
    const r = await g.run({ file_path: empty, ...input }, ctx);
    expect([input, r.content, r.is_error ?? false]).toEqual([input, `${empty} exists but is empty.`, false]);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("a write is held to the names its file had at the check: a hard link made before the open or after it stops the write", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "links-"));
  try {
    const p = join(root, "notes.md");
    const judged = () => { writeFileSync(p, "before\n"); return { seen: new Map(), cwd: root, judged: [p], looked: { [p]: fileId(p) }, links: { [p]: 1 } } as any; };
    // One name at the check and at the write: written, the same file with its mode.
    let ctx = judged();
    chmodSync(p, 0o640);
    const ino = statSync(p).ino;
    expect(await writeFile(p, "after\n", ctx)).toBeUndefined();
    expect([readFileSync(p, "utf8"), statSync(p).ino, statSync(p).mode & 0o777]).toEqual(["after\n", ino, 0o640]);
    // A name made between the check and the open.
    ctx = judged();
    linkSync(p, join(root, "twin.txt"));
    expect(await writeFile(p, "after\n", ctx)).toContain("the number of names it has changed");
    expect(readFileSync(p, "utf8")).toBe("before\n");
    rmSync(join(root, "twin.txt"));
    // A name made between the open and the write: read on the descriptor the write goes through.
    ctx = judged();
    const h = await hold(p, ctx, "write");
    if ("refused" in h) throw new Error(h.refused);
    linkSync(p, join(root, "twin.txt"));
    try { expect(await writeHeld(h, "after\n")).toContain("the number of names it has changed"); } finally { h.close(); }
    expect(readFileSync(p, "utf8")).toBe("before\n");
    // A file the check saw with two names and that has one now is not the one judged either.
    ctx = { ...judged(), links: { [p]: 2 } };
    rmSync(join(root, "twin.txt"));
    expect(await writeFile(p, "after\n", ctx)).toContain("the number of names it has changed");
    // A new file is made with one name.
    const fresh = join(root, "new.md");
    expect(await writeFile(fresh, "x\n", { seen: new Map(), cwd: root, judged: [fresh], looked: { [fresh]: null }, links: { [fresh]: 0 } } as any)).toBeUndefined();
    expect(readFileSync(fresh, "utf8")).toBe("x\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a notebook's cells without ids are edited by place only as the notebook was read", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "cells-")));
  const p = join(root, "old.ipynb"), ctx = { seen: new Map(), cwd: root, signal: new AbortController().signal } as any;
  writeFileSync(p, JSON.stringify({ cells: ["c0", "c1", "c2", "c3"].map((s) => ({ cell_type: "markdown", metadata: {}, source: [s] })), nbformat: 4, nbformat_minor: 4 }));
  const cells = () => JSON.parse(readFileSync(p, "utf8")).cells.map((c: any) => c.source.join(""));
  const edit = (o: object, c = ctx) => claudeTools.find((t) => t.name === "NotebookEdit")!.run({ notebook_path: p, ...o }, c) as Promise<any>;
  const other = { ...ctx, seen: new Map() };
  await readFile(p, ctx); await readFile(p, other);
  expect((await edit({ cell_id: "cell-0", edit_mode: "delete" })).content).toContain("numbered anew");
  // The place it was shown at is another cell's now: for the session that moved it and for one that read it before.
  expect(await edit({ cell_id: "cell-2", new_source: "NEW" })).toMatchObject({ is_error: true, content: expect.stringContaining("Read ") });
  await Bun.sleep(5);
  expect(await edit({ cell_id: "cell-2", new_source: "NEW" }, other)).toMatchObject({ is_error: true, content: expect.stringContaining("changed since it was read") });
  expect(cells()).toEqual(["c1", "c2", "c3"]);
  await readFile(p, ctx);
  expect((await edit({ cell_id: "cell-1", new_source: "NEW" })).is_error).toBeUndefined();
  expect((await edit({ cell_id: "cell-0", new_source: "FIRST" })).is_error).toBeUndefined(); // a replace moves nothing
  expect((await edit({ cell_id: "cell-2", edit_mode: "delete" })).content).not.toContain("numbered anew"); // nothing after it
  expect(cells()).toEqual(["FIRST", "NEW"]);
});

test("changes of one file asked for together all land, whichever tool makes them", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "together-")));
  const signal = new AbortController().signal;
  // (Judged as the gate judges the calls of a reply: all of them before any has written.)
  const ctxFor = (p: string) => ({ seen: new Map([[p, statSync(p).mtimeMs]]), cwd: root, signal, judged: [p], looked: { [p]: fileId(p) } }) as any;
  const p = join(root, "list.txt"), names = ["one", "two", "three", "four"];
  const all = async (run: (name: string, ctx: any) => Promise<any>) => {
    writeFileSync(p, names.join("\n") + "\n");
    const ctx = ctxFor(p);
    for (const r of await Promise.all(names.map((n) => run(n, ctx)))) expect([r.is_error, r.content]).toEqual([undefined, expect.any(String)]);
    expect(readFileSync(p, "utf8")).toBe(names.join("\n").toUpperCase() + "\n");
  };
  const tool = (tools: any[], name: string) => tools.find((t) => t.name === name)!;
  await all((n, ctx) => tool(claudeTools, "Edit").run({ file_path: p, old_string: n, new_string: n.toUpperCase() }, ctx));
  await all((n, ctx) => tool(gptTools, "apply_patch").run({ input: `*** Begin Patch\n*** Update File: list.txt\n@@\n-${n}\n+${n.toUpperCase()}\n*** End Patch` }, ctx));

  const nb = join(root, "book.ipynb");
  writeFileSync(nb, JSON.stringify({ cells: names.map((n) => ({ id: n, cell_type: "markdown", metadata: {}, source: [n] })), nbformat: 4, nbformat_minor: 5 }));
  const ctx = ctxFor(nb);
  for (const r of await Promise.all(names.map((n) => tool(claudeTools, "NotebookEdit").run({ notebook_path: nb, cell_id: n, new_source: n.toUpperCase() }, ctx)))) expect(r.is_error).toBeUndefined();
  expect(JSON.parse(readFileSync(nb, "utf8")).cells.map((c: any) => c.source.join(""))).toEqual(names.map((n) => n.toUpperCase()));
});

test("a change that waits for another of its file is not made once its call is stopped", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "stopped-")));
  const p = join(root, "a.txt");
  writeFileSync(p, "one\ntwo\n");
  let release = () => {};
  const first = changing([p], undefined, () => new Promise<void>((r) => { release = r; }));
  const stop = new AbortController();
  const second = editFile(p, "two", "TWO", false, { seen: new Map(), cwd: root, signal: stop.signal } as any).then(() => "made", () => "not made");
  stop.abort();
  release();
  await first;
  expect(await second).toBe("not made");
  expect(readFileSync(p, "utf8")).toBe("one\ntwo\n");
});

test("a read that ends at the tool's own limit says that the file goes on; one that ends at a named limit does not", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "page-")));
  const ctx = { seen: new Map(), cwd: root, signal: new AbortController().signal } as any;
  const read = async (tools: typeof claudeTools, name: string, input: object) => String((await tools.find((t) => t.name === name)!.run(input, ctx)).content);
  const small = join(root, "small.md"), big = join(root, "big.md"), even = join(root, "even.md"), bigEven = join(root, "big-even.md");
  writeFileSync(small, Array.from({ length: 5000 }, (_, i) => `l${i}\n`).join(""));
  writeFileSync(big, Array.from({ length: 200_000 }, (_, i) => `l${i}\n`).join("")); // read as a range, in chunks
  writeFileSync(even, "x\n".repeat(2000));
  writeFileSync(bigEven, `${"x".repeat(150)}\n`.repeat(2000));
  expect(await read(claudeTools, "Read", { file_path: small })).toEndWith("2000\tl1999\n\nPARTIAL view: lines 1-2000 of 5000. Continue with offset 2001.");
  expect(await read(claudeTools, "Read", { file_path: big })).toMatch(/\n2000\tl1999\n\nPARTIAL view: lines 1-2000, .* Continue with offset 2001\.$/);
  for (const p of [small, big]) expect(await read(claudeTools, "Read", { file_path: p, limit: 2000 })).toEndWith("2000\tl1999");
  expect(await read(claudeTools, "Read", { file_path: even })).toEndWith("2000\tx");
  expect((await lineRange(bigEven, { limit: 2000, unasked: true, maxChars: 1e6 })).partial).toBe(false);
  expect(await read(grokTools, "read_file", { target_file: small })).toEndWith("PARTIAL view: lines 1-1000 of 5000. Continue with offset 1001.");
  expect(await read(grokTools, "read_file", { target_file: small, limit: 1000 })).not.toContain("PARTIAL");
  rmSync(root, { recursive: true });
});

test.skipIf(!Bun.which("pdftotext"))("the text of a long PDF is read on from the line its first page names", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "pdf-")));
  const ctx = { seen: new Map(), cwd: root, signal: new AbortController().signal } as any;
  const p = join(root, "dense.pdf"), PAGES = 10, LINES = 130;
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Count ${PAGES} /Kids [${Array.from({ length: PAGES }, (_, i) => `${4 + 2 * i} 0 R`).join(" ")}] >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>"];
  for (let i = 0; i < PAGES; i++) {
    const text = `BT /F1 4 Tf 5 TL 20 780 Td ${Array.from({ length: LINES }, (_, k) => `(row ${i * LINES + k + 1} ${"abcd ".repeat(24)}) Tj T*`).join("\n")} ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`, `<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => { const a = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return a; });
  writeFileSync(p, `${out}xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`);
  for (const [tools, name, path, key, more] of [[claudeTools, "Read", "file_path", "offset", {}], [grokTools, "read_file", "target_file", "offset", { format: "text" }], [geminiTools, "read_file", "file_path", "start_line", {}]] as const) {
    const read = async (o: object) => String((await tools.find((t) => t.name === name)!.run({ [path]: p, ...more, ...o }, ctx)).content);
    const rows = (s: string) => [...s.matchAll(/\brow (\d+) /g)].map((m) => Number(m[1]));
    const first = await read({});
    const next = Number(new RegExp(`Continue with ${key} (\\d+)\\.$`).exec(first)?.[1]);
    expect(next).toBeGreaterThan(1);
    const second = await read({ [key]: next });
    expect(rows(second)[0]).toBe(rows(first).at(-1)! + 1);
    expect(rows(second).at(-1)).toBe(PAGES * LINES);
    expect(await read({ [key]: 99_999 })).toContain("past the end");
  }
  rmSync(root, { recursive: true });
});

test("an edit of a file the session does not know whole leaves a write of the whole held", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "unseen-")));
  const ctx = { seen: new Map(), cwd: root, signal: new AbortController().signal } as any;
  const run = (name: string, input: object) => claudeTools.find((t) => t.name === name)!.run(input, ctx);
  const later = (p: string) => utimesSync(p, new Date(), new Date(Date.now() + 5000));
  // Changed by something else after the read.
  const p = join(root, "a.txt");
  writeFileSync(p, "one\ntwo\n");
  await run("Read", { file_path: p });
  writeFileSync(p, "one\ntwo\nadded outside\n"); later(p);
  expect((await run("Write", { file_path: p, content: "z" })).content).toContain("changed on disk since it was read");
  expect((await run("Edit", { file_path: p, old_string: "one", new_string: "1" })).is_error).toBeFalsy();
  expect((await run("Write", { file_path: p, content: "z" })).content).toContain("changed on disk since it was read");
  expect(readFileSync(p, "utf8")).toBe("1\ntwo\nadded outside\n");
  await run("Read", { file_path: p });
  await run("Edit", { file_path: p, old_string: "two", new_string: "2" });
  expect((await run("Write", { file_path: p, content: "z" })).is_error).toBeFalsy(); // known whole: an edit keeps it so
  // Never read.
  const u = join(root, "u.txt");
  writeFileSync(u, "start\nkeep\n");
  await run("Edit", { file_path: u, old_string: "start", new_string: "begin" });
  const held = await run("Write", { file_path: u, content: "z" });
  expect(held.content).toContain("was not read in this session");
  expect(held.content).toContain("begin\nkeep");
  // A notebook changed outside, edited by a cell's own id.
  const nb = join(root, "n.ipynb"), cell = (id: string) => ({ cell_type: "code", id, metadata: {}, source: ["1"], outputs: [], execution_count: null });
  writeFileSync(nb, JSON.stringify({ cells: [cell("a")] }));
  await run("Read", { file_path: nb });
  writeFileSync(nb, JSON.stringify({ cells: [cell("a"), cell("b")] })); later(nb);
  expect((await run("NotebookEdit", { notebook_path: nb, cell_id: "a", new_source: "2" })).is_error).toBeFalsy();
  expect((await run("Write", { file_path: nb, content: "{}" })).content).toContain("changed on disk since it was read");
  rmSync(root, { recursive: true });
});

test("a write that fails part-way leaves the file as it was", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "full-")));
  const old = "old line\n".repeat(700); // 6,300 bytes
  const code = `const { writeFile } = await import(${JSON.stringify(join(import.meta.dir, "files.ts"))});
    const ctx = { seen: new Map(), cwd: ${JSON.stringify(root)} };
    for (const p of ["a.txt", "new.txt"]) await writeFile(${JSON.stringify(root + "/")} + p, "new".repeat(20_000), ctx).then(() => console.log("written"), (e) => console.log(e.code));
    await writeFile(${JSON.stringify(join(root, "b.txt"))}, "short", ctx);`;
  writeFileSync(join(root, "a.txt"), old);
  writeFileSync(join(root, "b.txt"), old);
  // A limit on a file's size (8 KB) stands in for a full disk: the write puts down what fits and then fails.
  const r = Bun.spawnSync(["bash", "-c", `trap '' XFSZ; ulimit -f 8; exec "$0" -e "$1"`, process.execPath, code]);
  expect([r.stdout.toString(), r.stderr.toString()]).toEqual(["EFBIG\nEFBIG\n", ""]);
  expect(readFileSync(join(root, "a.txt"), "utf8")).toBe(old);
  expect(statSync(join(root, "new.txt")).size).toBe(0);
  expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("short");
  rmSync(root, { recursive: true });
});

test("a missed edit of many repeated lines is answered at once", () => {
  const file = "  0,\n".repeat(100_000), old = "  0,\n".repeat(3000);
  const t = performance.now();
  expect("error" in applyEdit(file, `${old}  1,\n`, "x")).toBe(true);
  expect("error" in applyEdit(file, `${old}  1,\n${old}`, "x")).toBe(true);
  expect(performance.now() - t).toBeLessThan(500); // it was seconds for each
});

test("a missed edit's hint counts repeated lines, and trailing whitespace is ignored where the text's start repeats", () => {
  const block = (n: number) => `if (a${n}) {\n  b();\n}\n`;
  const file = Array.from({ length: 5000 }, (_, i) => block(i)).join("");
  const want = Array.from({ length: 300 }, (_, i) => block(1000 + i)).join("").replace("a1200)", "zz)");
  expect((applyEdit(file, want, "x") as { error: string }).error).toContain("lines 3001-3901 of the file, where 2 of 901 lines differ");
  // `a a b` is found though an `a` more stands before it, and two that share lines are two.
  expect(applyEdit("a \na \na \nb \nc\n", "a\na\nb\n", "x\n")).toEqual({ text: "a \nx\nc\n", count: 1, note: "matched ignoring trailing whitespace" });
  expect("error" in applyEdit("a \nb \na \nb \na \n", "a\nb\na\n", "x\n")).toBe(true);
});

test("a glob whose pattern starts at a folder of its own lists that folder's files by their real paths", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "outward-")));
  mkdirSync(join(root, "proj/pkg/[id]"), { recursive: true });
  mkdirSync(join(root, "other/src"), { recursive: true });
  const page = join(root, "proj/pkg/[id]/page.tsx"), b = join(root, "other/src/b.ts"), top = join(root, "top.ts");
  for (const p of [page, b, top]) writeFileSync(p, "");
  const cwd = join(root, "proj"), ctx = { cwd, seen: new Map(), signal: new AbortController().signal } as any;
  for (const [tools, name, key] of [[claudeTools, "Glob", "path"], [geminiTools, "glob", "dir_path"]] as const) {
    const run = async (pattern: string, path?: string, judged?: string[]) => String((await tools.find((t) => t.name === name)!.run({ pattern, ...(path ? { [key]: path } : {}) }, { ...ctx, judged })).content);
    const only = async (p: string, ...a: Parameters<typeof run>) => expect((await run(...a)).split("\n").filter((l) => l.startsWith("/"))).toEqual([p]);
    await only(page, `${cwd}/pkg/**/*.tsx`);
    await only(page, `${cwd}/pkg/**/*.tsx`, join(root, "other"));
    await only(b, `${root}/oth*/src/*.ts`);
    await only(top, top);
    await only(top, "../*.ts");
    await only(b, "../../other/src/*.ts", join(cwd, "pkg"));
    // The folder the pattern starts at is one the call was judged for, or nothing is listed.
    await only(b, `${root}/other/**/*.ts`, undefined, [cwd, join(root, "other")]);
    expect(await run(`${root}/other/**/*.ts`, undefined, [cwd])).toContain("is not the file this call was checked for");
  }
  expect(((await globFiles("et*/hostname", "/", "/", 100, {})) as { files: string[] }).files).toEqual(existsSync("/etc/hostname") ? ["/etc/hostname"] : []);
  rmSync(root, { recursive: true });
});

test("a search by names leaves node_modules and .git out unless the call names them", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "deps-")));
  const put = (p: string) => { mkdirSync(join(root, p, ".."), { recursive: true }); writeFileSync(join(root, p), "text\n"); return join(root, p); };
  const src = put("src/a.d.ts"), dep = put("node_modules/p/i.d.ts"), deep = put("node_modules/p/node_modules/q/j.d.ts"), hook = put(".git/hooks/h.d.ts");
  const ctx = { cwd: root, spillDir: root, seen: new Map(), signal: new AbortController().signal, credential: () => null } as any;
  for (const [tools, name, key] of [[claudeTools, "Glob", "path"], [geminiTools, "glob", "dir_path"]] as const) {
    const run = async (pattern: string, path?: string) => String((await tools.find((t) => t.name === name)!.run({ pattern, ...(path ? { [key]: path } : {}) }, ctx)).content).split("\n").filter((l) => l.startsWith("/")).sort();
    expect(await run("**/*.ts")).toEqual([src]);
    expect(await run("**/*.d.ts", join(root, "node_modules/p"))).toEqual([dep]);
    expect(await run("node_modules/p/*.d.ts")).toEqual([dep]);
    expect(await run("node_modules/**/*.d.ts")).toEqual([dep, deep].sort());
    expect(await run(`${root}/node_modules/p/*.d.ts`)).toEqual([dep]);
    expect(await run("*.ts", join(root, ".git/hooks"))).toEqual([hook]);
  }
  const gathered = async (...paths: string[]) => (await gather({ paths }, ctx, { budget: 1e6 })).items.map((i) => i.source);
  expect(await gathered("node_modules/p/*.d.ts")).toEqual(["node_modules/p/i.d.ts"]);
  expect(await gathered("**/*.d.ts")).toEqual(["src/a.d.ts"]);
  expect(await gathered(join(root, "node_modules/p"))).toEqual(["node_modules/p/i.d.ts"]);
  rmSync(root, { recursive: true });
});
