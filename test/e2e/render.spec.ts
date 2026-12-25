import { expect, test } from "./isolate.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { openFolds, shoot } from "./shots.ts";

// Feature: how a reply reads. While it streams, its finished blocks stay put
// and their code is colored before the reply ends; TeX becomes math (prices
// and $HOME stay text); a file the reply names in inline code links to the
// Files panel at its line, only when the file is in the session's folder; a
// command's output keeps its colors on the tool card; the tab's title counts
// what needs the owner.
const STAND_IN = "scripted:stand-in";

test("quoted terminal colors stay out of live and saved prose while reply and code copies keep their source", async ({ page, request, context }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "uses a paced reply from the scripted model");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Station checks" } })).json();
  const base = `/api/sessions/${session.id}`;
  const literal = "\x1b[32mready\x1b[0m";
  const reply = [
    "The pressure gauge reports \x1b[2;32m**stable**\x1b[0m.",
    "The pump passed its \x1b[32m[calibration check](#calibration)\x1b[0m. \x1b[32mflow &amp; pressure < 8\x1b[0m.",
    `Inline sample: \`${literal}\`. Written notation: \`\\x1b[32mready\\x1b[0m\`.`,
    `\`\`\`text\n${literal}\n\`\`\``,
    "The gauge was checked again after the pump restarted. Both readings were within the expected range.",
  ].join("\n\n");
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/s/${session.id}`);
    await request.post(`${base}/messages`, { data: { text: `script:say ${reply.replaceAll("\n", "\\n")}\nscript:pace 140` } });
    const paragraph = page.getByTestId("draft").locator(".prose-keel p").first();
    await expect(paragraph).toHaveText("The pressure gauge reports stable.");
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    await page.reload();
    const answer = page.getByTestId("assistant-text").last();
    await expect(answer.locator("strong")).toHaveText("stable");
    await expect(answer.locator("p").first()).toHaveText("The pressure gauge reports stable.");
    await expect(answer.getByRole("link", { name: "calibration check" })).toHaveAttribute("href", "#calibration");
    await expect(answer.locator("p").nth(1)).toHaveText("The pump passed its calibration check. flow & pressure < 8.");
    const examples = answer.locator("p code");
    expect(await examples.allTextContents()).toEqual([literal, "\\x1b[32mready\\x1b[0m"]);
    await answer.getByRole("button", { name: "Copy code" }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(literal);
    await page.getByTestId("copy-reply").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(reply);
    await shoot(page, "reply-quoted-terminal-output");
  } finally { await request.delete(base); }
});

test("markup in inline code is shown as text, live and saved", async ({ page, request }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "uses a paced reply from the scripted model");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Markup in code" } })).json();
  const base = `/api/sessions/${session.id}`;
  const spans = ["<input name=x>", "a < b && c", "&lt;x"];
  try {
    await page.goto(`/s/${session.id}`);
    await request.post(`${base}/messages`, { data: { text: `script:say Write ${spans.map((s) => `\`${s}\``).join(" or ")} there.\\n\\nThe second paragraph comes after it, long enough that the first one is read while the reply is still on its way.\nscript:pace 140` } });
    for (const view of [page.getByTestId("draft").locator(".prose-keel"), page.getByTestId("assistant-text").last()]) {
      await expect(view.locator("p code")).toHaveText(spans);
      await expect(view.locator("code *")).toHaveCount(0);
    }
  } finally { await request.delete(base); }
});

// A model can send a list, an object or a number where a tool takes words. The call is refused and stored as it was
// sent, so its line is drawn on every open; and a row that cannot be drawn is one line at its place, not the whole view.
test("a call with an input of the wrong type is a line, and a row that cannot be drawn leaves the rest", async ({ page, request }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "uses the scripted model");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Wrong types" } })).json();
  const sent = [
    { name: "Grep", input: { pattern: "x", path: ["src", "ui"] } }, { name: "Edit", input: { file_path: ["a.ts"], old_string: "a", new_string: "b" } },
    { name: "NotebookEdit", input: { notebook_path: 7, new_source: "x" } }, { name: "Glob", input: { pattern: { a: 1 } } }, { name: "WebSearch", input: { query: { a: 1 } } },
    { name: "WebFetch", input: { url: { a: 1 }, prompt: "p" } }, { name: "TaskStop", input: { task_id: { a: 1 } } }, { name: "AskReaders", input: { question: { a: 1 }, paths: {} } },
    { name: "PushNotification", input: { message: { a: 1 } } },
  ];
  try {
    await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `script:calls ${JSON.stringify(sent)}` } });
    await expect.poll(async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).session.phase, { timeout: 60_000 }).toBe("idle");
    await page.goto(`/s/${session.id}`);
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    await expect(page.getByTestId("row-failed")).toHaveCount(0);
    await openFolds(page);
    for (const c of sent) await expect(page.locator(`[data-testid="tool-call"][data-tool="${c.name}"]`).first()).toBeAttached();
    await expect(page.locator('[data-testid="tool-call"][data-tool="Grep"] .k-line-what').first()).toContainText('["src","ui"]');

    // An event no row can draw.
    await page.route(new RegExp(`/api/sessions/${session.id}(\\?|$)`), async (route) => {
      const r = await route.fetch();
      const body = await r.json();
      for (const e of body.events ?? []) if (e.kind === "user") e.data.text = { not: "words" };
      await route.fulfill({ response: r, json: body });
    });
    await page.reload();
    await expect(page.getByTestId("row-failed")).toHaveCount(1);
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
  } finally {
    await request.delete(`/api/sessions/${session.id}`);
  }
});

test("render: streaming blocks, math, file links, colored output", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models as { id: string }[];
  test.skip(!models.some((m) => m.id === STAND_IN), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const ws = `${process.env.HOME}/.cache/keel-work/bun/e2e-ws/render-${Date.now().toString(36)}`;
  mkdirSync(`${ws}/notes`, { recursive: true });
  writeFileSync(`${ws}/notes/plan.md`, "# Plan\nMove the parser.\nKeep the surface.\n");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Render", workspace: ws } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });

  // The first lookup of the reply's paths is turned away, as a draining daemon
  // would: no answer is not "no such file", so it is asked again and links.
  let turnedAway = 0;
  await page.route(/\/files\/exist$/, (route) => (turnedAway++ ? route.fallback() : route.fulfill({ status: 503, json: { error: "the daemon is stopping and takes no new work", draining: true } })));
  await page.goto(`/s/${session.id}`);
  await page.getByTestId("composer").fill("script:render");
  await page.keyboard.press("Enter");

  // Streaming: the code block finished first is colored while the reply goes on.
  const draft = page.getByTestId("draft");
  await expect(draft.locator(".code-block code[data-hl] .th-keyword").first()).toBeVisible({ timeout: 15_000 });
  await expect(draft.locator(".prose-keel")).toHaveAttribute("aria-busy", "true");
  expect(await draft.locator(".prose-keel").textContent()).not.toContain("```");
  await shoot(page, "render-01-streaming");
  await expect(page.getByTestId("turn-end")).toHaveCount(1, { timeout: 30_000 });

  const reply = page.getByTestId("assistant-text").last();
  // Math: inline and display become MathML; dollars that are not math stay text.
  await expect(reply.locator(".math[data-done] math")).toHaveCount(2);
  await expect(reply.locator('div.math math[display="block"]')).toHaveCount(1);
  await expect(reply).toContainText("$5 and $10, and so does $HOME");
  await expect(reply.locator("table tr")).toHaveCount(3);

  // File links: the file that exists links, the ones that do not stay code.
  const link = reply.locator('code.k-fileref[data-rel="notes/plan.md"]');
  await expect(link).toHaveAttribute("role", "link");
  expect(turnedAway).toBeGreaterThan(1);
  await expect(reply.locator('code.k-fileref[data-path="src/parse.ts"]')).toHaveAttribute("data-checked", "1");
  await expect(reply.locator('code.k-fileref[data-path="src/parse.ts"]')).not.toHaveAttribute("data-rel", /.*/);
  await shoot(page, "render-02-reply");
  await link.click();
  const view = page.getByTestId("file-view");
  await expect(view).toContainText("notes/plan.md");
  await expect(view.getByTestId("file-line")).toBeVisible();
  await view.getByRole("button", { name: "Mention", exact: true }).click();
  await expect(page.getByTestId("composer")).toHaveValue("@notes/plan.md:2 ");
  await shoot(page, "render-03-file-at-line");

  // A command's colors on its card.
  const calls = [{ name: "Bash", input: { command: "printf '\\033[31mFAIL\\033[0m one\\n\\033[32mok\\033[0m two\\n'" } }];
  await page.getByTestId("composer").fill(`script:calls ${JSON.stringify(calls)}`);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("turn-end")).toHaveCount(2, { timeout: 30_000 });
  const card = page.getByTestId("tool-call").last();
  await card.locator("button").first().click();
  const red = card.getByTestId("terminal").locator("span", { hasText: "FAIL" });
  await expect(red).toBeVisible();
  const color = await red.evaluate((el) => getComputedStyle(el).color);
  const plain = await card.getByTestId("terminal").locator("pre").last().evaluate((el) => getComputedStyle(el).color);
  expect(color).not.toBe(plain);
  const out = card.getByTestId("terminal").locator("pre").last();
  await expect(out).toContainText("FAIL one\nok two");
  expect(await out.textContent()).not.toContain("\x1b");
  await shoot(page, "render-04-colored-output");

  // The tab says what needs the owner: an approval waiting puts a count in front of the title.
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "ask", sandbox: "off" } });
  const ask = [{ name: "Bash", input: { command: "echo export A=1 > .envrc" } }];
  await page.getByTestId("composer").fill(`script:calls ${JSON.stringify(ask)}`);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("approval")).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveTitle(/^\(\d+\) Render - Keel$/);
  await expect(page.locator('link[rel="icon"][data-keel]')).toHaveAttribute("data-state", "need");
  await page.getByTestId("approval").getByRole("button", { name: /Allow once/i }).click();
  await expect(page.getByTestId("turn-end")).toHaveCount(3, { timeout: 30_000 });
  await expect(page).toHaveTitle("Render - Keel");

  await request.delete(`/api/sessions/${session.id}`);
  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});
