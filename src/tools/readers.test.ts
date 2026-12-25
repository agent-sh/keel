// The readers tool around a job: what it gathers before any reader runs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMaterial, type ReaderHost } from "../engine/readers.ts";
import type { ModelInfo } from "../providers/types.ts";
import { AskReaders, gather } from "./readers.ts";
import type { ToolContext } from "./types.ts";
import { htmlToText, plainFetch } from "./web.ts";
import { nameLocal } from "../../test/e2e/fixtures/local-names.ts";

const DIR = mkdtempSync(join(tmpdir(), "keel-readers-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const ctxOf = (signal = new AbortController().signal): ToolContext =>
  ({ sessionId: "t", cwd: DIR, signal, spillDir: join(DIR, "spill"), seen: new Map() });
const rows = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag} line ${i + 1} `.padEnd(99, "x")).join("\n") + "\n";
const size = (items: { text: string }[]) => items.reduce((n, m) => n + m.text.length, 0);

test("gathering stops at the job's budget before a file is read whole; the tail and every file after it are named", async () => {
  const dir = join(DIR, "files");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.txt"), rows(30, "a"));
  // 200 lines of text, then a megabyte no decoder takes: a whole read of this
  // file fails, a read that stops at the budget never reaches the tail.
  writeFileSync(join(dir, "big.txt"), Buffer.concat([Buffer.from(rows(200, "big")), Buffer.alloc(1_000_000, 0xff)]));
  writeFileSync(join(dir, "c.txt"), rows(30, "c"));
  writeFileSync(join(dir, "d.txt"), rows(30, "d"));
  const { items, skipped } = await gather({ paths: ["files/a.txt", "files/big.txt", "files/c.txt", "files/d.txt"] }, ctxOf(), { budget: 10_000 });
  expect(items.map((m) => m.source)).toEqual(["files/a.txt", "files/big.txt"]);
  expect(size(items)).toBeLessThanOrEqual(10_000);
  const big = items[1]!.text;
  expect(big.endsWith("x\n")).toBe(true);
  const kept = big.split("\n").length - 1;
  expect(kept).toBeGreaterThan(50);
  expect(skipped).toEqual([
    `files/big.txt after line ${kept} (past what one job reads, 10000 characters)`,
    "files/c.txt (past what one job reads, 10000 characters)",
    "files/d.txt (past what one job reads, 10000 characters)",
  ]);
});

// Local pages: each answer is held a moment, so fetches that run together overlap.
function pages() {
  const seen = { now: 0, most: 0, hits: [] as string[], sent: 0 };
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      seen.hits.push(path);
      seen.most = Math.max(seen.most, ++seen.now);
      await Bun.sleep(40);
      seen.now--;
      if (path !== "/huge") return new Response(rows(30, path), { headers: { "content-type": "text/plain" } });
      // 64 MB that exist only as far as the client reads them.
      let left = 1_000;
      const block = new TextEncoder().encode(rows(640, "huge"));
      return new Response(new ReadableStream({
        pull(c) { if (left-- <= 0) return c.close(); seen.sent += block.length; c.enqueue(block); },
      }), { headers: { "content-type": "text/plain" } });
    },
  });
  return { seen, server, url: (p: string) => `http://127.0.0.1:${server.port}${p}` };
}
// The tool's own fetch of a page. The guard keeps it off this machine, so the servers of these tests have a public
// name (test/e2e/fixtures/local-names.ts) for the tool to fetch.
const NAME = "pages.example.test";
let unname = () => {};
beforeAll(() => { unname = nameLocal(NAME); });
afterAll(() => unname());
const local = (url: string, o: any, signal?: AbortSignal) => plainFetch(new URL(url.replace("127.0.0.1", NAME)), o, signal);

test("pages share the job's budget and are fetched a few at a time; a page that is cut or never fetched is named", async () => {
  const { seen, server, url } = pages();
  try {
    const urls = [1, 2, 3, 4, 5, 6].map((i) => url(`/page-${i}`));
    const { items, skipped } = await gather({ urls }, ctxOf(), { budget: 8_000, atOnce: 2, fetch: local });
    expect(seen.most).toBe(2);
    expect(size(items)).toBeLessThanOrEqual(8_000);
    // In the order they were named, whichever came back first.
    expect(items.map((m) => m.label)).toEqual(urls.slice(0, items.length));
    expect(items.length).toBeGreaterThanOrEqual(2);
    // Every page is either read whole, or named: its tail, or the whole of it.
    expect(skipped.length).toBe(urls.length - 2);
    for (const u of urls.slice(2)) expect(skipped.filter((s) => s.startsWith(`${u} `) && s.includes("past what one job reads, 8000 characters")).length).toBe(1);
    expect(skipped.some((s) => /page-3 after line \d+ /.test(s))).toBe(true);
    // The pages past the budget were not fetched at all.
    expect(seen.hits).not.toContain("/page-5");
    expect(seen.hits).not.toContain("/page-6");

    // A file first: the pages get what it left.
    writeFileSync(join(DIR, "first.txt"), rows(50, "first"));
    const both = await gather({ paths: ["first.txt"], urls: [url("/page-1"), url("/page-2")] }, ctxOf(), { budget: 8_000, atOnce: 2, fetch: local });
    expect(size(both.items)).toBeLessThanOrEqual(8_000);
    expect(both.items[0]!.source).toBe("first.txt");
    expect(both.skipped.some((s) => s.includes("/page-2"))).toBe(true);

    // A body far past the budget is not downloaded whole.
    const huge = await gather({ urls: [url("/huge")] }, ctxOf(), { budget: 20_000, fetch: local });
    expect(size(huge.items)).toBeLessThanOrEqual(20_000);
    expect(huge.skipped).toEqual([expect.stringMatching(/\/huge after line \d+ \(past what one job reads, 20000 characters\)$/)]);
    expect(seen.sent).toBeLessThan(32_000_000);
  } finally {
    server.stop(true);
  }
});

test("a stop ends the gathering: nothing more is fetched", async () => {
  const ac = new AbortController();
  let calls = 0;
  const fetch = async () => { calls++; ac.abort(); return { text: rows(10, "p") }; };
  const urls = [1, 2, 3, 4].map((i) => `https://pages.example/${i}`);
  await expect(gather({ urls }, ctxOf(ac.signal), { budget: 50_000, atOnce: 1, fetch })).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toBe(1);

  let read = 0;
  const gone = new AbortController();
  gone.abort();
  writeFileSync(join(DIR, "late.txt"), rows(10, "late"));
  await expect(gather({ paths: ["late.txt"], urls }, ctxOf(gone.signal), { budget: 50_000, fetch: async () => { read++; return { text: "x" }; } })).rejects.toMatchObject({ name: "AbortError" });
  expect(read).toBe(0);
});

// A reader that reports long findings for every part and cannot compile them.
const model: ModelInfo = { id: "p:r", provider: "p", model: "r", name: "r", family: "claude", context: 400_000, output: 8_000, efforts: [], billing: "per_token", price: { input: 1, output: 5 } as any };
const noCompile: ReaderHost = {
  scratch: { dir: DIR },
  models: async () => [model], current: async () => model, capture: () => {},
  ask: async (_m, prompt) => {
    if (prompt.startsWith("Readers each")) throw new Error("throttled");
    const k = /part (\d+) of/.exec(prompt)![1];
    return { text: `"EVIDENCE-${k} is here" (logs/f${k}.log:7)\n${"More of the same finding. ".repeat(800)}`, usage: { input: 1000, output: 20, cache_read: 0, cache_write: 0 } };
  },
};

test("when the findings cannot be compiled the working model gets a bounded preview, the path of the saved findings and what the preview covers", async () => {
  const dir = join(DIR, "logs");
  mkdirSync(dir);
  for (let i = 1; i <= 3; i++) writeFileSync(join(dir, `f${i}.log`), rows(1_400, `f${i}`));
  const ctx = ctxOf();
  ctx.readMaterial = (items, q, _call, opts) => readMaterial(noCompile, items, q, ctx.signal, opts);
  const out = await AskReaders.run({ question: "where is the evidence?", paths: ["logs"] }, ctx);
  const text = out.content as string;
  const parts = (out.shown as any).readers.parts.length;
  expect(parts).toBeGreaterThan(3);
  // Far less than the findings (about 20,000 characters a part), all of which are in the file.
  expect(text.length).toBeLessThan(36_000);
  const path = /saved whole, in part order, to (\S+\.md)/.exec(text)?.[1];
  expect(path).toBeDefined();
  const saved = readFileSync(path!, "utf8");
  expect(saved.length).toBeGreaterThan(parts * 20_000);
  for (let k = 1; k <= parts; k++) {
    expect(text).toContain(`"EVIDENCE-${k} is here"`);
    expect(saved).toContain(`"EVIDENCE-${k} is here"`);
  }
  expect(text).toContain(`the start of the findings of ${parts} parts`);
  expect(text).toContain("could not be compiled");
  expect((out.shown as any).readers.compiled).toBe(false);
});

test("material is short when what would come back is: numbered lines and file headers count", async () => {
  // 1,900 one-character lines: 3,800 characters in the file, several times that once each line has its number.
  writeFileSync(join(DIR, "dots.txt"), "x\n".repeat(1_900));
  writeFileSync(join(DIR, "short.txt"), rows(20, "s"));
  let jobs = 0;
  const ctx = ctxOf();
  const reader: ReaderHost = { ...noCompile, ask: async () => ({ text: "Every line is an x (dots.txt:1).", usage: { input: 1000, output: 20, cache_read: 0, cache_write: 0 } }) };
  ctx.readMaterial = (items, q) => { jobs++; return readMaterial(reader, items, q, ctx.signal); };
  const long = await AskReaders.run({ question: "what is in it?", paths: ["dots.txt"] }, ctx);
  expect(jobs).toBe(1);
  expect((long.content as string).length).toBeLessThan(8_000);
  expect(long.content).toContain("Every line is an x");
  const short = await AskReaders.run({ question: "what is in it?", paths: ["short.txt"] }, ctx);
  expect(jobs).toBe(1);
  expect(short.content).toContain("20\ts line 20");
  expect(short.content).toContain("no reader was used");
});

// A docs page: about 420,000 characters of markup and scripts around 22,000 of text.
const paragraphs = Array.from({ length: 400 }, (_, i) => `<p>Paragraph ${i + 1} of the page says something useful here.</p>`).join("\n");
const docs = `<html><head><title>t</title><script>${"var a=1;".repeat(20_000)}</script></head><body>${paragraphs}<script>${"var b=2;".repeat(30_000)}</script></body></html>`;

test("a page of markup is charged for its text, not its markup: six fetched at once all come back whole", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(docs, { headers: { "content-type": "text/html" } }) });
  try {
    const url = (p: string) => `http://127.0.0.1:${server.port}${p}`;
    const one = await local(url("/one"), { spillDir: join(DIR, "spill"), whole: true });
    expect(one.text).toContain("Paragraph 400 of the page");
    expect(one.text.length).toBeLessThan(30_000);
    const six = await gather({ urls: [1, 2, 3, 4, 5, 6].map((i) => url(`/p${i}`)) }, ctxOf(), { budget: 700_000, atOnce: 6, fetch: local });
    expect(six.skipped).toEqual([]);
    expect(six.items.map((m) => m.text.length)).toEqual(Array(6).fill(one.text.length));
    expect(six.items.every((m) => m.text === one.text)).toBe(true);
    // One page whose markup alone is past the budget.
    const small = await gather({ urls: [url("/small")] }, ctxOf(), { budget: 100_000, fetch: local });
    expect(small.skipped).toEqual([]);
    expect(small.items[0]!.text).toBe(one.text);
  } finally {
    server.stop(true);
  }
});

test("pages are charged in the order named, whichever came back first, and a page that failed takes nothing", async () => {
  const page = (tag: string) => `<html><body>${Array.from({ length: 30 }, (_, i) => `<p>${`${tag} line ${i + 1} `.padEnd(92, "x")}</p>`).join("\n")}</body></html>`;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      await Bun.sleep(path === "/slow-1" ? 150 : 10);
      return new Response(page(path), { headers: { "content-type": "text/html" } });
    },
  });
  try {
    const urls = ["/slow-1", "/page-2", "/page-3"].map((p) => `http://127.0.0.1:${server.port}${p}`);
    const whole = (await local(urls[0]!, { spillDir: join(DIR, "spill"), whole: true })).text.length;
    const { items, skipped } = await gather({ urls }, ctxOf(), { budget: whole * 2 + 1_000, atOnce: 3, fetch: local });
    // The first two named are whole; the third, which came back before the first, is the one cut.
    expect(items.map((m) => [m.label, m.text.length >= whole - 1])).toEqual([[urls[0], true], [urls[1], true], [urls[2], false]]);
    expect(skipped).toEqual([expect.stringMatching(/\/page-3 after line \d+ \(past what one job reads/)]);

    // A fetch that fails gives back only what it took: nothing here, so the budget does not grow by its message.
    const bad = async (url: string, o: any, signal?: AbortSignal) => (url.endsWith("/bad") ? { text: "x".repeat(5_000), error: true } : local(url, o, signal));
    const after = await gather({ urls: [`http://127.0.0.1:${server.port}/bad`, urls[1]!, urls[2]!] }, ctxOf(), { budget: whole + 1_000, atOnce: 1, fetch: bad });
    expect(size(after.items)).toBeLessThanOrEqual(whole + 1_000);
    expect(after.skipped.length).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("sources past the budget are counted by folder with the list in a file, so the result stays short", async () => {
  const root = join(DIR, "tree");
  for (let d = 1; d <= 12; d++) {
    mkdirSync(join(root, `pkg-${String(d).padStart(2, "0")}`), { recursive: true });
    for (let f = 1; f <= 25; f++) writeFileSync(join(root, `pkg-${String(d).padStart(2, "0")}`, `file-${String(f).padStart(2, "0")}.txt`), rows(4, `p${d}f${f}`));
  }
  const ctx = ctxOf();
  ctx.readBudget = async () => 12_100;
  const reader: ReaderHost = { ...noCompile, ask: async () => ({ text: "Nothing stands out (tree/pkg-01/file-01.txt:1).", usage: { input: 1000, output: 20, cache_read: 0, cache_write: 0 } }) };
  ctx.readMaterial = (items, q) => readMaterial(reader, items, q, ctx.signal);
  const out = await AskReaders.run({ question: "what stands out?", paths: ["tree"] }, ctx);
  const text = out.content as string;
  const shown = (out.shown as any).readers;
  const left = 300 - shown.sources;
  expect(left).toBeGreaterThan(250);
  expect(text.split("\n").length).toBeLessThan(20);
  expect(text.length).toBeLessThan(3_000);
  expect(shown.unread.length).toBeLessThan(5);
  // The source the budget cut is named; the rest are counted, and all of them are in the file the note names.
  expect(text).toMatch(/tree\/pkg-\d+\/file-\d+\.txt after line \d+ \(past what one job reads, 12100 characters\)/);
  const m = /(\d+) sources \(past what one job reads, 12100 characters\): 25 in tree\/pkg-\d+\/.* All of them are listed in (\S+\.txt)/.exec(text);
  expect(Number(m?.[1])).toBe(left);
  const listed = readFileSync(m![2]!, "utf8").trim().split("\n");
  expect(listed.length).toBe(left);
  expect(listed.at(-1)).toBe("tree/pkg-12/file-25.txt");
});

test("a whole page keeps the text after a self-closed svg or script; only a cut page drops an open tail", () => {
  const page = '<p>before</p><svg width="1" height="1"/><p>after the mark</p><script src="/a.js"/><p>and the end</p>';
  expect(htmlToText(page)).toContain("after the mark");
  expect(htmlToText(page)).toContain("and the end");
  // Cut inside a script: the open tail is markup, not text.
  expect(htmlToText("<p>kept</p><script>var a = 1; var b =", true)).toBe("kept");
  expect(htmlToText('<p>kept</p><a href="/long', true)).toBe("kept");
});

// What the note says about what was not read, for the reasons a page or a part
// can be left out: each names the bound that applied, shortly.
test("a page cut by the markup bound names that bound; one the budget never reached is named, not kept as a status line", async () => {
  // A page of markup longer than the bound on one page's markup, under a budget far larger than its text.
  const para = `<p>${"word ".repeat(40)}</p>\n`;
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      if (new URL(req.url).pathname === "/plain") return new Response(rows(30, "plain"), { headers: { "content-type": "text/plain" } });
      let sent = 0;
      const block = new TextEncoder().encode(para.repeat(5_000));
      return new Response(new ReadableStream({ pull(c) { if (sent > 12 * 1024 * 1024) return c.close(); sent += block.length; c.enqueue(block); } }), { headers: { "content-type": "text/html" } });
    },
  });
  const url = (p: string) => `http://127.0.0.1:${server.port}${p}`;
  try {
    const big = await gather({ urls: [url("/markup")] }, ctxOf(), { budget: 50_000_000, fetch: local });
    expect(big.items).toHaveLength(1);
    expect(big.skipped).toEqual([expect.stringMatching(/\/markup after line \d+ \(past the 10 MB of markup read for one page\)$/)]);
    // The budget cuts the same page first: then the budget is the reason.
    const tight = await gather({ urls: [url("/markup")] }, ctxOf(), { budget: 20_000, fetch: local });
    expect(tight.skipped).toEqual([expect.stringMatching(/\/markup after line \d+ \(past what one job reads, 20000 characters\)$/)]);
    // A text page fetched when another took the last of the budget: no item of ten characters, the page is named.
    const spent: typeof local = async (u, o, signal) => { if (u.endsWith("/plain")) o.budget.left = 0; return local(u, o, signal); };
    const none = await gather({ urls: [url("/plain")] }, ctxOf(), { budget: 5_000, fetch: spent });
    expect(none.items).toEqual([]);
    expect(none.skipped).toEqual([`${url("/plain")} (past what one job reads, 5000 characters)`]);
  } finally {
    server.stop(true);
  }
});

test("failed parts of many files are named shortly, the card's count is of sources, and the list file is concealed and its call's own", async () => {
  const { setConcealer } = await import("../core/conceal.ts");
  const root = join(DIR, "many");
  for (let d = 1; d <= 6; d++) {
    mkdirSync(join(root, `dir-${d}`), { recursive: true });
    for (let f = 1; f <= 40; f++) writeFileSync(join(root, `dir-${d}`, `hunter2-${String(f).padStart(2, "0")}.txt`), rows(12, `d${d}f${f}`));
  }
  const ctx = ctxOf();
  ctx.callId = "toolu_call/one";
  ctx.readBudget = async () => 120_000;
  // Every reader fails on every part.
  const failing: ReaderHost = { ...noCompile, ask: async () => { throw new Error("throttled"); } };
  ctx.readMaterial = (items, q) => readMaterial(failing, items, q, ctx.signal);
  setConcealer({ text: (s: string) => s.replaceAll("hunter2", "[secret]"), pairs: () => [] } as any);
  try {
    const out = await AskReaders.run({ question: "what stands out?", paths: ["many"] }, ctx);
    const text = out.content as string;
    const shown = (out.shown as any).readers;
    // A failed part names its first and last source and how many it holds.
    const failed = (shown.unread as string[]).filter((l) => l.includes("every reader failed"));
    expect(failed.length).toBeGreaterThan(0);
    for (const l of failed) expect(l).toMatch(/^many\/dir-\d\/\S+ to many\/dir-\d\/\S+, \d+ sources \(every reader failed; last: .*throttled\)$/);
    expect(failed.join("\n").length).toBeLessThan(failed.length * 200);
    // The card's count is of sources: the failed parts and every file past the budget, not the few lines that name them.
    const past = Number(/(\d+) sources \(past what one job reads/.exec(text)![1]);
    expect(past).toBeGreaterThan(100);
    expect(shown.unread.length).toBeLessThan(12);
    const inFailed = failed.reduce((n, l) => n + Number(/, (\d+) sources \(/.exec(l)![1]), 0);
    const tails = (shown.unread as string[]).filter((l) => / after line \d+ \(past/.test(l)).length;
    expect(shown.unread_sources).toBe(past + inFailed + tails); // every file past the budget, one it cut, and those of the failed parts
    expect(inFailed).toBe(shown.sources);
    expect(past).toBe(240 - shown.sources);
    // The list file: this call's, and without the secret the names held.
    const path = /All of them are listed in (\S+\.txt)/.exec(text)![1]!;
    expect(path).toContain("-toolu_call_one-not-read-");
    const listed = readFileSync(path, "utf8");
    expect(listed.trim().split("\n")).toHaveLength(past);
    expect(listed).not.toContain("hunter2");
    expect(listed).toContain("[secret]-");
    // The same call again in the same millisecond, as another call: another file.
    const now = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const paths = [];
      for (const id of ["call-a", "call-b"]) {
        ctx.callId = id;
        paths.push(/All of them are listed in (\S+\.txt)/.exec((await AskReaders.run({ question: "what stands out?", paths: ["many"] }, ctx)).content as string)![1]);
      }
      expect(new Set(paths).size).toBe(2);
    } finally {
      Date.now = now;
    }
  } finally {
    setConcealer(undefined as any);
  }
});

test("a path with brackets in its name is that file or folder, not a pattern", async () => {
  for (const d of ["[id]", "i"]) { mkdirSync(join(DIR, "next/app", d), { recursive: true }); writeFileSync(join(DIR, "next/app", d, "page.tsx"), `page of ${d}\n`); }
  for (const p of ["next/app/[id]/page.tsx", "next/app/[id]"]) expect(await gather({ paths: [p] }, ctxOf(), { budget: 1_000 })).toMatchObject({ items: [{ source: "next/app/[id]/page.tsx", text: "page of [id]\n" }], skipped: [] });
  // A name that is not there is a pattern still.
  expect((await gather({ paths: ["next/app/[ij]/page.tsx"] }, ctxOf(), { budget: 1_000 })).items.map((m) => m.source)).toEqual(["next/app/i/page.tsx"]);
});

test("a folder that gives no file is named as not read, with the reason", async () => {
  const repo = join(DIR, "ignoring");
  for (const d of ["dist", "empty"]) mkdirSync(join(repo, d), { recursive: true });
  writeFileSync(join(repo, "dist/a.js"), "built\n"); writeFileSync(join(repo, "a.js"), "source\n"); writeFileSync(join(repo, ".gitignore"), "dist\n");
  const bare = mkdtempSync(join(tmpdir(), "keel-bare-"));
  try {
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    const { items, skipped } = await gather({ paths: ["ignoring/dist", "ignoring/empty", bare, "ignoring/a.js"] }, ctxOf(), { budget: 1_000 });
    expect(items.map((m) => m.source)).toEqual(["ignoring/a.js"]);
    expect(skipped).toEqual(["ignoring/dist (git ignores every file in it: name them, or a pattern)", "ignoring/empty (no files in it)", `${bare} (no files in it)`]);
    // As the reason says: a pattern reads them.
    expect((await gather({ paths: ["ignoring/dist/*"] }, ctxOf(), { budget: 1_000 })).items.map((m) => m.text)).toEqual(["built\n"]);
  } finally { rmSync(bare, { recursive: true, force: true }); }
});

test("the same reading of a page sent again asks a reader nothing: the answers kept for it are found", async () => {
  const kept = new Map<string, any>();
  let asked = 0;
  const reader: ReaderHost = {
    ...noCompile, kept: { get: (p, m) => kept.get(m + p), put: (p, m, a) => { kept.set(m + p, a); } },
    ask: async () => { asked++; return { text: "Nothing stands out.", usage: { input: 1000, output: 20, cache_read: 0, cache_write: 0 } }; },
  };
  let body = rows(3_000, "page");
  const read = async () => {
    const { items } = await gather({ urls: ["https://pages.example/long"] }, ctxOf(), { budget: 1_000_000, fetch: async () => ({ text: body }) });
    expect(readFileSync(items[0]!.source, "utf8")).toBe(body);
    await readMaterial(reader, items, "what stands out?", new AbortController().signal);
    return items[0]!.source;
  };
  const first = await read(), once = asked;
  expect(once).toBeGreaterThan(0);
  await Bun.sleep(5);
  expect(await read()).toBe(first);
  expect(asked).toBe(once);
  // A page that changed is another page, and the first one's file stays as it was.
  body = rows(3_000, "changed");
  expect(await read()).not.toBe(first);
  expect(asked).toBeGreaterThan(once);
  expect(readFileSync(first, "utf8")).toBe(rows(3_000, "page"));
});
