import { expect, test } from "./isolate.ts";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openPanel, shoot, tabInto } from "./shots.ts";

// Feature: the terminal pane. Every command the session ran, newest first,
// with how it ended and its colored output; a background one streams and is
// stopped from the pane; the filters; copy; the owner re-runs a failed command
// and the model hears of it. The scripted stand-in sends the exact calls.
const STAND_IN = "scripted:stand-in";

test("terminal pane: commands, output, filters, stop, copy and re-run", async ({ page, request, context }) => {
  const models = (await (await request.get("/api/models")).json()).models as { id: string }[];
  test.skip(!models.some((m) => m.id === STAND_IN), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const ws = `${process.env.HOME}/.cache/keel-work/bun/e2e-ws/terminal-${Date.now().toString(36)}`;
  mkdirSync(ws, { recursive: true });
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Terminal pane", workspace: ws } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const calls = [
    { name: "Bash", input: { command: "printf '\\033[32mall green\\033[0m and plain\\n'", description: "Colored output" } },
    { name: "Bash", input: { command: "echo about to fail; exit 3" } },
    { name: "Bash", input: { command: "for i in $(seq 1 60); do echo tick $i; sleep 1; done", run_in_background: true, description: "A long watcher" } },
  ];
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `script:calls ${JSON.stringify(calls)}` } });

  try {
    await page.goto(`/s/${session.id}`);
    await expect(page.getByTestId("turn-end")).toBeVisible({ timeout: 30_000 });
    await openPanel(page, "terminal");
    const panel = page.getByTestId("terminal-panel");
    const rows = panel.getByTestId("term-entry");
    await expect(rows).toHaveCount(3);
    // Newest first: the background one leads, still running.
    await expect(rows.first()).toHaveAttribute("data-state", "background");
    await expect(rows.first().getByTestId("term-last")).toContainText(/tick \d+/, { timeout: 10_000 });

    // Its output streams in while it runs.
    await rows.first().getByTestId("term-toggle").click();
    const out = rows.first().getByTestId("term-output");
    await expect(out).toContainText("tick 3", { timeout: 10_000 });
    await expect(out).toContainText("tick 5", { timeout: 10_000 });

    // The colored one keeps its colors; copy gives the plain text.
    const green = rows.filter({ hasText: "all green" });
    await green.getByTestId("term-toggle").click();
    await expect(green.getByTestId("term-output").locator("span", { hasText: "all green" })).toHaveCSS("color", /rgb|oklch/);
    await green.getByTestId("term-copy").click();
    await expect(green.getByTestId("term-copy")).toHaveAttribute("data-copied", "true");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("all green and plain\n");
    await shoot(page, "terminal-01-running");

    // Filters, by keyboard: one Tab stop on the filter chosen; Left and Right
    // move to the next filter and show its commands; each is tied to the list.
    const filters = panel.getByRole("tablist", { name: "Which commands" });
    const filter = (f: string) => panel.getByTestId(`term-filter-${f}`);
    const list = panel.getByRole("tabpanel");
    const tied = async (f: string) => {
      await expect(list).toHaveCount(1);
      await expect(filter(f)).toHaveAttribute("aria-selected", "true");
      await expect(filter(f)).toHaveAttribute("aria-controls", (await list.getAttribute("id"))!);
      await expect(list).toHaveAttribute("aria-labelledby", (await filter(f).getAttribute("id"))!);
      await expect(list.getByTestId("term-list")).toBeVisible();
    };
    await tabInto(page, filters);
    await expect(filter("all")).toBeFocused();
    await tied("all");
    await page.keyboard.press("ArrowRight");
    await expect(filter("running")).toBeFocused();
    await tied("running");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("data-state", "background");
    await page.keyboard.press("ArrowRight");
    await expect(filter("failed")).toBeFocused();
    await tied("failed");
    await expect(rows).toHaveCount(1);
    await expect(rows.first().getByTestId("term-ending")).toHaveText("exit 3");
    await shoot(page, "terminal-03-filter-by-keyboard");
    // The next Tab leaves the filters for the list's first control (the list is no stop of its own); coming back lands on the one chosen.
    await page.keyboard.press("Tab");
    await expect(filters.locator(":focus")).toHaveCount(0);
    await expect(rows.first().locator(":focus")).toHaveCount(1);
    // The filter chosen is marked as the settings' choices are: raised, with a shadow.
    await expect(filter("failed")).toHaveCSS("box-shadow", /rgb|oklch|oklab/);
    await expect(filter("all")).toHaveCSS("box-shadow", "none");
    await tabInto(page, filters);
    await expect(filter("failed")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await tied("running");
    await expect(rows).toHaveCount(1);
    // Stopped from the pane.
    await rows.first().getByTestId("term-stop").click();
    await expect(rows).toHaveCount(0, { timeout: 10_000 });
    await expect(panel).toContainText("Nothing is running.");
    await panel.getByTestId("term-filter-all").click();
    await expect(rows.filter({ hasText: "seq 1 60" })).toHaveAttribute("data-state", "stopped");

    // The owner runs the failed one again: a new entry by the owner.
    await rows.filter({ hasText: "about to fail" }).getByTestId("term-rerun").click();
    const mine = rows.filter({ has: page.getByTestId("term-by-owner") });
    await expect(mine).toHaveCount(1);
    await expect(mine.getByTestId("term-ending")).toHaveText("exit 3", { timeout: 10_000 });
    await expect(mine.getByTestId("term-output")).toContainText("about to fail");
    // And a command of the owner's own from the command line.
    await panel.getByTestId("term-input").fill("echo from the owner");
    await panel.getByTestId("term-run").click();
    await expect(mine).toHaveCount(2);
    await expect(mine.first().getByTestId("term-output")).toContainText("from the owner", { timeout: 10_000 });
    await shoot(page, "terminal-02-rerun");

    // A burst bigger than one read, followed live: its first line is not skipped.
    await panel.getByTestId("term-input").fill("sleep 1.5; printf 'ERROR-AT-START\\n'; head -c 70000 /dev/zero | tr '\\0' x; printf '\\nburst-end\\n'");
    await panel.getByTestId("term-run").click();
    await expect(mine).toHaveCount(3);
    const burst = mine.first().getByTestId("term-output");
    await expect(burst).toContainText("burst-end", { timeout: 15_000 });
    await expect(burst).toContainText("ERROR-AT-START");
    await expect(burst).not.toContainText("bytes skipped");

    // Steady output several times what the pane keeps: what is shown stops
    // growing, its newest lines are whole and keep their color, and the pane
    // says the lines above are in the log, which still holds all of it.
    const steady = "printf 'steady-start\\n\\033[1;32m'; while [ ! -f stream-ready ]; do sleep 0.1; done; for i in $(seq 1 24); do yes \"$(printf '\\033[23mgreen \\342\\234\\223 line of steady output, padded out a little\\033[24m')\" | head -n 1100; sleep 0.25; done; printf '\\033[0msteady-end\\n'";
    await panel.getByTestId("term-input").fill(steady);
    await panel.getByTestId("term-run").click();
    await expect(mine).toHaveCount(4);
    const flow = mine.first().getByTestId("term-output");
    await expect(flow).toContainText("steady-start");
    writeFileSync(join(ws, "stream-ready"), "");
    await expect(flow).toContainText("steady-end", { timeout: 30_000 });
    const kept = (await flow.textContent())!;
    const whole = (await (await request.get(`/api/sessions/${session.id}/jobs`)).json()).jobs.find((j: any) => j.command === steady);
    expect(whole.bytes).toBeGreaterThan(1_400_000);
    expect(kept.length).toBeGreaterThan(200_000);
    expect(kept.length).toBeLessThan(340_000);
    await expect(mine.first().getByTestId("term-earlier")).toHaveText(/earlier output is in the log/);
    expect(kept).not.toContain("steady-start");
    expect(kept).not.toMatch(/\x1b|\[\d*m|\ufffd/);
    // Every line shown is a whole green line: none lost its color or its start at the cut.
    const lines = await flow.evaluate((el) => ({
      plain: [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim(),
      first: el.querySelector("span[style]")!.textContent!.split("\n")[0],
      color: getComputedStyle(el.querySelector("span[style]")!).color,
      base: getComputedStyle(el).color,
      bold: el.querySelector("span[style]")!.classList.contains("font-semibold"),
    }));
    expect(lines.plain).toBe("steady-end");
    expect(lines.first).toBe("green \u2713 line of steady output, padded out a little");
    expect(lines.color).not.toBe(lines.base);
    expect(lines.bold).toBe(true);
    const start = await (await request.get(`/api/sessions/${session.id}/terminal/${whole.id}/log?from=0`)).json();
    expect(start.text.startsWith("steady-start\n")).toBe(true);
    expect(start.size).toBe(whole.bytes);
    await shoot(page, "terminal-04-steady-output-bounded");
    // The note opens the log: it is read here from its start, a part at a time, and back to the newest output.
    await mine.first().getByTestId("term-log-open").click();
    const log = mine.first().getByTestId("term-output");
    await expect(log).toHaveAttribute("data-log", "1");
    await expect(log).toContainText("steady-start");
    await expect(mine.first().getByTestId("term-log-bar")).toContainText(/The log, 0 to [\d,.\s]+ of [\d,.\s]+ bytes/);
    await mine.first().getByTestId("term-log-next").click();
    await expect(mine.first().getByTestId("term-log-prev")).toBeVisible();
    await expect(log).not.toContainText("steady-start");
    await shoot(page, "terminal-05-log-read-in-parts");
    await mine.first().getByTestId("term-log-leave").click();
    await expect(mine.first().getByTestId("term-output")).toContainText("steady-end");
    await expect(mine.first().getByTestId("term-output")).not.toHaveAttribute("data-log", "1");

    // The model hears of the owner's commands at its next request.
    await request.post(`/api/sessions/${session.id}/messages`, { data: { text: "And now?" } });
    await expect.poll(async () => {
      const d = await (await request.get(`/api/sessions/${session.id}`)).json();
      return d.events.filter((e: any) => e.kind === "note" && e.data.model && /The owner ran `echo about to fail; exit 3`/.test(e.data.text)).length;
    }, { timeout: 20_000 }).toBe(1);

    // A known command whose log is gone says so, not "No output".
    const jobs = (await (await request.get(`/api/sessions/${session.id}/jobs`)).json()).jobs as { command: string; log: string; id: string }[];
    const failed = jobs.find((j) => j.command.includes("about to fail") && !j.command.startsWith("exec"))!;
    unlinkSync(failed.log);
    await page.reload();
    await openPanel(page, "terminal");
    const gone = page.getByTestId("term-entry").filter({ hasText: "about to fail" }).filter({ hasNot: page.getByTestId("term-by-owner") });
    await gone.getByTestId("term-toggle").click();
    await expect(gone.getByTestId("term-no-output")).toHaveText("Output log unavailable.");
    expect((await request.get(`/api/sessions/${session.id}/terminal/${failed.id}/log`)).status()).toBe(200);
    expect((await request.get(`/api/sessions/${session.id}/terminal/bnope/log`)).status()).toBe(404);
  } finally {
    await request.delete(`/api/sessions/${session.id}`);
  }
  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});

// A log or list read that fails while a command runs (a restart, a lost request) is made again: the output goes on.
test("terminal pane: a running command's output goes on after a failed read", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models as { id: string }[];
  test.skip(!models.some((m) => m.id === STAND_IN), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const ws = `${process.env.HOME}/.cache/keel-work/bun/e2e-ws/terminal-again-${Date.now().toString(36)}`;
  mkdirSync(ws, { recursive: true });
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Terminal reads again", workspace: ws } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const wait = (f: string) => `until [ -f ${f} ]; do sleep 0.1; done`;
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `script:calls ${JSON.stringify([{ name: "Bash", input: { command: `echo first line; ${wait("one")}; echo second line; ${wait("two")}`, run_in_background: true } }])}` } });
  const fail = async (path: RegExp) => {
    let done = () => {};
    const failed = new Promise<void>((r) => (done = r));
    await page.route(path, async (r) => { await r.fulfill({ status: 503, json: { error: "away for a moment" } }); done(); }, { times: 1 });
    await failed;
  };
  try {
    await page.goto(`/s/${session.id}`);
    await expect(page.getByTestId("turn-end")).toBeVisible({ timeout: 30_000 });
    await openPanel(page, "terminal");
    const row = page.getByTestId("term-entry");
    await row.getByTestId("term-toggle").click();
    const out = row.getByTestId("term-output");
    await expect(out).toContainText("first line");
    await fail(/\/terminal\/[^/]+\/log\?from=/);
    writeFileSync(join(ws, "one"), "");
    await expect(out).toContainText("second line", { timeout: 15_000 });
    // The list's own read: the row says that the command ended.
    await fail(/\/terminal$/);
    writeFileSync(join(ws, "two"), "");
    await expect(row).toHaveAttribute("data-state", "ok", { timeout: 15_000 });
  } finally {
    await request.delete(`/api/sessions/${session.id}`);
  }
});
