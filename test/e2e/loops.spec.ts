import { expect, test } from "./isolate.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { HAIKU, scriptBash, shoot, inHead, leaveHead, openPanel } from "./shots.ts";

// Feature: `/loop 10m <prompt>` in the composer makes a loop that runs now and
// again on its interval; the Loops panel lists it with its run history; it can
// be paused, run by hand and deleted. A calendar loop shows its next times.
test("loops: /loop, history, pause, run now, calendar", async ({ page, request }) => {
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const { session } = await (await request.post("/api/sessions", { data: { model: HAIKU } })).json();
  await page.goto(`/s/${session.id}`);

  await page.getByTestId("composer").fill("/loop 10m say only the word tick");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("loop-notice")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("turn-end")).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByTestId("background-button")).toContainText("1 loop");
  await shoot(page, "loops-01-first-run");

  await (await inHead(page, "background-button")).click();
  await expect(page.getByTestId("bg-loop")).toContainText("every 10 minutes");
  await shoot(page, "loops-02-background");
  await page.keyboard.press("Escape");
  await leaveHead(page);

  await page.getByTestId("loops-button").click();
  await expect(page.getByTestId("loops-panel")).toBeVisible();
  const item = page.getByTestId("loop-item").filter({ hasText: "say only the word tick" }).first();
  await item.click();
  await expect(page.getByTestId("loop-run")).toHaveCount(1);
  await shoot(page, "loops-03-panel");

  // Run by hand: a second run in the history.
  await item.hover();
  await item.getByTitle("Run now").click();
  await expect(page.getByTestId("loop-run")).toHaveCount(2, { timeout: 60_000 });
  await expect(page.getByTestId("loop-run").first()).not.toContainText("running", { timeout: 60_000 });

  // Pause.
  await item.hover();
  await item.getByTitle("Turn off").click();
  await expect(item).toContainText("paused");
  await shoot(page, "loops-04-paused");

  // A calendar loop made in the panel, in a session of its own.
  await page.getByTestId("new-loop-button").click();
  // The form's fields lie on the dialog's own white with a hairline round them (no grey well), and what a run
  // starts with is a line of quiet choices: the mode is no box beside the folder and the model.
  await page.mouse.move(5, 5);
  const look = (id: string) => page.getByTestId(id).evaluate((el) => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = "var(--line)";
    const s = getComputedStyle(el), line = getComputedStyle(probe).color;
    probe.remove();
    return { ground: s.backgroundColor, edge: s.borderTopColor === line ? "line" : s.borderTopColor };
  });
  expect(await look("new-loop-prompt")).toEqual({ ground: "rgba(0, 0, 0, 0)", edge: "line" });
  expect(await look("new-loop-mode")).toEqual({ ground: "rgba(0, 0, 0, 0)", edge: "rgba(0, 0, 0, 0)" });
  await shoot(page, "loops-04b-form");
  await page.getByTestId("new-loop-schedule").fill("weekdays 09:30");
  await page.getByTestId("new-loop-prompt").fill("Summarize yesterday's commits in this repository.");
  await page.getByRole("button", { name: "Create loop" }).click();
  await expect(page.getByTestId("loop-history")).toContainText("weekdays at 09:30");
  // Its times are in a named zone kept with it, shown beside them.
  await expect(page.getByTestId("loop-zone")).toHaveText(/\(\w+(\/[\w+-]+)*\)/);
  // Its next runs are on the 24-hour clock: no AM or PM after the time.
  await expect(page.getByTestId("loop-history")).toContainText(/next \w{3} 09:30,/);
  await expect(page.getByTestId("loop-history")).not.toContainText(/\d (AM|PM)\b/);
  await shoot(page, "loops-05-calendar");

  // Clean up: the loops end with the test.
  const { loops } = await (await request.get("/api/loops")).json();
  for (const l of loops) await request.delete(`/api/loops/${l.id}`);
  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});

const STAND_IN = "scripted:stand-in";

test("loops: a refusal retries once in a fresh context before alerting", async ({ request }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "requires the scripted provider");
  for (const [prompt, outcome] of [["script:refuse-unless-fresh", "ok"], ["script:refuse", "incomplete"]]) {
    const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Loop refusal" } })).json();
    const made = await request.post("/api/loops", { data: { session_id: session.id, name: "Retry loop", schedule: "webhook", prompt } });
    expect(made.status()).toBe(201);
    const { id } = await made.json();
    const run = () => request.post(`/api/loops/${id}/run`);
    const history = async () => (await (await request.get(`/api/loops/${id}/runs`)).json()).runs;
    const alerts = async () => ((await (await request.get("/api/alerts?limit=200")).json()).alerts as any[])
      .filter((a) => a.kind === "loop_failed" && a.data?.loop_id === id);
    try {
      expect((await run()).ok()).toBe(true);
      await expect.poll(async () => (await history())[0]?.outcome).toMatch(/^(ok|incomplete)$/);
      expect(await history()).toMatchObject([{ outcome, usage: { calls: 2 }, note: expect.stringContaining("Retried once in a fresh context.") }]);
      const { events } = await (await request.get(`/api/sessions/${session.id}/events`)).json();
      const replies = (events as any[]).filter((e) => e.kind === "assistant").map((e) => e.data);
      expect(replies.map((r) => r.stop)).toEqual(["refusal", outcome === "ok" ? "end_turn" : "refusal"]);
      if (outcome === "ok") {
        expect(replies[1].blocks).toContainEqual({ type: "text", text: "Finished the loop in a fresh context." });
        expect(await alerts()).toEqual([]);
      } else {
        await expect.poll(alerts).toMatchObject([{ title: "Loop did not finish: Retry loop", read: false }]);
        expect((await request.patch(`/api/loops/${id}`, { data: { prompt: "Say all is quiet." } })).ok()).toBe(true);
        expect((await run()).ok()).toBe(true);
        await expect.poll(async () => (await history())[0]?.outcome).toBe("ok");
        await expect.poll(alerts).toMatchObject([{ read: true }]);
      }
    } finally {
      await request.delete(`/api/loops/${id}`);
      await request.delete(`/api/sessions/${session.id}`);
    }
  }
});

// A calendar loop made with a time zone of its own keeps it: its times are
// that zone's wall clock, whatever zone the daemon runs in.
test("loops: a calendar loop keeps the time zone it is made with", async ({ page, request }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "requires the scripted provider");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Zoned loop" } })).json();
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tz = here === "Pacific/Auckland" ? "America/New_York" : "Pacific/Auckland";
  const made = await request.post("/api/loops", { data: { session_id: session.id, schedule: "every day at 09:30", prompt: "Report the plan for the day.", tz } });
  expect(made.status()).toBe(201);
  const loop = await made.json();
  expect(loop.tz).toBe(tz);
  const wall = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
  expect([loop.next_ms, ...loop.next_runs].map(wall)).toEqual(["09:30", "09:30", "09:30", "09:30"]);

  const bad = await request.post("/api/loops", { data: { session_id: session.id, schedule: "every day at 09:30", prompt: "Never made.", tz: "Mars/Olympus" } });
  expect(bad.status()).toBe(400);
  expect((await bad.json()).error).toContain("is not a time zone");
  expect((await (await request.get("/api/loops")).json()).loops.some((l: any) => l.prompt === "Never made.")).toBe(false);

  await page.goto(`/s/${session.id}`);
  await page.getByTestId("loops-button").click();
  await page.getByTestId("loop-item").filter({ hasText: "Report the plan for the day" }).first().click();
  await expect(page.getByTestId("loop-zone")).toContainText(`(${tz})`);
  await shoot(page, "loops-06-zone");
  await request.delete(`/api/loops/${loop.id}`);
});

// An edit is held to the limits a new loop is: a run cap that is not a whole
// number of at least 1, or a prompt over 8,000 characters, changes nothing.
test("loops: an edit keeps the limits of a new loop", async ({ request }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "requires the scripted provider");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Edited loop" } })).json();
  const loop = await (await request.post("/api/loops", { data: { session_id: session.id, schedule: "every day at 09:30", prompt: "Report the plan for the day.", max_runs: 5 } })).json();
  const read = async () => (await (await request.get(`/api/loops/${loop.id}/runs`)).json()).loop;
  const patch = (data: unknown) => request.patch(`/api/loops/${loop.id}`, { data });
  const before = await read();
  for (const data of [{ max_runs: 0 }, { max_runs: -2 }, { max_runs: 1.5 }, { prompt: "x".repeat(8001) }, { name: "Renamed", max_runs: 0 }]) {
    const r = await patch(data);
    expect(r.status(), JSON.stringify(data).slice(0, 40)).toBe(400);
    expect(await read()).toEqual(before);
  }
  expect((await (await patch({ max_runs: 3 })).json()).max_runs).toBe(3);
  expect((await (await patch({ max_runs: null })).json()).max_runs).toBeNull();
  expect((await (await patch({ prompt: "y".repeat(8000) })).json()).prompt).toHaveLength(8000);
  await request.delete(`/api/loops/${loop.id}`);
});

// A loop made in the panel says where its runs work and in what permission mode, the owner's
// default mode unless another is picked. A run that waits on the owner (an approval) says so on
// its row and in its history, the owner is alerted, and a run due meanwhile says why it was skipped.
test("loops: a panel loop names its folder and mode, and a run waiting on you says so", async ({ page, request }) => {
  test.setTimeout(180_000);
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "requires the scripted provider");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `loop-where-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  expect((await request.put("/api/permissions/settings", { data: { default_mode: "plan" } })).ok()).toBe(true);
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Loop host" } })).json();
  await page.goto(`/s/${session.id}`);
  await page.getByTestId("loops-button").click();
  await page.getByTestId("new-loop-button").click();
  // The owner's default mode is the one offered.
  await expect(page.getByTestId("new-loop-mode")).toHaveText("Plan");
  await page.getByTestId("new-loop-where").getByTestId("workspace-picker").click();
  await page.getByTestId("folder-find").fill(ws);
  await page.getByTestId("folder-find").press("Enter");
  await page.getByTestId("use-folder").click();
  await expect(page.getByTestId("new-loop")).toBeVisible();
  await page.getByTestId("new-loop-mode").click();
  await page.getByRole("option", { name: "Ask", exact: true }).click();
  await expect(page.getByTestId("new-loop-asks")).toBeVisible();
  await page.getByTestId("new-loop-schedule").fill("1m");
  await page.getByTestId("new-loop-prompt").fill(`Touch a file.\n${scriptBash("touch loop-ran.txt")}`);
  await shoot(page, "loops-06-new-where");
  await page.getByRole("button", { name: "Create loop" }).click();
  await expect(page.getByTestId("loop-mode")).toHaveText("Ask");
  await expect(page.getByTestId("loop-where")).toContainText(ws);
  const loop = (await (await request.get("/api/loops")).json()).loops.find((l: any) => l.prompt.startsWith("Touch a file."));
  expect((await (await request.get(`/api/sessions/${loop.session_id}`)).json()).session.workspace).toBe(ws);
  expect((await (await request.get(`/api/sessions/${loop.session_id}/permissions`)).json()).perm.mode).toBe("ask");

  // Its first run asks for the command: the row says it waits for the owner, who is alerted.
  const item = page.getByTestId("loop-item").filter({ hasText: "Touch a file." });
  await item.hover();
  await item.getByTitle("Run now").click();
  await expect(item.getByTestId("loop-item-state")).toContainText("waits for an approval from you", { timeout: 30_000 });
  await expect(page.locator('[data-testid="loop-run"][data-waits]')).toContainText("waits for an approval from you");
  await expect.poll(async () => (await (await request.get("/api/alerts")).json()).alerts.some((a: any) => a.kind === "approval" && a.session_id === loop.session_id)).toBe(true);
  // Another run by hand is not offered; the run due meanwhile (a minute after the loop was made)
  // is skipped, and says what the run before it waits on.
  await item.hover();
  await expect(item.getByTitle("Run now")).toHaveCount(0);
  await expect(page.getByTestId("loop-run-detail").first()).toHaveText("the previous run was still waiting for an approval from you", { timeout: 100_000 });
  await shoot(page, "loops-07-waits-on-you");

  for (const l of (await (await request.get("/api/loops")).json()).loops) await request.delete(`/api/loops/${l.id}`);
  const errors = (await (await request.get("/api/errors")).json()).errors;
  expect(errors.length, JSON.stringify(errors.slice(0, 3))).toBe(errorsBefore);
});

// The form says what a schedule means as it is typed: its words and its next three runs, or why it
// is refused (and Create waits for one it takes). A loop of its own runs on the model and effort the
// form names, and the made loop says them. The footer's Loops entry is named by its words, the count
// of loops that are on with it.
test("loops: the form reads the schedule as it is typed, with a model and an effort", async ({ page, request }) => {
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "requires the scripted provider");
  const backup = models.find((m: { id: string }) => m.id === "scripted:stand-in-backup");
  test.skip(!backup?.efforts?.includes("low"), "requires the scripted backup model with its efforts");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Form host" } })).json();
  // Only the browser's preview uses this clock. The last interval crosses midnight.
  await page.clock.setFixedTime(new Date(2026, 10, 23, 19, 12));
  await page.goto(`/s/${session.id}`);
  await page.getByTestId("loops-button").click();
  await page.getByTestId("new-loop-button").click();
  const form = page.getByTestId("new-loop");
  const when = page.getByTestId("new-loop-when");

  await page.getByTestId("new-loop-schedule").fill("weekdays 09:30");
  await expect(when).toContainText("weekdays at 09:30");
  await expect(when).toContainText(/next \w{3} 09:30, \w{3} 09:30, \w{3} 09:30/);
  await page.getByTestId("new-loop-schedule").fill("every 3 bananas");
  await expect(when).toHaveAttribute("data-bad", "");
  await expect(when).toContainText("is not a schedule");
  await expect(page.getByRole("button", { name: "Create loop" })).toBeDisabled();
  await page.getByTestId("new-loop-schedule").fill("2h");
  await expect(when).toContainText("every 2 hours · next 21:12, 23:12, Tue 01:12");
  await expect(when).not.toHaveAttribute("data-bad", "");

  // The model and the effort, offered as the model lists them.
  await form.getByTestId("model-picker").click();
  await page.getByPlaceholder("Search models").fill(backup.id);
  await page.locator('[data-group="exact"] [data-testid="model-option"]').click();
  await expect(form.getByTestId("model-picker")).toContainText(backup.name);
  await page.getByTestId("new-loop-effort").click();
  await page.getByRole("option", { name: "low", exact: true }).click();
  await page.getByTestId("new-loop-prompt").fill("Say only the word tock.");
  await shoot(page, "loops-08-form-preview");
  await page.getByRole("button", { name: "Create loop" }).click();
  await expect(page.getByTestId("loop-model")).toHaveText(`${backup.name} · low`);
  const loop = (await (await request.get("/api/loops")).json()).loops.find((l: any) => l.prompt === "Say only the word tock.");
  const made = (await (await request.get(`/api/sessions/${loop.session_id}`)).json()).session;
  expect(made.model).toBe(backup.id);
  expect(made.settings.effort).toBe("low");
  await shoot(page, "loops-09-made-on-model");
  // An effort the model does not list makes no loop.
  const bad = await request.post("/api/loops", { data: { schedule: "1h", prompt: "Never made.", model: backup.id, effort: "ludicrous" } });
  expect(bad.status()).toBe(400);
  expect((await (await request.get("/api/loops")).json()).loops.some((l: any) => l.prompt === "Never made.")).toBe(false);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("loops-button")).toHaveAccessibleName(/^Loops\. \d+ on$/);

  for (const l of (await (await request.get("/api/loops")).json()).loops) await request.delete(`/api/loops/${l.id}`);
  const errors = (await (await request.get("/api/errors")).json()).errors;
  expect(errors.length, JSON.stringify(errors.slice(0, 3))).toBe(errorsBefore);
});

// A loop can carry a gate: a command that runs first at each time, and the prompt runs only when it exits 0,
// with the command's output attached as data. A check that says no costs no model request and is counted in the
// loop's row. The checks are asked for by hand here ("Check now"), as the schedule would at each time.
test("loops: a gate that says no twice and yes once runs one prompt", async ({ page, request }) => {
  test.setTimeout(120_000);
  const { models } = await (await request.get("/api/models")).json();
  test.skip(!models.some((m: { id: string }) => m.id === STAND_IN), "requires the scripted provider");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `loop-gate-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Gate host" } })).json();
  await page.goto(`/s/${session.id}`);
  await page.getByTestId("loops-button").click();
  await page.getByTestId("new-loop-button").click();
  await page.getByTestId("new-loop-where").getByTestId("workspace-picker").click();
  await page.getByTestId("folder-find").fill(ws);
  await page.getByTestId("folder-find").press("Enter");
  await page.getByTestId("use-folder").click();
  // A gate is for a loop on an interval or a calendar: a self-paced one is offered none.
  await page.getByTestId("new-loop-schedule").fill("auto");
  await expect(page.getByTestId("new-loop-gate")).toHaveCount(0);
  await page.getByTestId("new-loop-schedule").fill("1m");
  await page.getByTestId("new-loop-prompt").fill("Say only the word tock.");
  // Says no the first two times, yes the third, and prints what it found.
  await page.getByTestId("new-loop-gate").fill('n=$(cat count 2>/dev/null || echo 0); echo $((n+1)) > count; test "$n" -ge 2 && echo "CHANGED after $n checks"');
  await shoot(page, "loops-10-new-gate");
  await page.getByRole("button", { name: "Create loop" }).click();
  await expect(page.getByTestId("loop-gate")).toContainText("count");
  const loop = (await (await request.get("/api/loops")).json()).loops.find((l: any) => l.prompt === "Say only the word tock.");
  expect(loop.gate).toContain("echo $((n+1))");
  const count = page.getByTestId("loop-gate-count");
  const item = page.getByTestId("loop-item").filter({ hasText: "Say only the word tock." });
  const check = async () => { await item.hover(); await item.getByTitle("Check now").click(); };

  await check();
  await expect(count).toContainText("1 check, 0 ran");
  await check();
  await expect(count).toContainText("2 checks, 0 ran");
  // Two checks that said no: no run, no message, no model request in the loop's session.
  const eventsOf = async () => (await (await request.get(`/api/sessions/${loop.session_id}/events`)).json()).events as any[];
  expect((await (await request.get(`/api/loops/${loop.id}/runs`)).json()).runs).toHaveLength(0);
  expect((await eventsOf()).filter((e) => e.kind === "user" || e.kind === "assistant")).toHaveLength(0);
  await shoot(page, "loops-11-gate-quiet");

  await check();
  await expect(count).toContainText("3 checks, 1 ran");
  await expect(page.getByTestId("loop-run")).toHaveCount(1);
  await expect(page.getByTestId("loop-run").first()).toContainText("finished", { timeout: 60_000 });
  const events = await eventsOf();
  expect(events.filter((e) => e.kind === "assistant")).toHaveLength(1);
  const prompt = events.find((e) => e.kind === "user")!.data.text as string;
  expect(prompt).toMatch(/^Say only the word tock\./);
  expect(prompt).toContain("<gate_output>\nCHANGED after 2 checks\n</gate_output>");
  await expect(item.getByTestId("loop-item-state")).toContainText("3 checks, 1 ran");
  await shoot(page, "loops-12-gate-ran");

  for (const l of (await (await request.get("/api/loops")).json()).loops) await request.delete(`/api/loops/${l.id}`);
  const errors = (await (await request.get("/api/errors")).json()).errors;
  expect(errors.length, JSON.stringify(errors.slice(0, 3))).toBe(errorsBefore);
});

// What a row can do is reached without a mouse too: by Tab from the row, and by a finger, where nothing hovers.
test("loops and tasks: a row's actions are reached by keyboard and by touch", async ({ page, request, browser, baseURL }) => {
  const { session } = await (await request.post("/api/sessions", { data: { model: HAIKU, title: "Row actions" } })).json();
  const { id } = await (await request.post("/api/loops", { data: { session_id: session.id, name: "Row actions loop", schedule: "10h", prompt: "Check later." } })).json();
  const enabled = async () => (await (await request.get(`/api/loops/${id}/runs`)).json()).loop.enabled;
  const tasks = async () => (await (await request.get(`/api/sessions/${session.id}/tasks`)).json()).tasks.length;
  for (const text of ["By keyboard", "By touch"]) await request.post(`/api/sessions/${session.id}/tasks`, { data: { text } });
  const ctx = await browser.newContext({ baseURL, viewport: { width: 1024, height: 1000 }, hasTouch: true, isMobile: true });
  try {
    await page.goto(`/s/${session.id}`);
    await openPanel(page, "tasks");
    const task = page.getByTestId("task-row").filter({ hasText: "By keyboard" });
    // (The pointer is off the rows, so what shows is the focus's doing.)
    await page.mouse.move(0, 0);
    await task.getByTestId("task-check").focus();
    for (const act of ["task-start", "task-remove"]) { await page.keyboard.press("Tab"); await expect(task.getByTestId(act)).toBeFocused(); }
    await page.keyboard.press("Enter");
    await expect.poll(tasks).toBe(1);
    await page.getByTestId("loops-button").click();
    const item = page.getByTestId("loop-item").filter({ hasText: "Row actions loop" });
    await item.click();
    await page.mouse.move(0, 0);
    // (By its name: a control that has the focus shows its title as a tip, and has none meanwhile.)
    for (const act of ["Run now", "Turn off"]) { await page.keyboard.press("Tab"); await expect(item.getByRole("button", { name: act })).toBeFocused(); }
    await page.keyboard.press("Enter");
    await expect.poll(enabled).toBe(false);

    const touch = await ctx.newPage();
    await touch.goto(`/s/${session.id}`);
    await openPanel(touch, "tasks");
    await touch.getByTestId("task-row").filter({ hasText: "By touch" }).getByTestId("task-remove").tap();
    await expect.poll(tasks).toBe(0);
    await touch.reload();
    await touch.getByTestId("loops-button").tap();
    await touch.getByTestId("loop-item").filter({ hasText: "Row actions loop" }).getByRole("button", { name: "Turn on" }).tap();
    await expect.poll(enabled).toBe(true);
  } finally {
    await ctx.close();
    await request.delete(`/api/loops/${id}`);
    await request.delete(`/api/sessions/${session.id}`);
  }
});

test("loops: on a phone the list and a loop or the form each take the whole sheet", async ({ browser, baseURL, request }) => {
  const { session } = await (await request.post("/api/sessions", { data: { model: HAIKU, title: "Loops on a phone" } })).json();
  const { id } = await (await request.post("/api/loops", { data: { session_id: session.id, name: "Phone loop", schedule: "10h", prompt: "Check later." } })).json();
  const ctx = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const wide = async (l: import("@playwright/test").Locator) => { await expect(l).toBeInViewport(); expect((await l.boundingBox())!.width).toBeGreaterThan(280); };
  try {
    const page = await ctx.newPage();
    await page.goto("/");
    await page.getByTestId("show-sidebar").tap();
    await page.getByTestId("loops-button").tap();
    const list = page.getByTestId("loop-list");
    await wide(list);
    await expect(page.getByTestId("loop-history")).toBeHidden();
    await shoot(page, "loops-10-phone-list");
    await page.getByTestId("new-loop-button").tap();
    await wide(page.getByTestId("new-loop-prompt"));
    await expect(list).toBeHidden();
    await shoot(page, "loops-11-phone-form");
    await page.getByTestId("loops-back").tap();
    await page.getByTestId("loop-item").filter({ hasText: "Phone loop" }).tap();
    await wide(page.getByTestId("loop-history"));
    await shoot(page, "loops-12-phone-history");
    await page.getByTestId("loops-back").tap();
    await wide(list);
  } finally {
    await ctx.close();
    await request.delete(`/api/loops/${id}`);
    await request.delete(`/api/sessions/${session.id}`);
  }
});
