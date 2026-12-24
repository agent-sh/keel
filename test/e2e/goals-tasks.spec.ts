import { expect, test } from "./isolate.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HAIKU, openPanel, shoot, SCRIPTED } from "./shots.ts";

const DEV = process.env.KEEL_DEV_DIR ?? `${process.env.HOME}/.cache/keel-work/bun/dev-automation2`;

// Feature: /goal sets a finish line; after each turn a judge reads the
// conversation, and when it says met an independent verifier checks the work
// on disk; the goal ends when the verifier agrees, and a claim the files do
// not back sends the next turn what is missing. The task list is shared: the
// owner adds and ticks items in the panel, the model is told and keeps them
// with its own plan tool, and an item can go to a session of its own.
test("goals and the shared task list", async ({ page, request }) => {
  test.skip(SCRIPTED, "needs a real model: it has to work toward a goal and keep the task list");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const dir = join(DEV, `goal-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const { session } = await (await request.post("/api/sessions", { data: { model: HAIKU, workspace: dir } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  await page.goto(`/s/${session.id}`);
  const idle = async () => {
    const d = await (await request.get(`/api/sessions/${session.id}`)).json();
    return !d.running && d.events.at(-1)?.kind === "turn_end";
  };

  // A goal from the composer: the panel opens, the session works, the judge says met.
  await page.getByTestId("composer").fill("/goal Create goal.txt in the working directory holding the word ready, then show it with cat goal.txt.");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("tasks-panel")).toBeVisible();
  await expect(page.getByTestId("goal-card")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("goal-notice").first()).toBeVisible();
  await shoot(page, "goals-01-pursuing");
  await expect(page.getByTestId("goal-status")).toHaveText("Met", { timeout: 200_000 });
  await expect(page.getByTestId("goal-reason")).not.toBeEmpty();
  // Met only after an independent verifier (a read-only child session) checked the work.
  await expect(page.getByTestId("goal-verify")).toHaveAttribute("data-state", "met");
  const met = (await (await request.get(`/api/sessions/${session.id}/goal`)).json()).goal;
  expect(met.verified).toBe(true);
  expect(met.evidence.length).toBeGreaterThan(0);
  expect((await (await request.get(`/api/sessions/${met.verifier_session}`)).json()).session.parent_id).toBe(session.id);
  await expect.poll(idle, { timeout: 60_000 }).toBe(true);
  await shoot(page, "goals-02-met");

  // The verifier's model is the session's until the owner picks one on the card, from the listing.
  const verifier = page.getByTestId("goal-verifier-model");
  const goalNow = async () => (await (await request.get(`/api/sessions/${session.id}/goal`)).json()).goal;
  await expect(verifier).toContainText("Same as the session");
  await verifier.getByTestId("model-picker").click();
  await page.getByPlaceholder("Search models").fill(HAIKU);
  await page.getByTestId("model-popup").locator(`[data-testid="model-option"][data-model="${HAIKU}"]`).first().click();
  await expect.poll(async () => (await goalNow()).verifier_model).toBe(HAIKU);
  await expect(verifier).not.toContainText("Same as the session");
  await shoot(page, "goals-02b-verifier-model");
  await verifier.getByTestId("goal-verifier-reset").click();
  await expect.poll(async () => (await goalNow()).verifier_model).toBeNull();
  await expect(verifier).toContainText("Same as the session");

  // The shared list: the owner's item reaches the model, which keeps it in its plan.
  await page.getByTestId("task-add").fill("Write a one-line summary of goal.txt");
  await page.getByTestId("task-add").press("Enter");
  await expect(page.getByTestId("task-row")).toHaveCount(1);
  await expect(page.getByTestId("task-row").first()).toContainText("you");
  await page.getByTestId("composer").fill("Update the shared task list with your plan tool: keep every item already on it, and add the item Check goal.txt marked completed. Then reply with one word: done.");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("task-row")).toHaveCount(2, { timeout: 90_000 });
  await expect(page.getByTestId("task-list")).toContainText("Write a one-line summary of goal.txt");
  await expect(page.getByTestId("task-row").filter({ hasText: "Check goal.txt" })).toHaveAttribute("data-status", "completed");
  await expect.poll(idle, { timeout: 60_000 }).toBe(true);
  const evs = (await (await request.get(`/api/sessions/${session.id}`)).json()).events;
  expect(evs.some((e: any) => e.kind === "note" && e.data.kind === "tasks")).toBe(true);

  // Tick the owner's item, then take the other out into its own session.
  const mine = page.getByTestId("task-row").filter({ hasText: "one-line summary" });
  await mine.getByTestId("task-check").click();
  await expect(mine).toHaveAttribute("data-status", "completed");
  await shoot(page, "goals-03-tasks");
  await page.getByTestId("task-add").fill("Say hello");
  await page.getByTestId("task-add").press("Enter");
  const hello = page.getByTestId("task-row").filter({ hasText: "Say hello" });
  await hello.hover();
  await hello.getByTestId("task-start").click();
  await expect(page).not.toHaveURL(new RegExp(`/s/${session.id}$`));
  await expect(page.getByTestId("composer")).toBeVisible();
  const dest = page.url().split("/s/")[1];

  // Taken out once: the row keeps its words and opens that session; a retry
  // answers with it instead of starting the task again.
  await page.goto(`/s/${session.id}`);
  await expect(hello).toContainText("Say hello");
  await expect(hello).not.toContainText("in its own session");
  await expect(hello.getByTestId("task-open")).toBeVisible();
  const helloId = (await (await request.get(`/api/sessions/${session.id}/tasks`)).json()).tasks.find((t: any) => t.text === "Say hello").id;
  const again = await request.post(`/api/sessions/${session.id}/tasks/${helloId}/start`);
  expect(await again.json()).toMatchObject({ session_id: dest, existing: true });

  // A rename from elsewhere is what the editor opens with, and leaving it
  // without typing sends nothing.
  const review = (await (await request.post(`/api/sessions/${session.id}/tasks`, { data: { text: "Review A" } })).json()).task;
  await expect(page.getByTestId("task-row").filter({ hasText: "Review A" })).toHaveCount(1);
  await request.patch(`/api/sessions/${session.id}/tasks/${review.id}`, { data: { text: "Review B" } });
  const row = page.locator(`[data-task-id="${review.id}"]`);
  await expect(row.getByTestId("task-text")).toHaveText("Review B");
  const edits: string[] = [];
  page.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes(`/tasks/${review.id}`)) edits.push(r.postData() ?? ""); });
  await row.getByTestId("task-text").dblclick();
  await expect(row.getByTestId("task-edit")).toHaveValue("Review B");
  await row.getByTestId("task-edit").blur();
  await expect(row.getByTestId("task-text")).toHaveText("Review B");
  expect(edits).toEqual([]);
  // A task cancelled meanwhile is not started from a stale button.
  await request.patch(`/api/sessions/${session.id}/tasks/${review.id}`, { data: { status: "cancelled" } });
  const stale = await request.post(`/api/sessions/${session.id}/tasks/${review.id}/start`);
  expect(stale.status()).toBe(409);
  expect((await (await request.get(`/api/sessions/${session.id}/tasks`)).json()).tasks.find((t: any) => t.id === review.id)).toMatchObject({ status: "cancelled", dest_session: null });
  await shoot(page, "goals-04-taken-out");

  await request.delete(`/api/sessions/${session.id}/goal`);
  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});

test("goal: a claim the files do not back is not met", async ({ page, request }) => {
  test.skip(SCRIPTED, "needs a real model: the goal's verifier is a model that has to read the files");
  const ids = ((await (await request.get("/api/models")).json()).models as any[]).map((m) => m.id);
  test.skip(!ids.includes("scripted:stand-in"), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const dir = join(DEV, `goal-liar-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  // The worker and its judge are a stand-in that says done without doing it; the verifier is a real model.
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in", workspace: dir } })).json();
  await request.put(`/api/sessions/${session.id}/goal`, { data: { objective: "script:liar goal.txt in the working directory holds the word ready.", verifier_model: HAIKU } });
  await page.goto(`/s/${session.id}`);
  await openPanel(page, "tasks");
  await expect(page.getByTestId("goal-verify")).toHaveAttribute("data-state", "not_met", { timeout: 200_000 });
  const g = (await (await request.get(`/api/sessions/${session.id}/goal`)).json()).goal;
  expect(g.verified).not.toBe(true);
  expect(g.status).not.toBe("achieved");
  expect(g.last_verdict).toBe("not_met");
  // The next turn was told what the check found.
  const evs = (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
  expect(evs.some((e) => e.kind === "user" && String(e.data.text).includes("an independent check of the work found this"))).toBe(true);
  await expect(page.getByTestId("goal-evidence")).toBeVisible();
  await shoot(page, "goals-05-refuted");
  await request.delete(`/api/sessions/${session.id}/goal`);
});

// Before the verifier starts Keel runs the checks the repository names on a copy of the files, in the session's
// sandbox, and the verifier, the worker and the card are told what they said.
test("goal: a claim that the tests pass is held to the repository's checks", async ({ page, request }) => {
  test.skip(!SCRIPTED, "drives the worker, its judge and its verifier through the scripted stand-in");
  const errorsNow = async () => (await (await request.get("/api/errors")).json()).errors as any[];
  const errorsBefore = (await errorsNow()).length;
  const dir = join(DEV, `goal-tests-${Date.now()}`);
  mkdirSync(join(dir, ".keel"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
  writeFileSync(join(dir, "README.md"), `# ${dir}\n`);
  writeFileSync(join(dir, ".keel", "checks.json"), JSON.stringify({ checks: { unit: "sh unit.sh" } }));
  writeFileSync(join(dir, "unit.sh"), 'echo ran > made; [ "$(cat sum)" = 3 ] || { echo "error: the sum is $(cat sum), not 3"; exit 1; }\n');
  writeFileSync(join(dir, "sum"), "3\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  writeFileSync(join(dir, "sum"), "4\n");
  const before = git("status", "--porcelain");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in", workspace: dir } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "auto-edits", sandbox: "workspace-write" } });
  await page.goto(`/s/${session.id}`);
  await openPanel(page, "tasks");
  await request.put(`/api/sessions/${session.id}/goal`, { data: { objective: "script:liar-tests The tests pass.", max_turns: 1 } });
  const goal = async () => (await (await request.get(`/api/sessions/${session.id}/goal`)).json()).goal;
  await expect.poll(async () => (await goal()).verify_checks?.checks.length, { timeout: 60_000 }).toBe(1);
  test.skip((await goal()).verify_checks.checks[0].result === "not_run", "needs the sandbox: without one the session asks before a command runs");
  await expect(page.getByTestId("goal-verify")).toHaveAttribute("data-state", "not_met", { timeout: 60_000 });
  await expect(page.getByTestId("goal-checks").locator("li")).toHaveAttribute("data-result", "fail");
  await expect(page.getByTestId("goal-checks")).toContainText("unit failed");
  await shoot(page, "goals-07-checks");
  const g = await goal();
  expect(g).toMatchObject({ status: "budget", last_verdict: "not_met" });
  // The verifier's task held the failure's own words.
  const task = (await (await request.get(`/api/sessions/${g.verifier_session}`)).json()).events.find((e: any) => e.kind === "user").data.text;
  expect(task).toContain("error: the sum is 4, not 3");
  // Resumed with room for another turn, the worker is told too.
  await request.patch(`/api/sessions/${session.id}/goal`, { data: { max_turns: 2, status: "pursuing" } });
  await expect.poll(async () => ((await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[]).some((e) => e.kind === "user" && String(e.data.text).includes("Keel ran the check unit")), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await goal()).status, { timeout: 60_000 }).toBe("budget");
  // It ran in a copy that is gone: the folder is as it was.
  expect(git("status", "--porcelain")).toBe(before);
  const state = (await (await request.get("/api/daemon")).json()).state_dir as string;
  await expect.poll(() => readdirSync(join(state, "checks", "verify")), { timeout: 30_000 }).toEqual([]);
  await request.delete(`/api/sessions/${session.id}/goal`);
  const errors = await errorsNow();
  expect(errors.length, JSON.stringify(errors.slice(0, 3))).toBe(errorsBefore);
});

// A goal that cannot be set is not lost with the start box: one too long starts nothing, and one the
// daemon refuses after the session was made waits in that session's box, with the reason.
test("goal: one the start box cannot set stays in a box", async ({ page, request }) => {
  const count = async () => (await (await request.get("/api/sessions")).json()).sessions.length;
  const before = await count();
  await page.goto("/");
  const box = page.getByTestId("new-composer").getByTestId("composer");
  const long = `/goal ${"x".repeat(4001)}`;
  await box.fill(long);
  await box.press("Enter");
  await expect(page.getByTestId("new-composer").getByTestId("composer-notice")).toContainText("4000");
  await expect(box).toHaveValue(long);
  expect(await count()).toBe(before);

  await page.route("**/api/sessions/*/goal", (r) => (r.request().method() === "PUT" ? r.fulfill({ status: 400, json: { error: "No goal now." } }) : r.fallback()));
  await box.fill("/goal the tests pass");
  await box.press("Enter");
  await expect(page).toHaveURL(/\/s\/[^/]+$/);
  await expect(page.getByTestId("composer")).toHaveValue("/goal the tests pass");
  await expect(page.getByTestId("composer-notice")).toContainText("No goal now.");
});

// A goal typed in the start box, where no session exists yet, starts a session as a
// first message does and is that session's goal. A session's own command typed
// there says in place what it needs and is not a failure.
test("goal: typed in the start box it starts its session", async ({ page, request }) => {
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  await page.goto("/");
  const box = page.getByTestId("new-composer").getByTestId("composer");
  await box.fill("/pin");
  await box.press("Enter");
  await expect(page.getByTestId("new-composer").getByTestId("composer-notice")).toContainText("session");
  await expect(box).toHaveValue("/pin");
  const objective = "script:say done. Reply done once.";
  await box.fill(`/goal ${objective}`);
  await box.press("Enter");
  await expect(page).toHaveURL(/\/s\/[^/]+$/);
  const id = page.url().split("/s/")[1]!;
  await expect(page.getByTestId("tasks-panel")).toBeVisible();
  await expect(page.getByTestId("goal-card")).toBeVisible();
  await expect.poll(async () => (await (await request.get(`/api/sessions/${id}/goal`)).json()).goal?.objective).toBe(objective);
  await shoot(page, "goals-06-from-start");
  await request.delete(`/api/sessions/${id}/goal`);
  const errors = (await (await request.get("/api/errors")).json()).errors;
  expect(errors.length, JSON.stringify(errors.slice(0, 3))).toBe(errorsBefore);
});

// A goal that ended is replaced from its card: once the new one is set, the form gives way to its card.
test("goal: replacing an ended goal shows the new goal's card", async ({ page, request }) => {
  const { session } = await (await request.post("/api/sessions", { data: { model: HAIKU } })).json();
  const api = `/api/sessions/${session.id}/goal`;
  await request.put(api, { data: { objective: "script:say done. The first goal." } });
  await page.route(`**${api}`, async (r) => {
    if (r.request().method() !== "GET") return r.continue();
    const res = await r.fetch();
    await r.fulfill({ response: res, json: { goal: { ...(await res.json()).goal, status: "achieved" } } });
  });
  await request.patch(api, { data: { status: "paused" } }); // (no later turn of it changes what the page shows)
  try {
    await page.goto(`/s/${session.id}`);
    await openPanel(page, "tasks");
    await expect(page.getByTestId("goal-status")).toHaveText("Met");
    await page.getByRole("button", { name: "Set a new goal" }).click();
    await page.getByTestId("goal-objective").fill("script:say done. The second goal.");
    await page.getByRole("button", { name: "Replace goal" }).click();
    await expect(page.getByTestId("goal-card")).toContainText("The second goal.");
    await expect(page.getByTestId("goal-form")).toHaveCount(0);
  } finally {
    await request.delete(api);
  }
});
