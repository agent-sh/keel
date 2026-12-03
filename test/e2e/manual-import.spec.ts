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

test("bulk import copies only the sessions checked in the current review", async ({ page, request }, info) => {
  const listing = await (await request.get("/api/import/sessions?limit=1")).json();
  const store = listing.harnesses.find((h: any) => h.harness === "claude")?.store;
  test.skip(!store?.includes("keel-work"), "uses a scratch Claude Code store");
  const dir = join(store, randomUUID()), cwd = info.outputPath("field-notes");
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const entries = ["Map the river", "Plan the crossing", "Plan the return"].map((title) => {
    const id = randomUUID(), path = join(dir, `${id}.jsonl`);
    const line = { sessionId: id, uuid: randomUUID(), parentUuid: null, isSidechain: false, cwd, timestamp: new Date().toISOString(), type: "user", message: { role: "user", content: title } };
    writeFileSync(path, JSON.stringify(line) + "\n");
    return { title, id, path };
  });
  const sessions = async () => (await (await request.get("/api/sessions")).json()).sessions.filter((s: any) => s.workspace === cwd);
  const batches: unknown[] = [];
  page.on("request", (r) => { if (new URL(r.url()).pathname === "/api/import/batch") batches.push(r.postDataJSON()); });
  const search = page.getByTestId("import-search"), start = page.getByTestId("import-all"), review = page.getByTestId("import-all-confirm");
  const open = page.getByRole("button", { name: "Import sessions…" });
  try {
    await page.goto("/settings/elsewhere");
    await open.click();
    await search.fill("Map the river");
    await start.click();
    await expect(review).toBeVisible();
    await search.fill("Plan the");
    await expect(page.getByTestId("import-row")).toHaveCount(2);
    await expect(review).toBeHidden();

    // Close the sheet while a genuine listing is in flight. Opening it again must require a fresh review.
    const pattern = /\/api\/import\/sessions\?.*\blimit=500\b/;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let fetched!: () => void;
    const ready = new Promise<void>((resolve) => { fetched = resolve; });
    let delivered!: () => void;
    const finished = new Promise<void>((resolve) => { delivered = resolve; });
    await page.route(pattern, async (route) => {
      try { const response = await route.fetch(); fetched(); await hold; await route.fulfill({ response }); }
      finally { delivered(); }
    });
    await start.click();
    await ready;
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await open.click();
    await expect(search).toBeVisible();
    release();
    await finished;
    await page.unroute(pattern);
    await expect(review).toBeHidden();
    await start.click();
    const crossing = review.getByRole("checkbox", { name: "Plan the crossing", exact: true });
    const back = review.getByRole("checkbox", { name: "Plan the return", exact: true });
    await expect(crossing).not.toBeChecked();
    await expect(back).not.toBeChecked();
    await review.getByRole("button", { name: "Select all", exact: true }).click();
    await back.uncheck();
    await crossing.uncheck();
    await expect(review.getByTestId("import-all-go")).toBeDisabled();
    await crossing.check();
    await expect(review.getByTestId("import-all-go")).toHaveText("Import 1 session");
    await shoot(page, "manual-bulk-review");
    expect(batches).toEqual([]);
    expect(await sessions()).toHaveLength(0);
    await review.getByTestId("import-all-go").click();
    await expect(page.getByTestId("import-total")).toHaveText("Imported 1");
    expect(batches).toEqual([{ items: [{ harness: "claude", id: entries[1]!.id, path: entries[1]!.path }] }]);
    expect(await sessions()).toHaveLength(1);
  } finally {
    for (const s of await sessions()) await request.delete(`/api/sessions/${s.id}`);
    rmSync(dir, { recursive: true, force: true });
  }
});
