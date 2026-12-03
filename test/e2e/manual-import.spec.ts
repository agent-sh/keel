import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "./isolate.ts";
import { shoot } from "./shots.ts";

test("external sessions enter the list only when the owner imports a preview", async ({ page, request }, info) => {
  const listing = await (await request.get("/api/import/sessions?limit=1")).json();
  const store = listing.harnesses.find((h: any) => h.harness === "claude")?.store;
  test.skip(!store?.includes("keel-work"), "uses a scratch Claude Code store");
  expect((await request.patch("/api/settings", { data: { outside: { enabled: null } } })).ok()).toBe(true);
  const watches = await (await request.get("/api/outside")).json();
  expect(watches).toMatchObject({ enabled: false, watches: 0, tracked: 0 });
  const tag = randomUUID();
  const dir = join(store, `manual-${tag}`), cwd = info.outputPath(`manual-${tag}`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const sessions = async () => (await (await request.get("/api/sessions")).json()).sessions.filter((s: any) => s.workspace === cwd);
  try {
    for (const label of ["Selected", "Left outside"]) {
      const id = randomUUID();
      const line = { sessionId: id, uuid: randomUUID(), parentUuid: null, isSidechain: false, cwd, timestamp: new Date().toISOString(), type: "user", message: { role: "user", content: `${label} ${tag}` } };
      writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify(line) + "\n");
    }
    await page.goto("/settings/elsewhere");
    await expect(page.getByTestId("outside-enabled")).toHaveAttribute("aria-checked", "false");
    await page.getByRole("button", { name: "Import sessions…" }).click();
    await page.getByTestId("import-search").fill(tag);
    const rows = page.getByTestId("import-row");
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: "Selected" }).click();
    await expect(page.getByTestId("import-preview-owner").first()).toContainText("Selected");
    expect(await sessions()).toHaveLength(0);
    await shoot(page, "manual-session-import");
    await page.getByTestId("import-go").click();
    await expect(page).toHaveURL(/\/s\//);
    await expect.poll(sessions).toHaveLength(1);
    expect((await sessions())[0].id).toBe(new URL(page.url()).pathname.split("/").pop());
    expect((await (await request.get("/api/outside")).json()).watches).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
