import { expect, test } from "./isolate.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { boxTools, SCRIPTED, shoot } from "./shots.ts";

test("uploaded binary and UTF-16 files use their inline text size in a restored draft", async ({ page, request }) => {
  test.skip(!SCRIPTED, "needs a scripted session with a known window");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in" } })).json();
  const path = `/api/sessions/${session.id}`;
  const text = "Meeting notes\n".repeat(400);
  const info = await (await request.get(`${path}/context`)).json();
  expect((await request.patch(path, { data: { settings: { compact_at: 8000 } } })).ok()).toBe(true);
  await page.goto(`/s/${session.id}`);
  await page.getByTestId("attach-input").setInputFiles([
    { name: "sample.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(96_000) },
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("\ufeff" + text, "utf16le") },
  ]);
  await expect.poll(async () => (await (await request.get(`${path}/draft`)).json()).uploads?.length).toBe(2);
  // Simulate references kept by the preceding release. A reopened draft must
  // also work for the owner who attached these files before updating Keel.
  const { state_dir } = await (await request.get("/api/daemon")).json();
  const db = new DatabaseSync(join(state_dir, "keel.db"));
  try {
    db.prepare("UPDATE draft_uploads SET ref = json_remove(ref, '$.inline_text_bytes') WHERE session_id = ?").run(session.id);
  } finally {
    db.close();
  }
  await page.reload();
  await expect(page.getByTestId("attached-file")).toHaveCount(2);
  await (await boxTools(page)).getByTestId("context-meter").click();
  const preview = page.getByTestId("context-draft");
  await expect(preview).toBeVisible();
  await expect(preview).not.toContainText("reaches the compaction threshold");
  // Allow the framing of the two files while distinguishing decoded text from UTF-16 upload bytes.
  const title = await preview.locator("[title]").getAttribute("title");
  const estimatedBytes = Number(title!.split(": ")[1]!.replaceAll(",", "")) * info.bytes_per_token;
  expect(estimatedBytes).toBeGreaterThan(Buffer.byteLength(text));
  expect(estimatedBytes).toBeLessThan(Buffer.byteLength(text) + 1200);
  const saved = (await (await request.get(`${path}/draft`)).json()).uploads;
  expect(saved.map((entry: { file: { inline_text_bytes: number } }) => entry.file.inline_text_bytes)).toEqual([0, Buffer.byteLength(text)]);
  const originalFile = { ...saved[0].file };
  delete originalFile.inline_text_bytes;
  expect((await request.put(`${path}/draft/files/${saved[0].id}`, { data: originalFile })).ok()).toBe(true);
  await shoot(page, "context-uploaded-files");
});

test("inspect an unsent draft against the session's compaction threshold", async ({ page, request }) => {
  test.skip(!SCRIPTED, "needs a scripted session with a known window");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in" } })).json();
  const path = `/api/sessions/${session.id}`;
  try {
    const info = await (await request.get(`${path}/context`)).json();
    const draft = "Résumé 画像 ".repeat(1250).trim();
    const added = Math.ceil(Buffer.byteLength(draft) / info.bytes_per_token);
    const threshold = info.context_used_tokens + added;
    expect((await request.patch(path, { data: { settings: { compact_at: threshold } } })).ok()).toBe(true);
    await page.goto(`/s/${session.id}`);
    const input = page.getByTestId("composer");
    const preview = page.getByTestId("context-draft");
    const open = async () => (await boxTools(page)).getByTestId("context-meter").click();
    await input.fill(draft);
    await open();
    await expect(preview.getByTitle(`Estimated draft size in tokens: ${added.toLocaleString()}`)).toContainText("tokens");
    await expect(preview).toContainText("reaches the compaction threshold");
    await shoot(page, "context-unsent-draft");

    await page.keyboard.press("Escape");
    // The full request still exceeds the threshold with its system prompt, while the
    // message estimate the engine tests is now just below it.
    expect(info.parts.total_tokens).toBeGreaterThan(info.context_used_tokens + 100);
    await input.fill(draft.slice(0, -50));
    await open();
    await expect(preview).toBeVisible();
    await expect(preview).not.toContainText("reaches the compaction threshold");
    await page.keyboard.press("Escape");
    await input.fill("");
    await open();
    await expect(page.getByTestId("context-parts")).toBeVisible();
    await expect(preview).toHaveCount(0);
    const { events } = await (await request.get(path)).json();
    expect(events.filter((e: { kind: string }) => e.kind === "user" || e.kind === "turn_start")).toEqual([]);
  } finally {
    await request.delete(path);
  }
});
