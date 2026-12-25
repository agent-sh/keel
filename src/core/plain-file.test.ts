// What the daemon writes in a session's spill folder, with a link standing in the place of the folder or of the file:
// nothing lands where the link leads.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fitToolImages } from "../engine/image-fit.ts";
import { saveBlob } from "../tools/blob.ts";
import { readFile } from "../tools/files.ts";
import { AskReaders, gather } from "../tools/readers.ts";
import type { ToolContext } from "../tools/types.ts";
import { fetchFor } from "../tools/web.ts";
import { KEPT, keptFolder, savePlain, writePlain } from "./plain-file.ts";

const root = mkdtempSync(join(tmpdir(), "keel-kept-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const theirs = join(root, "theirs"), spillDir = join(root, "spill");
mkdirSync(theirs);
mkdirSync(spillDir);
for (const name of KEPT) symlinkSync(theirs, join(spillDir, name));
const ctx: ToolContext = { sessionId: "t", cwd: root, signal: new AbortController().signal, spillDir, seen: new Map() };
const page = async () => ({ text: "x".repeat(200_000) });
const why = (p: Promise<unknown>) => p.then((r) => JSON.stringify(r), (e) => String(e));

test("nothing is written through a link in the place of a folder the daemon keeps", async () => {
  expect(await why(fetchFor("https://long.example/", "what?", { ...ctx, read: async () => ({ text: "", model: "r" }) } as never, page))).toContain("is not a folder");
  expect(await why(saveBlob(spillDir, "tool", new Uint8Array([1, 2, 3]), "application/octet-stream"))).toContain("is not a folder");
  expect(await why(gather({ urls: ["https://long.example/"] }, ctx, { fetch: page }))).toContain("is not a folder");
  // Many files not read for one reason: the list of them is a file.
  mkdirSync(join(root, "pictures"));
  for (let i = 0; i < 12; i++) writeFileSync(join(root, "pictures", `${i}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, i]));
  expect(await why(AskReaders.run({ question: "what?", paths: ["pictures"] }, { ...ctx, readMaterial: async () => { throw new Error("no reader is asked"); } } as never))).toContain("is not a folder");
  expect(await why(fitToolImages([{ type: "image", media_type: "image/png", data: "AAAA" }], spillDir))).toContain("not kept");
  expect(readdirSync(theirs)).toEqual([]);
});

test.skipIf(!Bun.which("pdfinfo") || !Bun.which("pdftoppm"))("the pages of a PDF are drawn in a folder of the call's own, gone after it", async () => {
  const pdf = join(root, "a.pdf");
  writeFileSync(pdf, "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>endobj\ntrailer<</Root 1 0 R>>\n");
  expect(await why(readFile(pdf, ctx, { pages: "1" }))).toContain("is not a folder");
  expect(readdirSync(theirs)).toEqual([]);
  const own = join(root, "own");
  const r = await readFile(pdf, { ...ctx, spillDir: own }, { pages: "1" });
  expect((r.content as { type: string }[]).map((b) => b.type)).toEqual(["text", "image"]);
  expect(readdirSync(join(own, "pdf"))).toEqual([]);
});

test("a kept file is never written through a link of its name", async () => {
  const dir = keptFolder(join(root, "fresh"), "web"), mine = join(root, "mine");
  writeFileSync(mine, "OWNERS\n");
  symlinkSync(mine, join(dir, "a.md"));
  await expect(savePlain(join(dir, "a.md"), "x")).rejects.toThrow();
  expect(() => writePlain(join(dir, "a.md"), "x")).toThrow();
  expect(readFileSync(mine, "utf8")).toBe("OWNERS\n");
  await savePlain(join(dir, "b.md"), "long text");
  await savePlain(join(dir, "b.md"), "short");
  expect(readFileSync(join(dir, "b.md"), "utf8")).toBe("short");
});
