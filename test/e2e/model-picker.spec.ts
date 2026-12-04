import { createServer } from "node:http";
import { expect, test, type APIRequestContext, type Locator } from "./isolate.ts";
import { boxTools, shoot } from "./shots.ts";
import { open as openPanes } from "./answering.ts";

// Feature: the model picker over hundreds of listed models. With no query it
// shows favorites, recent models and one folded group per provider (the
// default's provider first, then plan providers); a favorite pins a model on
// top, a hidden model or provider leaves the list and search still finds it.
test("model picker: favorites, hiding, folded groups, search", async ({ page, request }) => {
  // A second provider of the test's own, for a machine where only one lists models: an
  // endpoint that needs no key and takes its models from a section of the catalog.
  const OWN = "picker-e2e";
  const section = (await (await request.get("/api/providers/setup")).json()).hosted.find((t: any) => t.models > 0).catalog as string;
  expect((await request.put(`/api/providers/endpoints/${OWN}`, { data: { config: { label: "Picker e2e", base_url: "http://127.0.0.1:9/v1", auth: "none", catalog: section, listing: false } } })).ok()).toBe(true);
  try {
    const { models, default: def } = await (await request.get("/api/models")).json();
    expect(models.length).toBeGreaterThan(0);
    const defProvider = models.find((m: any) => m.id === def).provider;

    const other = models.find((m: any) => m.provider !== defProvider && !m.hidden && !m.unavailable);
    // A run that stopped half way may have left it pinned.
    await request.post("/api/providers/choices", { data: { unpin: [other.id], provider: other.provider, show: [other.model] } });
    const before = (await (await request.get("/api/providers")).json()).choices;

    await page.goto("/");
    const popup = page.getByTestId("model-popup");
    await page.getByTestId("model-picker").click();
    await expect(popup).toBeVisible();
    // The default's provider is the first provider group.
    const firstProvider = popup.locator('[data-testid="model-group"]:not([data-group="favorites"]):not([data-group="recent"])').first();
    await expect(firstProvider).toHaveAttribute("data-group", defProvider === "acp" ? /^agent:/ : defProvider);
    await shoot(page, "picker-01-default-view");

    // Pin one model of another provider: it shows under Favorites.
    await page.getByPlaceholder("Search models").fill(other.model);
    const row = popup.locator(`[data-testid="model-option"][data-model="${other.id}"]`).first();
    await row.hover();
    await Promise.all([page.waitForResponse("**/api/providers/choices"), row.getByTestId("pin-model").click()]);
    await page.getByPlaceholder("Search models").fill("");
    await expect(popup.locator('[data-group="favorites"]')).toContainText(other.name);

    // Hide it: it leaves the default view, search finds it under Hidden.
    const fav = popup.locator(`[data-group="favorites"] [data-model="${other.id}"]`);
    await fav.hover();
    await Promise.all([page.waitForResponse("**/api/providers/choices"), fav.getByTestId("hide-model").click()]);
    await expect(popup.locator(`[data-model="${other.id}"]`)).toHaveCount(0);
    await page.getByPlaceholder("Search models").fill(other.model);
    const hidden = popup.locator(`[data-group="hidden"] [data-model="${other.id}"]`);
    await expect(hidden).toBeVisible();
    await shoot(page, "picker-02-search-hidden");
    await hidden.hover();
    await Promise.all([page.waitForResponse("**/api/providers/choices"), hidden.getByTestId("show-model").click()]);
    await expect(popup.locator(`[data-group="hidden"] [data-model="${other.id}"]`)).toHaveCount(0);

    // A large provider is folded; Show all opens it.
    await page.getByPlaceholder("Search models").fill("");
    const big = popup.getByTestId("show-all").first();
    if (await big.count()) {
      const name = await big.evaluate((e) => e.closest<HTMLElement>("[data-group]")!.dataset.group);
      const group = popup.locator(`[data-testid="model-group"][data-group="${name}"]`);
      const shown = await group.getByTestId("model-option").count();
      await big.click();
      await expect.poll(() => group.getByTestId("model-option").count()).toBeGreaterThan(shown);
    }

    // Search is instant over every model: one keystroke narrows the list.
    const t0 = Date.now();
    await page.getByPlaceholder("Search models").fill(other.name);
    await expect(popup.locator(`[data-model="${other.id}"]`).first()).toBeVisible();
    expect(Date.now() - t0).toBeLessThan(1000);
    await page.keyboard.press("Escape");

    // Restore the owner's choices.
    await request.post("/api/providers/choices", { data: { unpin: [other.id], provider: other.provider, show: [other.model] } });
    const after = (await (await request.get("/api/providers")).json()).choices;
    expect(after.pinned ?? []).toEqual(before.pinned ?? []);
  } finally {
    await request.delete(`/api/providers/endpoints/${OWN}`);
  }
});

// The picker's words agree with what it shows and does: the count says what
// is offered or what matched, an exact route id finds that route first, the
// default's Hide is refused in place (pointer and keyboard), Recent follows
// the owner's picks, and a model hidden by both rules says so and offers
// both ways back. Runs on the scripted stand-ins.
test("model picker: counts, exact ids, the default, recent picks, two hide rules", async ({ page, request }) => {
  const { models, default: def } = await (await request.get("/api/models")).json();
  const ids = models.map((m: any) => m.id);
  test.skip(!ids.includes("scripted:stand-in-text"), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  test.skip(def.startsWith("scripted:"), "the default is a scripted model");
  await request.post("/api/providers/choices", { data: { show_provider: "scripted", provider: "scripted", show: ["stand-in-text"] } });
  const visible = (await (await request.get("/api/models")).json()).models.filter((m: any) => !m.hidden && !m.unavailable && !m.same_as).length;

  await page.goto("/");
  await page.evaluate(() => localStorage.removeItem("keel.recentModels"));
  await page.reload();
  const popup = page.getByTestId("model-popup");
  const search = page.getByPlaceholder("Search models");
  const count = page.getByTestId("model-count");
  await page.getByTestId("model-picker").click();
  await expect(count).toHaveText(`${visible} available`);
  await search.fill("zzzz-no-such-model");
  await expect(count).toHaveText("No matches");

  // The exact id a session's settings show: that route, first, alone in its group.
  await search.fill("scripted:stand-in");
  await expect(popup.locator('[data-group="exact"] [data-testid="model-option"]')).toHaveAttribute("data-model", "scripted:stand-in");
  await expect(count).toHaveText(/^\d+ matches$/);

  // The default: no Hide on its row, and Ctrl+H says why without asking the daemon.
  await search.fill(def);
  const defRow = popup.locator(`[data-group="exact"] [data-model="${def}"]`);
  await expect(defRow).toBeVisible();
  await expect(defRow.getByTestId("hide-model")).toHaveCount(0);
  let posted = 0;
  page.on("request", (r) => { if (r.url().includes("/api/providers/choices")) posted++; });
  await search.press("Control+h");
  await expect(page.getByTestId("picker-hint")).toHaveText("Choose another default before hiding this model.");
  expect(posted).toBe(0);

  // A pick goes to the front of Recent.
  await search.fill("Scripted backup");
  await page.getByRole("option", { name: /Scripted backup/ }).first().click();
  await expect(popup).toHaveCount(0);
  await page.getByTestId("model-picker").click();
  await expect(popup.locator('[data-group="recent"] [data-testid="model-option"]').first()).toHaveAttribute("data-model", "scripted:stand-in-backup");
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);

  // A refresh that reorders the listing under the highlight: Enter takes the
  // model that was highlighted, not the one that moved into its row. One that
  // left the listing is not replaced: Enter does nothing until a key moves.
  const reorder = (drop?: string) => page.route("**/api/models?refresh", async (route) => {
    const body = await (await route.fetch()).json();
    body.models = body.models.reverse().filter((m: any) => m.id !== drop);
    await route.fulfill({ json: body });
  });
  await page.getByTestId("model-picker").click();
  await search.fill("Scripted");
  await search.press("ArrowDown");
  await search.press("ArrowUp");
  const lit = popup.locator('[data-testid="model-option"][data-highlighted]');
  const was = await lit.getAttribute("data-model");
  await reorder();
  await Promise.all([page.waitForResponse("**/api/models?refresh"), page.getByTestId("refresh-models").click()]);
  await expect(lit).not.toHaveAttribute("data-model", was!);
  await expect(popup.locator("[data-held]")).toHaveAttribute("data-model", was!);
  await search.press("Enter");
  await expect(popup).toHaveCount(0);
  const wasName = models.find((m: any) => m.id === was).name;
  await expect(page.getByTestId("model-picker")).toContainText(wasName);
  await page.unroute("**/api/models?refresh");

  await page.getByTestId("model-picker").click();
  await search.fill("Scripted");
  const gone = await lit.getAttribute("data-model");
  await reorder(gone!);
  await Promise.all([page.waitForResponse("**/api/models?refresh"), page.getByTestId("refresh-models").click()]);
  await expect(page.getByTestId("picker-hint")).toContainText("left the listing");
  await expect(popup.locator("[data-held]")).toHaveCount(0);
  await search.press("Enter");
  await expect(popup).toBeVisible();
  await expect(page.getByTestId("model-picker")).toContainText(wasName);
  await search.press("ArrowDown");
  await expect(page.getByTestId("picker-hint")).toHaveCount(0);
  await page.unroute("**/api/models?refresh");
  await page.keyboard.press("Escape");
  await page.reload();

  // Hidden by itself and by its provider: the row says both; showing the
  // provider leaves it hidden, Show both brings it back.
  await request.post("/api/providers/choices", { data: { provider: "scripted", hide: ["stand-in-text"] } });
  await request.post("/api/providers/choices", { data: { hide_provider: "scripted" } });
  await page.reload();
  await page.getByTestId("model-picker").click();
  await search.fill("Scripted text only");
  const row = popup.locator('[data-group="hidden"] [data-model="scripted:stand-in-text"]');
  await expect(row.getByTestId("hidden-reason")).toHaveText("Provider and model hidden");
  await expect(count).toHaveText("1 hidden match");
  await shoot(page, "picker-03-hidden-both");
  await row.hover();
  await Promise.all([page.waitForResponse("**/api/providers/choices"), row.getByTestId("show-provider").click()]);
  await expect(row.getByTestId("hidden-reason")).toHaveText("Hidden");
  await expect(popup.locator('[data-group="hidden"] [data-model="scripted:stand-in-backup"]')).toHaveCount(0);
  await request.post("/api/providers/choices", { data: { hide_provider: "scripted" } });
  await page.reload();
  await page.getByTestId("model-picker").click();
  await search.fill("Scripted text only");
  await row.hover();
  await Promise.all([page.waitForResponse("**/api/providers/choices"), row.getByTestId("show-both").click()]);
  await expect(popup.locator('[data-group="hidden"] [data-model="scripted:stand-in-text"]')).toHaveCount(0);
  await expect(popup.locator('[data-model="scripted:stand-in-text"]').first()).toBeVisible();
  await page.keyboard.press("Escape");
  await request.post("/api/providers/choices", { data: { show_provider: "scripted", provider: "scripted", show: ["stand-in-text"] } });
});

// Two stand-in OpenAI-compatible servers with long, alike names: providers
// whose labels differ in their last word, models whose ids differ in their
// last letter.
// Long enough to need a second line at the desktop type size.
const LAB_MODELS = "abcdefgh".split("").map((x) => `laboratory/long-context-instruct-preview-quantized-for-extended-windows-${x}`);
async function withLab(request: APIRequestContext, run: () => Promise<void>) {
  const server = createServer((req, res) => {
    res.writeHead(req.url?.startsWith("/v1/models") ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: LAB_MODELS.map((id) => ({ id, object: "model", owned_by: "lab", max_model_len: 131072 })) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const labs = [["lab-east", "Laboratory inference cluster east"], ["lab-west", "Laboratory inference cluster west"]] as const;
  try {
    for (const [id, label] of labs) expect((await request.put(`/api/providers/endpoints/${id}`, { data: { config: { label, base_url: url } } })).ok()).toBe(true);
    await run();
  } finally {
    for (const [id] of labs) {
      await request.post("/api/providers/choices", { data: { unpin: LAB_MODELS.map((m) => `${id}:${m}`), provider: id, show: LAB_MODELS } });
      await request.delete(`/api/providers/endpoints/${id}`);
    }
    server.close();
  }
}
const whole = (names: Locator) => names.evaluateAll((els) => els.every((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
// The last character is the only difference between these routes. It must be drawn inside
// the name column, even on rows below the scrollport that the owner has yet to scroll to.
const visibleEndings = (names: Locator) => names.evaluateAll((els) => els.filter((el) => {
  const text = el.firstChild!;
  const end = document.createRange();
  end.setStart(text, text.textContent!.length - 1);
  end.setEnd(text, text.textContent!.length);
  const glyph = end.getBoundingClientRect(), box = el.getBoundingClientRect();
  return glyph.width > 0 && glyph.left >= box.left - 1 && glyph.right <= box.right + 1 && glyph.top >= box.top - 1 && glyph.bottom <= box.bottom + 1;
}).length);

test("model picker: long names show the variant at the end of each result", async ({ page, request }) => {
  await withLab(request, async () => {
    await page.goto("/");
    const popup = page.getByTestId("model-popup");
    await page.getByTestId("model-picker").click();
    await page.getByPlaceholder("Search models").fill("preview-quantized");
    await expect(popup.getByTestId("model-option")).toHaveCount(2 * LAB_MODELS.length);
    const names = popup.getByTestId("model-name");
    expect(await visibleEndings(names), "visible variant endings").toBe(2 * LAB_MODELS.length);
    expect(await whole(names)).toBe(true);
    await expect(popup.getByTestId("model-name").first()).toHaveAttribute("title", `${LAB_MODELS[0]}`);
    await expect(popup.getByTestId("model-group-label")).toHaveText(["Laboratory inference cluster east", "Laboratory inference cluster west"]);
    expect(await whole(popup.getByTestId("model-group-label"))).toBe(true);
    await expect(popup.getByTestId("model-option").first()).toContainText(`${LAB_MODELS[0]}`);
    await shoot(page, "picker-04-long-names");

    // Under Recent a row names its provider beside the model: a long label
    // gives way on one line, whole in its title, before the name loses room.
    await page.keyboard.press("Escape");
    await page.evaluate((id) => localStorage.setItem("keel.recentModels", JSON.stringify([id])), `lab-east:${LAB_MODELS[0]}`);
    await page.reload();
    await page.getByTestId("model-picker").click();
    const recent = popup.locator(`[data-group="recent"] [data-model="lab-east:${LAB_MODELS[0]}"]`);
    const label = recent.getByTestId("model-provider");
    await expect(label).toHaveAttribute("title", "Laboratory inference cluster east");
    expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth && el.getBoundingClientRect().height < 2 * parseFloat(getComputedStyle(el).lineHeight))).toBe(true);
    expect(await visibleEndings(recent.getByTestId("model-name"))).toBe(1);
    await shoot(page, "picker-08-long-provider-label");
    await page.evaluate(() => localStorage.removeItem("keel.recentModels"));
  });
});

// A small phone at the largest text size: the chooser fits the screen with
// the search field in view, only the results scroll, names and providers are
// shown whole, and the last result's actions answer a tap.
test.describe("on a small phone", () => {
  test.use({ viewport: { width: 320, height: 480 }, hasTouch: true, isMobile: true });
  test("model picker: fits, scrolls its results only, acts by touch", async ({ page, request }) => {
    await page.addInitScript(() => { if (!sessionStorage.getItem("seeded")) { sessionStorage.setItem("seeded", "1"); localStorage.setItem("keel.textScale", "1.5"); } });
    const { session } = await (await request.post("/api/sessions", { data: { title: "Chooser on a phone" } })).json();
    await withLab(request, async () => {
      await page.goto(`/s/${session.id}`);
      const popup = page.getByTestId("model-popup");
      const search = page.getByPlaceholder("Search models");
      const list = popup.getByRole("listbox");
      const fits = async () => {
        const box = (await popup.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
        expect(box.y + box.height).toBeLessThanOrEqual(480);
        await expect(search).toBeInViewport({ ratio: 1 });
        await expect(page.getByTestId("model-count")).toBeInViewport({ ratio: 1 });
      };
      // Every frame of the chooser while it opens: it grows inside the window, never past an edge.
      await page.evaluate(() => {
        const w = window as unknown as { chooserOut: number };
        w.chooserOut = 0;
        const frame = () => {
          const r = document.querySelector('[data-testid="model-popup"]')?.getBoundingClientRect();
          if (r) w.chooserOut = Math.max(w.chooserOut, -r.left, -r.top, r.right - innerWidth, r.bottom - innerHeight);
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      await openPicker(page, session.id);
      await expect(popup).toBeVisible();
      await fits();
      await expect.poll(() => popup.evaluate((el) => getComputedStyle(el).scale)).toBe("none");
      expect(await page.evaluate(() => (window as unknown as { chooserOut: number }).chooserOut)).toBeLessThanOrEqual(0);
      // A full list takes the sheet down to the window's bottom edge.
      await expect.poll(async () => { const b = (await popup.boundingBox())!; return b.y + b.height; }).toBeGreaterThanOrEqual(479);
      await shoot(page, "picker-05-phone");

      // The results have at least half of the window, and only they scroll: the popup itself has nothing more below.
      expect(await list.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(240);
      expect(await popup.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
      await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await fits();
      // A group label held at the top of the results sits on their edge: no row shows above it.
      expect(await list.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        const held = [...el.querySelectorAll('[data-testid="model-group"]')].map((g) => g.firstElementChild!.getBoundingClientRect()).filter((r) => r.top < top + 8 && r.bottom > top);
        return held.length === 1 && Math.abs(held[0]!.top - top) < 1;
      })).toBe(true);

      // Alike names from alike providers, whole.
      await search.fill("preview-quantized");
      await expect(popup.getByTestId("model-option")).toHaveCount(2 * LAB_MODELS.length);
      expect(await whole(popup.getByTestId("model-name"))).toBe(true);
      expect(await whole(popup.getByTestId("model-group-label"))).toBe(true);
      await fits();
      await shoot(page, "picker-06-phone-long-names");

      // The last result: its star and its hide are on the screen, large enough for a finger.
      const last = popup.getByTestId("model-option").last();
      const id = (await last.getAttribute("data-model"))!;
      const [provider, model] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
      const reach = async (action: Locator) => {
        await action.scrollIntoViewIfNeeded();
        await expect(action).toBeInViewport({ ratio: 1 });
        await expect(action).toHaveCSS("opacity", "1");
        const box = (await action.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
        await fits();
      };
      await reach(last.getByTestId("pin-model"));
      await Promise.all([page.waitForResponse("**/api/providers/choices"), last.getByTestId("pin-model").tap()]);
      await search.fill("");
      const favorite = popup.locator(`[data-group="favorites"] [data-model="${id}"]`);
      await expect(favorite).toBeVisible();
      // Under Favorites a row names its provider, whole as well.
      await expect(favorite.getByTestId("model-provider")).toHaveText("Laboratory inference cluster west");
      expect(await whole(favorite.getByTestId("model-provider"))).toBe(true);
      expect(await whole(favorite.getByTestId("model-name"))).toBe(true);
      await search.fill(model);
      const row = popup.locator(`[data-testid="model-option"][data-model="${id}"]`).last();
      await reach(row.getByTestId("hide-model"));
      await Promise.all([page.waitForResponse("**/api/providers/choices"), row.getByTestId("hide-model").tap()]);
      const hidden = popup.locator(`[data-group="hidden"] [data-model="${id}"]`);
      await expect(hidden).toBeVisible();
      await reach(hidden.getByTestId("show-model"));
      await shoot(page, "picker-07-phone-hidden");
      await Promise.all([page.waitForResponse("**/api/providers/choices"), hidden.getByTestId("show-model").tap()]);
      await expect(hidden).toHaveCount(0);
      await expect(popup.locator(`[data-model="${id}"]`).first()).toBeVisible();
      expect((await (await request.get("/api/models")).json()).models.find((m: any) => m.id === id && m.provider === provider).hidden).toBeFalsy();

      // At the smallest text size an action is still a finger wide.
      await page.evaluate(() => localStorage.setItem("keel.textScale", "0.9"));
      await page.reload();
      await openPicker(page, session.id);
      // (Read once the sheet has finished opening: it grows into place.)
      await expect.poll(async () => { const b = (await popup.getByTestId("pin-model").first().boundingBox())!; return Math.min(b.width, b.height); }).toBeGreaterThanOrEqual(44);
      // A tap beside the sheet closes it.
      await page.touchscreen.tap(4, 200);
      await expect(popup).toBeHidden();

      // A wider phone or a small tablet: the sheet stands in the middle of the window.
      await page.setViewportSize({ width: 700, height: 600 });
      await openPicker(page, session.id);
      await expect(popup).toBeVisible();
      await expect.poll(async () => { const b = (await popup.boundingBox())!; return Math.abs(b.x + b.width / 2 - 350); }).toBeLessThan(2);
      expect((await popup.boundingBox())!.width).toBeLessThan(600);
      await shoot(page, "picker-09-sheet-700");
    });
    await request.delete(`/api/sessions/${session.id}`);
  });
});

// On a phone a conversation's message box rests as one line: its tools (the
// model among them) show once the box's tools button is tapped.
async function openPicker(page: import("@playwright/test").Page, id: string) {
  const pane = page.locator(`[data-station="${id}"]`);
  await pane.getByTestId("composer").waitFor();
  const tools = pane.getByTestId("composer-open");
  if (await tools.isVisible()) await tools.tap();
  await pane.getByTestId("model-picker").tap();
}

test("model picker: resizing keeps the search, highlighted model and keyboard", async ({ page, request }) => {
  const narrow = { width: 700, height: 700 }, wide = { width: 1920, height: 1040 };
  const { session } = await (await request.post("/api/sessions", { data: { title: "Resize the chooser" } })).json();
  const { session: neighbor } = await (await request.post("/api/sessions", { data: { title: "Beside the chooser" } })).json();
  const pane = page.locator(`[data-station="${session.id}"]`);
  const search = page.getByPlaceholder("Search models");
  const highlighted = page.getByTestId("model-popup").locator('[role="option"][data-highlighted]');
  const query = "preview-quantized";
  const prepare = async () => {
    await search.fill(query);
    await expect(highlighted).toBeVisible();
    const initial = await highlighted.getAttribute("data-model");
    await search.press("ArrowDown");
    await expect(highlighted).not.toHaveAttribute("data-model", initial!);
    return (await highlighted.getAttribute("data-model"))!;
  };
  const stillChoosing = async (model: string) => {
    await expect(search).toBeFocused({ timeout: 5000 });
    await expect(search).toHaveValue(query);
    await expect(highlighted).toHaveAttribute("data-model", model);
    await expect(search).toHaveAttribute("aria-activedescendant", (await highlighted.getAttribute("id"))!);
    await expect(search).toBeInViewport({ ratio: 1 });
  };
  try {
    await withLab(request, async () => {
      await page.setViewportSize(narrow);
      await page.goto(`/s/${session.id}`);
      await pane.getByTestId("composer-open").click();
      await pane.getByTestId("model-picker").click();
      const first = await prepare();
      await page.setViewportSize(wide);
      await stillChoosing(first);
      await shoot(page, "picker-resized-wide");
      await search.press("Escape");
      const more = pane.getByTestId("box-more");
      await expect(more).toBeFocused();
      await expect(more).toHaveAttribute("aria-expanded", "false");

      await more.click();
      await page.getByTestId("box-more-popup").getByTestId("model-picker").click();
      const second = await prepare();
      await page.setViewportSize(narrow);
      await stillChoosing(second);
      await shoot(page, "picker-resized-narrow");
      await search.press("Enter");
      await expect.poll(async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).session.model).toBe(second);
      await expect(pane.getByTestId("model-picker")).toBeFocused();
      await page.setViewportSize(wide);
      await expect(more).toBeVisible();
      await expect(search).toBeHidden();

      await page.goto("/");
      await page.getByTestId("new-composer").getByTestId("model-picker").click();
      const start = await prepare();
      await page.setViewportSize(narrow);
      await stillChoosing(start);
      await page.setViewportSize(wide);
      await stillChoosing(start);
      await search.press("Escape");

      await openPanes(page, [session.id, neighbor.id], { [session.id]: "Keep this draft in the first pane" });
      await page.getByRole("button", { name: "New session", exact: true }).first().click();
      const home = page.getByTestId("new-composer");
      const trigger = home.getByTestId("model-picker");
      await expect(page.locator('[data-slot="0"]')).toHaveAttribute("data-holds", session.id);
      await home.getByTestId("composer").fill("Start here after choosing the model");
      await trigger.click();
      const over = await prepare();
      const label = await highlighted.getByTestId("model-name").textContent();
      await page.setViewportSize(narrow);
      await stillChoosing(over);
      await page.setViewportSize(wide);
      await stillChoosing(over);
      await shoot(page, "picker-over-session-resized");
      await search.press("Enter");
      await expect(trigger).toBeFocused();
      await expect(trigger).toContainText(label!);
      const draft = home.getByTestId("composer");
      await expect(draft).toHaveValue("Start here after choosing the model");
      await draft.focus();
      await draft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 10));
      for (const size of [narrow, wide]) {
        await page.setViewportSize(size);
        await expect(draft).toBeFocused();
        expect(await draft.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe("here");
      }
      const slot = page.locator('[data-slot="0"]');
      const drag = await page.evaluateHandle((id) => { const data = new DataTransfer(); data.setData("application/x-keel-session", id); return data; }, neighbor.id);
      const box = (await slot.boundingBox())!;
      await home.dispatchEvent("dragover", { dataTransfer: drag, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 });
      await expect(slot).toHaveAttribute("data-drop", "in");
      await home.dispatchEvent("dragleave", { dataTransfer: drag });
      await drag.dispose();
      await slot.getByTestId("look-back").click();
      await expect(pane.getByTestId("composer")).toHaveValue("Keep this draft in the first pane");
      await expect(page.locator('[data-slot="1"]')).toHaveAttribute("data-station", neighbor.id);
    });
  } finally {
    await request.delete(`/api/sessions/${session.id}`);
    await request.delete(`/api/sessions/${neighbor.id}`);
  }
});

// One picker sets the model and the effort: each row shows the effort a pick
// of it runs at (the session's, carried to the nearest level the model lists),
// Left and Right change it on the highlighted row, Enter applies both. Alt+E
// opens the effort menu by itself.
test("model picker: the effort on each row, one Enter sets both", async ({ page, request }) => {
  const STAND_IN = "scripted:stand-in";
  const models = (await (await request.get("/api/models")).json()).models.map((m: any) => m.id);
  test.skip(!models.includes(STAND_IN), "needs the scripted stand-in: the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Model and effort", settings: { effort: "high" } } })).json();
  const read = async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).session;
  try {
    await page.goto(`/s/${session.id}`);
    const popup = page.getByTestId("model-popup");
    await page.getByTestId("composer").click();
    await page.keyboard.press("Alt+m");
    await expect(popup).toBeVisible();
    await expect(popup.getByTestId("effort-keys")).toBeVisible();
    // A query is being edited: plain Left moves the caret, Alt+Left sets the effort.
    await expect(page.getByPlaceholder("Search models")).toBeFocused();
    await page.keyboard.type("Scripted backup");
    const row = popup.locator('[data-testid="model-option"][data-model="scripted:stand-in-backup"]').first();
    await expect(row).toHaveAttribute("data-highlighted", "");
    await expect(row.getByTestId("row-effort")).toHaveAttribute("data-effort", "high");
    await page.keyboard.press("ArrowLeft");
    await expect(row.getByTestId("row-effort")).toHaveAttribute("data-effort", "high");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(row.getByTestId("row-effort")).toHaveAttribute("data-effort", "low");
    await expect(row.getByTestId("row-effort")).toHaveAttribute("data-changed", "");
    await shoot(page, "picker-10-row-effort");
    // Alt+M, the name, Alt+Left, Enter: four presses for both.
    await page.keyboard.press("Enter");
    await expect(popup).toBeHidden();
    await expect((await boxTools(page)).getByTestId("model-picker")).toContainText("Scripted backup");
    await expect((await boxTools(page)).getByTestId("effort-picker")).toContainText("low");
    expect(await read()).toMatchObject({ model: "scripted:stand-in-backup", settings: { effort: "low" } });

    // With no query plain Right steps it; on the model in use that is an effort change alone.
    await page.keyboard.press("Alt+m");
    await expect(popup).toBeVisible();
    await expect(page.getByPlaceholder("Search models")).toBeFocused();
    await page.keyboard.type("Scripted backup");
    await page.getByPlaceholder("Search models").fill("");
    const current = popup.locator('[data-testid="model-option"][data-model="scripted:stand-in-backup"]').first();
    await current.hover();
    await expect(current.getByTestId("row-effort")).toHaveAttribute("data-effort", "low");
    await page.keyboard.press("ArrowRight");
    await expect(current.getByTestId("row-effort")).toHaveAttribute("data-effort", "high");
    await page.keyboard.press("Enter");
    await expect((await boxTools(page)).getByTestId("effort-picker")).toContainText("high");
    expect(await read()).toMatchObject({ model: "scripted:stand-in-backup", settings: { effort: "high" } });

    // Escape leaves both as they were, whatever the rows were set to.
    await page.keyboard.press("Alt+m");
    const search = page.getByPlaceholder("Search models");
    await expect(search).toBeFocused();
    await search.fill("Scripted backup");
    await expect(row).toHaveAttribute("data-highlighted", "");
    await page.keyboard.press("Alt+ArrowLeft");
    await expect(row.getByTestId("row-effort")).toHaveAttribute("data-effort", "low");
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    expect(await read()).toMatchObject({ model: "scripted:stand-in-backup", settings: { effort: "high" } });

    // The effort has a key of its own.
    await page.getByTestId("composer").click();
    await page.keyboard.press("Alt+e");
    const menu = page.getByRole("menu");
    await expect(menu).toContainText("Effort, from the next turn");
    await menu.getByRole("menuitem", { name: "low" }).click();
    await expect(page.getByTestId("box-more")).not.toHaveAttribute("data-popup-open", "");
    await expect((await boxTools(page)).getByTestId("effort-picker")).toContainText("low");

    // A phone: the effort sits on the row's last line and answers a tap. (The pickers move from the desk's + to the
    // phone's row: the Alt+E made before opens nothing there by itself.)
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("composer-box")).not.toHaveAttribute("data-line");
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(page.getByRole("menu")).toHaveCount(0);
    const tools = page.getByTestId("composer-open");
    if (await tools.isVisible()) await tools.click();
    await page.getByTestId("model-picker").click();
    await expect(popup).toBeVisible();
    await page.getByPlaceholder("Search models").fill("Scripted stand-in");
    const phoneRow = popup.locator('[data-testid="model-option"][data-model="scripted:stand-in"]').first();
    await expect(phoneRow.getByTestId("row-effort")).toBeVisible();
    await shoot(page, "picker-11-row-effort-phone");
    await page.setViewportSize({ width: 1920, height: 1040 });
  } finally {
    await request.delete(`/api/sessions/${session.id}`);
  }
});

// Feature: the rows of the chooser are columns. The cache cost, the effort, the window and the image mark
// stand at the same place on every row, whatever a row has or lacks. Long names wrap inside their
// column, and an ACP agent's models are folded under one header an agent.
test("model picker: columns line up, long names wrap, agents' models fold", async ({ page, request }) => {
  const STAND_IN = "scripted:stand-in";
  const listed = (await (await request.get("/api/models")).json()).models as any[];
  const base = listed.find((m) => m.id === STAND_IN);
  test.skip(!base, "needs the scripted stand-in: the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const LONG = "opengateway/z-ai/glm-5.4-extended-context-instruct-preview-quantized";
  const acp = (model: string, name: string, extra: object = {}) => ({ ...base, id: `acp:${model}`, provider: "acp", model, name, billing: "subscription", price: undefined, context: model.length % 3 ? 1_000_000 : 200_000, ...extra });
  const agents = [
    acp("opencode", "OpenCode"), ...Array.from({ length: 12 }, (_, i) => acp(`opencode/${LONG}-${i}`, `OpenCode: ${LONG}-${i}`)),
    acp("codex", "Codex"), ...["a", "b", "c"].map((x) => acp(`codex/gpt-${x}`, `Codex: gpt-${x}`)),
  ];
  await page.route(/\/api\/models(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, models: [...body.models.filter((m: any) => m.provider !== "acp"), ...agents] } });
  });
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Columns", text: "Say hello.", settings: { effort: "high" } } })).json();
  try {
    await expect.poll(async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).session.settings.last_end, { timeout: 30_000 }).toBeTruthy();
    await page.goto(`/s/${session.id}`);
    const popup = page.getByTestId("model-popup");
    await page.getByTestId("composer").click();
    await page.keyboard.press("Alt+m");
    await expect(popup).toBeVisible();
    await expect(popup.getByTestId("effort-keys")).toBeVisible();

    // One header an agent, folded to the agent's own row.
    const open = popup.locator('[data-group="agent:opencode"]');
    await expect(open).toBeVisible();
    await expect(open.getByTestId("model-option")).toHaveCount(1);
    await expect(open.getByTestId("agent-toggle")).toHaveText("12 models");
    await expect(popup.locator('[data-group="agent:codex"] [data-testid="model-option"]')).toHaveCount(1);
    await expect(popup.locator('[data-testid="model-option"][data-provider="acp"]')).toHaveCount(2);
    await shoot(page, "picker-12-agents-folded");
    await open.getByTestId("agent-toggle").click();
    await expect(open.getByTestId("model-option")).toHaveCount(13);
    await expect(popup.locator('[data-group="agent:codex"] [data-testid="model-option"]')).toHaveCount(1);
    await open.getByTestId("model-option").nth(1).scrollIntoViewIfNeeded();

    // Both the agent and the model version are visible in the name column.
    const long = open.getByTestId("model-name").nth(1);
    await expect(long).toHaveAttribute("title", `OpenCode: ${LONG}-0`);
    expect(await visibleEndings(open.getByTestId("model-name"))).toBe(13);

    // Each column is at the same x on every row that has it, to the pixel.
    const xs = async (id: string, edge: "left" | "right") => {
      const els = popup.getByTestId(id);
      const n = await els.count();
      const out: number[] = [];
      for (let i = 0; i < n; i++) { const b = (await els.nth(i).boundingBox())!; out.push(Math.round((edge === "left" ? b.x : b.x + b.width) * 100) / 100); }
      return out;
    };
    const efforts = await xs("row-effort", "left");
    const costs = await xs("row-cache-cost", "right");
    const names = await xs("model-name", "left");
    expect(efforts.length).toBeGreaterThan(10);
    expect(costs.length).toBeGreaterThan(3);
    expect(new Set(efforts).size).toBe(1);
    expect(new Set(costs).size).toBe(1);
    // The window is the same: it is the column's right edge.
    const windows = await popup.locator('[title="Context window"]').evaluateAll((els) => els.map((el) => Math.round((el.getBoundingClientRect().right) * 100) / 100));
    expect(windows.length).toBeGreaterThan(10);
    expect(new Set(windows).size).toBe(1);
    // A row's name never reaches its columns.
    const rows = await popup.getByTestId("model-option").evaluateAll((els) => els.map((el) => {
      const name = el.querySelector('[data-testid="model-name"]')!.getBoundingClientRect().right;
      const next = [...el.querySelectorAll('[data-testid="row-cache-cost"],[data-testid="row-effort"]')].map((c) => c.getBoundingClientRect().left);
      return next.every((x) => name <= x + 0.5);
    }));
    expect(rows.every(Boolean)).toBe(true);
    expect(new Set(names).size).toBeGreaterThan(0);
    // The name keeps the room the columns leave: the stand-ins' names are whole.
    expect(await whole(popup.locator('[data-group="scripted"] [data-testid="model-name"]'))).toBe(true);
    await shoot(page, "picker-13-columns");

    // Search unfolds the agents: the matching models, no header to open.
    await page.getByPlaceholder("Search models").fill("glm-5.4");
    await expect(popup.locator('[data-group="agent:opencode"] [data-testid="model-option"]')).toHaveCount(12);
    await expect(popup.getByTestId("agent-toggle")).toHaveCount(0);
  } finally {
    await page.unroute(/\/api\/models(\?.*)?$/);
    await request.delete(`/api/sessions/${session.id}`);
  }
});
