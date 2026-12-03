import { expect, test } from "./isolate.ts";
import { boxTools, SCRIPTED, shoot } from "./shots.ts";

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
