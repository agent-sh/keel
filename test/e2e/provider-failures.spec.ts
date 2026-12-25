import { expect, test, type Page } from "./isolate.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_KEY, FAKE_MODEL, startFake } from "./fixtures/fake-endpoint.ts";
import { exited, ownDaemon } from "./peer.ts";
import { boxTools, closeBoxTools, endsAre, shoot } from "./shots.ts";

// Feature: what the owner sees when the provider fails or stops early. A real
// model cannot be made to do these on demand, so the scripted stand-in
// provider (src/providers/scripted.ts, listed only when the daemon runs with
// KEEL_SCRIPTED_PROVIDER=1) plays each one: a 429 with retry-after and a 529
// (countdown, then the answer), a dropped stream (its half reply is gone), a
// reply cut at the output limit inside a tool call and a pause_turn (both go on
// in the same turn), a refusal (the card, then a retry on another model), a
// request too long for the window and a context that fills up (compaction).
const STAND_IN = "scripted:stand-in";
// The counted retries (src/engine/retry.ts RETRY.max): the answers a request takes before its turn moves.
const RETRY_MAX = 10;

// An overloaded model (a 529, a 503, a stream's serviceUnavailable) is at capacity, not down and not
// broken: the turn keeps trying past the counted retries until it has room, and the burst is one
// Errors row for its cause, whichever form each answer took.
test("a burst of overloaded answers longer than the retries is waited out and is one row", async () => {
  test.setTimeout(90_000);
  // (On a daemon whose longest wait is short: a wait the provider asks for that is shorter than the growing one does not replace it.)
  const state = join(process.env.HOME!, ".cache/keel-work/bun/e2e-state", `overloaded-burst-${Date.now()}`);
  mkdirSync(state, { recursive: true });
  const d = await ownDaemon(state, 0, { KEEL_RETRY_WAIT_MAX_MS: "1000" });
  const api = (path: string, body?: unknown) =>
    fetch(d.url + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).then((r) => r.json() as any);
  try {
    const { session } = await api("/api/sessions", { model: STAND_IN, title: "Overloaded burst" });
    await api(`/api/sessions/${session.id}/messages`, { text: "script:overloaded-burst" });
    const events = async () => (await api(`/api/sessions/${session.id}`)).events as any[];
    await expect.poll(async () => (await events()).some((e) => e.kind === "turn_end"), { timeout: 60_000 }).toBe(true);
    const evs = await events();
    expect(evs.filter((e) => e.kind === "error").map((e) => e.data.message)).toEqual([]);
    expect(evs.filter((e) => e.kind === "assistant").at(-1)?.data.blocks.find((b: any) => b.type === "text")?.text).toBe("Answered after the burst passed.");
    const rows = ((await api(`/api/errors?session=${session.id}`)).errors as any[]).filter((r) => /unable to process/.test(r.message));
    // One row for the cause, whichever form each answer took.
    expect(rows.map((r) => r.count)).toEqual([12]);
  } finally {
    d.proc.kill("SIGKILL");
    await exited(d.proc);
    rmSync(state, { recursive: true, force: true });
  }
});

// Past the counted retries with the engine's own backoff, on a daemon whose longest wait is a
// second (KEEL_RETRY_WAIT_MAX_MS) so the spec is quick: the waits stay under it and the turn goes
// on; an agent that waits that long is told to the session that started it, once, while it still
// tries; and only a wait the provider asked for, over the longest, ends the turn with that time.
test("an overloaded model past the counted retries: the turn goes on, an agent's parent hears, an asked wait ends it", async () => {
  test.setTimeout(120_000);
  const state = join(process.env.HOME!, ".cache/keel-work/bun/e2e-state", `overloaded-${Date.now()}`);
  mkdirSync(state, { recursive: true });
  const d = await ownDaemon(state, 0, { KEEL_RETRY_WAIT_MAX_MS: "1000" });
  const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    fetch(d.url + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).then((r) => r.json() as any);
  const events = async (id: string) => (await api(`/api/sessions/${id}`)).events as any[];
  const ended = async (id: string) => (await events(id)).some((e) => e.kind === "turn_end");
  const text = (evs: any[]) => evs.filter((e) => e.kind === "assistant").at(-1)?.data.blocks.find((b: any) => b.type === "text")?.text;
  try {
    // No wait asked for, twelve times: past the count, every wait at most the longest, then the answer.
    const { session: one } = await api("/api/sessions", { model: STAND_IN, title: "Long overload" });
    await api(`/api/sessions/${one.id}/messages`, { text: "script:overloaded-long" });
    await expect.poll(() => ended(one.id), { timeout: 60_000 }).toBe(true);
    const evs = await events(one.id);
    expect(evs.filter((e) => e.kind === "error").map((e) => e.data.message)).toEqual([]);
    expect(text(evs)).toBe("Answered after a long overload.");
    const rows = ((await api(`/api/errors?session=${one.id}`)).errors as any[]).filter((r) => /529 overloaded/.test(r.message));
    expect(rows.map((r) => r.count)).toEqual([12]);
    expect(rows[0].context.wait_ms).toBeLessThanOrEqual(1000);

    // An agent that waits as long: its parent is told once that it still waits, and it reports when the model has room.
    const { session: lead } = await api("/api/sessions", { model: STAND_IN, title: "Coordinator" });
    await api(`/api/sessions/${lead.id}/permissions`, { mode: "full-auto" }, "PUT");
    await api(`/api/sessions/${lead.id}/messages`, { text: `script:calls ${JSON.stringify([{ name: "spawn_agent", input: { message: "Busy worker\nscript:overloaded-long", isolation: "none" } }])}` });
    const told = async () => (await events(lead.id)).filter((e) => e.kind === "user" && JSON.stringify(e.data).includes("still waiting on a model at capacity"));
    await expect.poll(async () => (await told()).length, { timeout: 60_000 }).toBe(1);
    expect(JSON.stringify((await told())[0].data)).toMatch(/Busy worker[^]*waited \d+ s for scripted:stand-in, which answers that it is overloaded; it keeps trying/);
    await expect.poll(async () => ((await api(`/api/sessions/${lead.id}/agents`)).agents as any[])[0]?.status, { timeout: 60_000 }).toBe("completed");
    expect((await told()).length).toBe(1);

    // A wait the provider asks for, longer than a turn waits: the turn ends with the time it named.
    const { session: two } = await api("/api/sessions", { model: STAND_IN, title: "Asked to wait" });
    await api(`/api/sessions/${two.id}/messages`, { text: "script:overloaded-asks" });
    await expect.poll(() => ended(two.id), { timeout: 30_000 }).toBe(true);
    expect((await events(two.id)).filter((e) => e.kind === "error").map((e) => e.data.message).join("")).toMatch(/the provider asked to wait until \d\d:\d\d/);
  } finally {
    d.proc.kill("SIGKILL");
    await exited(d.proc);
    rmSync(state, { recursive: true, force: true });
  }
});

// A session with a fallback model whose own model stays overloaded past the counted retries (the
// stand-in keeps no cache Keel can count on, so waiting keeps nothing): the turn goes on on the
// fallback with one note, the session's model stays its own, and the next turn tries it first.
// Without a fallback the same overload is waited out (the test above).
test("an overloaded model moves the turn to the session's fallback, and the next turn tries the model first", async ({ page }) => {
  test.setTimeout(120_000);
  const state = join(process.env.HOME!, ".cache/keel-work/bun/e2e-state", `overloaded-fallback-${Date.now()}`);
  mkdirSync(state, { recursive: true });
  const d = await ownDaemon(state, 0, { KEEL_RETRY_WAIT_MAX_MS: "1000" });
  const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    fetch(d.url + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).then((r) => r.json() as any);
  try {
    const { session } = await api("/api/sessions", { model: STAND_IN, title: "Overloaded with a fallback" });
    await api(`/api/sessions/${session.id}`, { settings: { fallback: "scripted:stand-in-backup" } }, "PATCH");
    await page.goto(`${d.url}/s/${session.id}`);
    await expect((await boxTools(page)).getByTestId("fallback-chip")).toContainText("Scripted backup");
    await closeBoxTools(page);
    const composer = page.getByTestId("composer");
    await composer.fill("script:overloaded-long");
    await composer.press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(1, { timeout: 60_000 });
    await expect(page.getByTestId("note").filter({ hasText: "overloaded" })).toContainText(/Scripted stand-in has answered that it is overloaded for \d+ s\. This turn continues on Scripted backup; the next turn tries Scripted stand-in first\./);
    await expect(page.getByTestId("assistant-text").last()).toHaveText("The backup model took the request.");
    await shoot(page, "failures-overloaded-fallback");
    const first = (await api(`/api/sessions/${session.id}`)).events as any[];
    expect(first.filter((e) => e.kind === "error").map((e) => e.data.message)).toEqual([]);
    expect(first.filter((e) => e.kind === "assistant").map((e) => e.data.model)).toEqual(["scripted:stand-in-backup"]);
    // Moved at the counted retries, not after the twelve answers the overload lasts.
    const rows = ((await api(`/api/errors?session=${session.id}`)).errors as any[]).filter((r) => /529 overloaded/.test(r.message));
    expect(rows.map((r) => r.count)).toEqual([RETRY_MAX]);
    expect(((await api(`/api/sessions/${session.id}`)).session as any).model).toBe(STAND_IN);

    await composer.fill("And now?");
    await composer.press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(2, { timeout: 30_000 });
    const both = (await api(`/api/sessions/${session.id}`)).events as any[];
    expect(both.filter((e) => e.kind === "turn_start").map((e) => e.data.model)).toEqual([STAND_IN, STAND_IN]);
    expect(both.filter((e) => e.kind === "assistant").map((e) => e.data.model)).toEqual(["scripted:stand-in-backup", STAND_IN]);
  } finally {
    d.proc.kill("SIGKILL");
    await exited(d.proc);
    rmSync(state, { recursive: true, force: true });
  }
});

async function send(page: Page, text: string, ends: number) {
  const composer = page.getByTestId("composer");
  await composer.fill(text);
  await composer.press("Enter");
  // Counted in the session's events: the page draws only the blocks near its view, so a long reply
  // leaves the footers of the turns far above it out of the page.
  const id = new URL(page.url()).pathname.split("/").pop();
  await expect.poll(async () => ((await (await page.request.get(`/api/sessions/${id}`)).json()).events as any[]).filter((e) => e.kind === "turn_end").length, { timeout: 30_000 }).toBe(ends);
  await expect(page.getByTestId("turn-end").last()).toBeVisible();
}

// A reply with no answer in it is asked again; a model that never answers ends the turn as Failed, with the
// reason, an alert and a Resume. The switch in Settings > Models leaves the extra requests out.
test("a reply with no answer is asked again, and a turn that gets none reads Failed", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models.map((m: any) => m.id);
  test.skip(!models.includes(STAND_IN), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Silent model" } })).json();
  const events = async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
  try {
    await page.goto(`/s/${session.id}`);
    await send(page, "script:no-answer", 1);
    await expect(page.getByTestId("harness-note").last()).toContainText("Your last reply was empty");
    await expect(page.getByTestId("assistant-text")).toHaveText(["Answered when asked again."]);
    await expect(page.getByTestId("turn-reason")).toHaveCount(0);
    await shoot(page, "failures-no-answer-recovered");

    await send(page, "script:text-call", 2);
    await expect(page.getByTestId("turn-reason").last()).toHaveText("Failed: no answer");
    await expect(page.getByTestId("note").last()).toContainText(/gave no answer in 3 tries: its last reply wrote a tool call as text, so the call did not run/);
    await expect(page.getByTestId("resume")).toBeVisible();
    expect((await events()).filter((e) => e.kind === "tool_result")).toEqual([]);
    await expect.poll(async () => ((await (await request.get("/api/alerts")).json()).alerts as any[]).filter((a) => a.session_id === session.id).map((a) => a.title)).toContain("No answer: Silent model");
    await shoot(page, "failures-no-answer");
    await page.getByTestId("resume").click();
    await expect.poll(async () => (await events()).filter((e) => e.kind === "turn_end").map((e) => e.data.reason)).toEqual(["end_turn", "no_answer", "no_answer"]);

    await page.goto("/settings/models");
    await page.getByTestId("ask-again").click();
    await expect.poll(async () => (await (await request.get("/api/settings")).json()).settings.sessions.ask_again).toBe(false);
    await shoot(page, "settings-ask-again");
    await page.goto(`/s/${session.id}`);
    const before = (await events()).filter((e) => e.kind === "assistant").length;
    await send(page, "script:text-call", 4);
    expect((await events()).filter((e) => e.kind === "assistant").length).toBe(before + 1);
  } finally {
    await request.patch("/api/settings", { data: { sessions: { ask_again: true } } });
    await request.delete(`/api/sessions/${session.id}`);
  }
});

test("retries, continuation, refusal and compaction as the owner sees them", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models.map((m: any) => m.id);
  test.skip(!models.includes(STAND_IN), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");

  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN } })).json();
  // The cut-call case runs a command; approvals have their own e2e.
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  await page.goto(`/s/${session.id}`);
  const composer = page.getByTestId("composer");
  const texts = page.getByTestId("assistant-text");

  // 429 with retry-after 4 s: the provider's message, a countdown and the attempt.
  await composer.fill("script:rate-limit");
  await composer.press("Enter");
  const retrying = page.getByTestId("retrying");
  await expect(retrying).toContainText("429 rate limited");
  await expect(retrying).toContainText(/retrying in [1-4]s, attempt 1 of 9/);
  // The retry waits in the account's line (src/providers/admission.ts), and says so beside the countdown.
  await expect(retrying.getByTestId("retry-limit")).toHaveText("Waits for the account's limit");
  await shoot(page, "failures-01-retry-countdown");
  await expect(texts.last()).toHaveText("Answered after the rate limit passed.", { timeout: 15_000 });
  await expect(retrying).toHaveCount(0);

  // 529 twice: backoff without retry-after, attempt 2 shown.
  await composer.fill("script:overloaded");
  await composer.press("Enter");
  await expect(retrying).toContainText(/attempt 2, until the model has room/, { timeout: 5_000 });
  await expect(texts.last()).toHaveText("Answered after the overload passed.", { timeout: 15_000 });

  // A model slow to start: the line over the box says what the turn waits on, with its clock.
  await composer.fill("script:slow");
  await composer.press("Enter");
  await expect(page.getByTestId("dock-action")).toContainText(/Calling the model\s*2s/);
  await expect(texts.last()).toHaveText("Answered after a slow start.", { timeout: 15_000 });

  // Connected but no output yet (only keep-alives): said apart from the network wait.
  await composer.fill("script:quiet");
  await composer.press("Enter");
  await expect(page.getByTestId("dock-action")).toContainText(/The model is answering\s*2s/);
  await shoot(page, "failures-03-connected-quiet");
  await expect(texts.last()).toHaveText("Answered after a quiet start.", { timeout: 15_000 });

  // A dropped stream: the half reply is shown while it streams, then dropped.
  await composer.fill("script:drop");
  await composer.press("Enter");
  await expect(page.getByTestId("transcript")).toContainText("This half reply");
  await expect(texts.last()).toHaveText("The whole reply, after the dropped stream.", { timeout: 15_000 });
  await expect(page.getByTestId("transcript")).not.toContainText("This half reply");

  // Cut at the output limit inside a tool call: the whole call before it runs,
  // the cut one is kept but never run, and the turn goes on after a harness note.
  await send(page, "script:cut", 6);
  await expect(page.getByTestId("harness-note").last()).toContainText("cut off at the output limit");
  await expect(texts.last()).toHaveText("Part two, continued after the cut.");
  // The two calls are one step of the rail: its line counts them, and it opens to both.
  await expect(page.getByTestId("work-step").last()).toHaveAttribute("data-calls", "2");
  const results = (await (await request.get(`/api/sessions/${session.id}`)).json()).events.filter((e: any) => e.kind === "tool_result").flatMap((e: any) => e.data.results);
  expect(results.find((r: any) => r.tool_use_id.startsWith("whole-")).content).toContain("first-ran");
  expect(results.find((r: any) => r.tool_use_id.startsWith("cut-")).content).toContain("Not run: this call was cut at the output limit");

  // pause_turn: the same request goes on, one turn, two replies.
  await send(page, "script:pause", 7);
  await expect(texts.nth(-2)).toHaveText("Paused at a server tool.");
  await expect(texts.last()).toHaveText("Resumed after the pause.");
  await shoot(page, "failures-02-continued");

  // A provider that asks to wait longer than a turn waits: no early retry, the
  // turn ends with the time it named.
  await send(page, "script:rate-limit-long", 8);
  await expect(page.getByTestId("turn-error").last()).toContainText(/asked to wait until \d\d:\d\d/);
  // The turn goes on by itself when the wait is over: its footer says it waits, not that it failed.
  await expect(page.getByTestId("turn-end").last()).toContainText("Waiting for the provider");

  // A refusal: the card with the category and explanation, then a retry on another listed model.
  await send(page, "script:refuse", 9);
  const card = page.getByTestId("refusal");
  await expect(card).toContainText("The model declined this request");
  await expect(card).toContainText("cyber");
  await expect(card).toContainText("Scripted refusal for the test.");
  await expect(page.getByTestId("turn-end").last()).toContainText("Declined");
  await shoot(page, "failures-03-refusal");
  await card.getByTestId("model-picker").click();
  await page.getByPlaceholder("Search models").fill("Scripted backup");
  await page.getByRole("option", { name: /Scripted backup/ }).first().click();
  await card.getByRole("button", { name: "Retry on it" }).click();
  // The retry is a model switch like the picker's: a warm cache worth less than the owner's amount to read again is not asked about.
  await expect(page.getByTestId("confirm")).toHaveCount(0);
  await expect(texts.last()).toHaveText("The backup model took the request.", { timeout: 15_000 });
  await endsAre(page, 10, 5_000);

  // A new session for the window: a request too long compacts what came before
  // the prompt and goes on (the prompt itself is sent whole after the summary).
  // Its compaction line is set low, so one long reply reaches it.
  const { session: s2 } = await (await request.post("/api/sessions", { data: { model: STAND_IN } })).json();
  await request.patch(`/api/sessions/${s2.id}`, { data: { settings: { compact_at: 6_800 } } });
  await page.goto(`/s/${s2.id}`);
  await send(page, "Hello.", 1);
  await send(page, "script:overflow", 2);
  await expect(page.getByTestId("compacted")).toContainText("Context compacted automatically");
  await expect(texts.last()).toHaveText("Answered after compacting to fit.");

  // A long reply takes the context past its compaction line: the meter says
  // where that is, and the next turn compacts before its request.
  await send(page, "script:fill", 3);
  await (await boxTools(page)).getByTestId("context-meter").click();
  const context = page.getByTestId("context-popup");
  await expect(context).toContainText("of 64k tokens");
  await expect(context).toContainText("Compaction threshold · 6.8k tokens");
  await shoot(page, "failures-04-context-full");
  await page.keyboard.press("Escape");
  await send(page, "Anything else?", 4);
  await expect(page.getByTestId("compacted")).toHaveCount(2);
  await expect(texts.last()).toHaveText("Scripted reply, after a compaction.");
  await shoot(page, "failures-05-auto-compacted");

  // A context that grows turn by turn: past 70% of the way to its compaction
  // line a summary is written in the background; at the line it swaps in
  // without a wait, and the steps after the point it covers stay verbatim.
  const { session: s3 } = await (await request.post("/api/sessions", { data: { model: STAND_IN } })).json();
  await request.patch(`/api/sessions/${s3.id}`, { data: { settings: { compact_at: 6_800 } } });
  await page.goto(`/s/${s3.id}`);
  for (let n = 1; n <= 8; n++) await send(page, `script:grow ${n}`, n);
  await expect(page.getByTestId("compacted")).toContainText("summary prepared ahead");
  await expect(page.getByTestId("compacting")).toHaveCount(0);
  const cp = (await (await request.get(`/api/sessions/${s3.id}`)).json()).events.find((e: any) => e.kind === "compaction");
  expect(cp.data.ahead).toBe(true);
  expect(cp.data.covered).toBeTruthy();
  await page.getByTestId("compacted").scrollIntoViewIfNeeded();
  await shoot(page, "failures-06-prepared-ahead");

  // The passing failures are recorded as provider errors of the first session
  // (a kind of failure is one row with a count); the second failed nothing.
  const errors = (await (await request.get("/api/errors")).json()).errors;
  const mine = errors.filter((e: any) => e.session_id === session.id);
  for (const m of ["Scripted: 429 rate limited, retry after 4 s", "Scripted: 529 overloaded", "Scripted: the stream broke"]) expect(mine.map((e: any) => e.message)).toContain(m);
  for (const e of mine) expect(e.source).toBe("provider");
  expect(errors.filter((e: any) => e.session_id === s2.id)).toEqual([]);
});

// Feature: the box a failed turn leaves. It comes before the turn's footer,
// leads with what failed in plain words, gives the provider's words with the
// address in them as a link, and offers what fits as labelled buttons: the
// page that fixes it, trying again, another model. A turn with no reply has
// nothing to copy, mark or rate, so its footer offers none of that; only the
// failure the session stopped on has buttons.
test("a failure box leads with plain words, links its address and offers what fits", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models.map((m: any) => m.id);
  test.skip(!models.includes(STAND_IN), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Out of credit" } })).json();
  try {
    await page.goto(`/s/${session.id}`);
    await send(page, "script:billing please summarize", 1);
    const box = page.getByTestId("turn-error");
    await expect(box).toHaveCount(1);
    await expect(box.getByTestId("failure-lead")).toHaveText("The provider's account is out of credit or over its quota.");
    await expect(box.getByTestId("failure-words")).toContainText("Scripted: your credit balance is too low to make this request. Add credits at https://example.com/billing.");
    await expect(box.getByTestId("failure-words")).not.toContainText("HTTP 402:");
    await expect(box.getByTestId("failure-status")).toHaveText("HTTP 402");
    const link = box.getByTestId("failure-url");
    await expect(link).toHaveAttribute("href", "https://example.com/billing");
    await expect(link).toHaveAttribute("target", "_blank");
    const fix = box.getByTestId("failure-fix");
    await expect(fix).toHaveText("Open billing");
    await expect(fix).toHaveAttribute("href", "https://example.com/billing");
    await expect(box.getByTestId("try-again")).toHaveText("Try again");
    await expect(box.getByTestId("failure-switch")).toHaveText("Switch model");

    // The failure first, then the footer, which offers only what applies to a turn with no reply.
    const foot = page.getByTestId("turn-end").last().locator("xpath=..");
    expect((await box.boundingBox())!.y).toBeLessThan((await foot.boundingBox())!.y);
    await expect(foot.getByTestId("turn-reason")).toHaveText("Failed");
    // A turn that sent nothing has no figures: no 0.0s, no 0 in, no 0 out under the failure.
    await expect(foot.getByTestId("turn-end")).toHaveText("Failed");
    await expect(foot.locator('[data-testid^="rowaction-"]')).toHaveCount(0);
    await expect(foot.getByTestId("copy-reply")).toHaveCount(0);
    await expect(foot.getByTestId("resume")).toHaveCount(0);
    await expect(foot.getByTestId("retry")).toHaveCount(1);
    await shoot(page, "failures-08-billing-box");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(box.getByTestId("try-again")).toBeVisible();
    await shoot(page, "failures-09-billing-box-narrow");
    await page.setViewportSize({ width: 1920, height: 1040 });

    // Try again says what happened (the turn failed, it was not stopped); the new failure has the buttons, the old one none.
    await box.getByTestId("try-again").click();
    await expect(page.getByTestId("turn-end")).toHaveCount(2, { timeout: 30_000 });
    await expect(page.getByTestId("harness-note").last()).toHaveText("Keel to the modelThe previous turn failed before it finished. Try again, and continue where it left off.");
    await expect(box).toHaveCount(2);
    await expect(page.getByTestId("failure-actions")).toHaveCount(1);
    await expect(box.last().getByTestId("failure-actions")).toHaveCount(1);

    // Another model takes the same request.
    await box.last().getByTestId("failure-switch").click();
    const pick = box.last().getByTestId("failure-models");
    await pick.getByTestId("model-picker").click();
    await page.getByPlaceholder("Search models").fill("Scripted backup");
    await page.getByRole("option", { name: /Scripted backup/ }).first().click();
    await pick.getByRole("button", { name: "Try on it" }).click();
    const confirm = page.getByTestId("confirm").getByRole("button", { name: "Switch" });
    await Promise.race([confirm.click(), expect(page.getByTestId("turn-end")).toHaveCount(3, { timeout: 30_000 })]).catch(() => {});
    await expect(page.getByTestId("assistant-text").last()).toHaveText("The backup model took the request.", { timeout: 30_000 });
    await expect(page.getByTestId("failure-actions")).toHaveCount(0);
  } finally {
    await request.delete(`/api/sessions/${session.id}`);
  }
});

// A host that breaks off a reply inside the stream, over the real chat wire: with an error chunk, or with a
// finish_reason and nothing else. The half reply shows while it streams, then goes; the request is sent again,
// the whole reply is the only one kept, and the half-written command never runs.
test("a reply its host breaks off inside the stream is asked for again and never kept as finished", async ({ page }) => {
  test.setTimeout(120_000);
  const state = join(process.env.HOME!, ".cache/keel-work/bun/e2e-state", `broken-off-${Date.now()}`);
  mkdirSync(join(state, "config", "endpoints"), { recursive: true });
  const half = { choices: [{ index: 0, delta: { content: "Half of a reply", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "Bash", arguments: '{"command":"ec' } }] } }] };
  const ends = [{ error: { code: 502, message: "Provider returned error" } }, { choices: [{ index: 0, delta: {}, finish_reason: "error" }] }];
  const fake = await startFake(undefined, ends.flatMap((e) => [[half, 1500, e], undefined]));
  writeFileSync(join(state, "config", "endpoints", "lab.toml"), `label = "Lab"\nbase_url = "${fake.url}/v1"\nkey_env = "KEEL_TEST_LAB_KEY"\n`);
  const d = await ownDaemon(state, 0, { KEEL_TEST_LAB_KEY: FAKE_KEY });
  const api = (path: string, body?: unknown) =>
    fetch(d.url + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as any);
  try {
    await api("/api/providers/refresh", {});
    const { session } = await api("/api/sessions", { model: `lab:${FAKE_MODEL}`, title: "Broken off" });
    await page.goto(`${d.url}/s/${session.id}`);
    for (const [k] of ends.entries()) {
      await page.getByTestId("composer").fill(`go ${k}`);
      await page.getByTestId("composer").press("Enter");
      await expect(page.getByText("Half of a reply")).toBeVisible();
      await expect(page.getByTestId("turn-end")).toHaveCount(k + 1, { timeout: 30_000 });
      await expect(page.getByText("Half of a reply")).toHaveCount(0);
      const events = (await api(`/api/sessions/${session.id}`)).events as any[];
      expect(events.filter((e) => e.kind === "assistant").map((e) => e.data.blocks)).toEqual(Array(k + 1).fill([{ type: "text", text: "Hello from the lab server." }]));
      expect(events.filter((e) => /^tool|^error$/.test(e.kind))).toEqual([]);
    }
    const rows = ((await api(`/api/errors?session=${session.id}`)).errors as any[]).filter((r) => /Provider returned error|finish_reason error/.test(r.message));
    expect(rows.map((r) => !!r.recovered_ts)).toEqual([true, true]);
  } finally {
    d.proc.kill("SIGKILL");
    await exited(d.proc);
    fake.server.close();
    rmSync(state, { recursive: true, force: true });
  }
});
