import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test } from "./isolate.ts";
import { shoot } from "./shots.ts";
import { contrast } from "./text-contrast.ts";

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
    const picker = page.getByRole("button", { name: "Import sessions…" });
    await picker.click();
    await page.getByTestId("import-search").fill(tag);
    const rows = page.getByTestId("import-row");
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: "Selected" }).click();
    await expect(page.getByTestId("import-preview-owner").first()).toContainText("Selected");
    expect(await sessions()).toHaveLength(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("import-sheet")).toBeHidden();
    // The transcript search refreshes the list after the initial title search.
    // Let both populate the reopened picker before simulating a failed preview.
    await Promise.all([
      page.waitForResponse(r => {
        const url = new URL(r.url());
        return url.pathname === "/api/import/sessions" && url.searchParams.get("q") === tag && url.searchParams.has("inside");
      }),
      picker.click(),
    ]);
    await expect(page.getByTestId("import-inside")).toBeHidden();
    await expect(page.getByTestId("import-pick-hint")).toBeVisible();
    await expect(page.getByTestId("import-search")).toHaveValue(tag);
    const preview = "**/api/import/preview?**";
    await page.route(preview, route => route.fulfill({ status: 503, json: { error: "Store temporarily unavailable" } }));
    await rows.filter({ hasText: "Selected" }).click();
    const retry = page.getByRole("button", { name: "Retry preview" });
    await expect(retry).toBeVisible();
    await expect(page.getByTestId("import-go")).toBeDisabled();
    const error = page.getByRole("alert").filter({ hasText: "Store temporarily unavailable" });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => {
        document.documentElement.classList.add("theme-switch");
        document.documentElement.classList.toggle("dark", theme === "dark");
      }, theme);
      const ratios = await Promise.all([error, retry].map(label => label.evaluate(contrast)));
      console.log(`${theme} preview error and retry contrast: ${ratios.map(r => r.toFixed(2)).join(", ")}`);
      expect(Math.min(...ratios)).toBeGreaterThanOrEqual(7);
    }
    await shoot(page, "manual-session-preview-retry");
    await page.unroute(preview);
    await retry.focus();
    await retry.press("Enter");
    await expect(page.getByTestId("import-preview-owner").first()).toContainText("Selected");
    await expect(page.getByRole("heading", { name: new RegExp(`Selected ${tag}`) })).toBeFocused();
    await expect(retry).toBeHidden();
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

test("a confirmed import finishes in the background when the owner moves on", async ({ page, request }, info) => {
  const listing = await (await request.get("/api/import/sessions?limit=1")).json();
  const store = listing.harnesses.find((h: any) => h.harness === "claude")?.store;
  test.skip(!store?.includes("keel-work"), "uses a scratch Claude Code store");
  const tag = randomUUID(), dir = join(store, tag), cwd = info.outputPath(tag);
  mkdirSync(dir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const sessions = async () => (await (await request.get("/api/sessions")).json()).sessions.filter((s: any) => s.workspace === cwd);
  // The daemon gets the real request once. Only delivery of its reply is held.
  const delayReply = async (endpoint: string) => {
    let ready!: () => void, release!: () => void;
    const saved = new Promise<void>(resolve => { ready = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    await page.route(endpoint, async route => {
      const response = await route.fetch();
      ready();
      await hold;
      await route.fulfill({ response });
    }, { times: 1 });
    return { saved, release };
  };
  const sheet = page.getByTestId("import-sheet"), rows = sheet.getByTestId("import-row");
  const picker = page.getByRole("button", { name: "Import sessions…" });
  let release: (() => void) | undefined;
  try {
    for (const title of ["First", "Second"]) {
      const id = randomUUID();
      const record = { sessionId: id, uuid: randomUUID(), parentUuid: null, isSidechain: false, cwd, timestamp: new Date().toISOString(), type: "user", message: { role: "user", content: `${title} ${tag}` } };
      writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify(record) + "\n");
    }
    await page.goto("/settings/elsewhere");
    await picker.click();
    await sheet.getByTestId("import-search").fill(tag);
    await rows.filter({ hasText: "First" }).click();
    const first = await delayReply("**/api/import");
    release = first.release;
    await sheet.getByTestId("import-go").click();
    await first.saved;
    expect(await sessions()).toHaveLength(1);
    await rows.filter({ hasText: "Second" }).click();
    await expect(sheet.getByTestId("import-preview-owner")).toContainText("Second");
    release();
    await expect(rows).toHaveCount(1);
    await expect(sheet.getByTestId("import-preview-owner")).toContainText("Second");
    await expect(page).toHaveURL(/\/settings\/elsewhere$/);

    const [copy] = await sessions();
    const archive = await (await request.get(`/api/sessions/${copy.id}/export?format=jsonl`)).body();
    const file = await delayReply("**/api/sessions/import");
    release = file.release;
    await sheet.getByTestId("import-keel-file-input").setInputFiles({ name: "conversation.jsonl", mimeType: "application/x-ndjson", buffer: archive });
    await file.saved;
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await picker.click();
    await rows.filter({ hasText: "Second" }).click();
    release();
    const fileResult = sheet.getByTestId("import-keel-result");
    await expect(fileResult).toHaveAttribute("data-state", "done");
    await expect(fileResult.getByRole("status")).toContainText(`First ${tag}`);
    await expect(fileResult.getByTestId("import-keel-note")).toHaveCount(0);
    await expect(sheet.getByTestId("import-preview-owner")).toContainText("Second");
    await expect(page).toHaveURL(/\/settings\/elsewhere$/);
    await shoot(page, "import-finished-in-background");
    const copies = await sessions();
    expect(copies).toHaveLength(2);
    const archiveCopy = copies.find((s: { id: string }) => s.id !== copy.id);
    await fileResult.getByRole("button", { name: `Open imported session First ${tag}` }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${archiveCopy.id}$`));
  } finally {
    release?.();
    for (const s of await sessions()) await request.delete(`/api/sessions/${s.id}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import folders keep the project name visible and distinguish another account", async ({ page, request }) => {
  const listing = await (await request.get("/api/import/sessions?limit=1")).json();
  const store = listing.harnesses.find((h: any) => h.harness === "claude")?.store;
  test.skip(!store?.includes("keel-work"), "uses a scratch Claude Code store");
  const { home } = await (await request.get("/api/bootstrap")).json();
  const tag = `survey-${randomUUID().slice(0, 8)}`;
  const dir = join(store, tag);
  const folders = [
    { name: "Review the river survey", cwd: join(home, "Projects", "coastal-survey", "field-reports", "seasonal-monitoring", "water-quality-and-seasonal-changes", "river-notes") },
    { name: "Read the archived survey", cwd: `${home}-archive/river-notes` },
    { name: "Compare field notes", cwd: "/Users/Shared/field-notes" },
  ] as const;
  mkdirSync(dir, { recursive: true });
  try {
    for (const { name, cwd } of folders) {
      const id = randomUUID();
      const line = { sessionId: id, uuid: randomUUID(), parentUuid: null, isSidechain: false, cwd, timestamp: new Date().toISOString(), type: "user", message: { role: "user", content: `${name} ${tag}` } };
      writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify(line) + "\n");
    }
    await page.goto("/settings/elsewhere");
    await page.getByRole("button", { name: "Import sessions…" }).click();
    await page.getByTestId("import-search").fill(tag);
    const rows = page.getByTestId("import-row");
    await expect(rows).toHaveCount(3);
    const [local, neighbor, shared] = folders;
    const path = rows.getByTitle(local.cwd, { exact: true });
    await expect(path).toHaveText(`~${local.cwd.slice(home.length)}`);
    await expect(rows.getByTitle(neighbor.cwd)).toHaveText(neighbor.cwd);
    await expect(rows.getByTitle(shared.cwd)).toHaveText(shared.cwd);
    const parent = path.locator("span").first(), leaf = path.locator("span").last();
    expect(await parent.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(leaf).toHaveText("/river-notes");
    expect(await leaf.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await rows.filter({ hasText: `${local.name} ${tag}` }).click();
    const preview = page.getByTestId("import-preview");
    await expect(preview.getByTitle(local.cwd)).toContainText("~/Projects/");
    await expect(preview.getByTestId("import-preview-owner").first()).toBeVisible();
    await shoot(page, "manual-import-folder-paths");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("import-back")).toBeVisible();
    expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.getByTestId("import-back").click();
    await expect(path).toBeVisible();
    expect(await path.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
