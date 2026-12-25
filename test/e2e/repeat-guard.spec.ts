import { expect, test } from "./isolate.ts";
import { shoot } from "./shots.ts";

// Feature: a call that keeps answering the same way. The third identical
// answer in a row carries a note to change approach or wait instead; the sixth
// identical call is refused before it runs; a changed call runs again.
test("the same call with the same answer is noted, then refused", async ({ page, request }) => {
  const ids = ((await (await request.get("/api/models")).json()).models as any[]).map((m) => m.id);
  test.skip(!ids.includes("scripted:stand-in"), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in" } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const same = { name: "Bash", input: { command: "echo still-running", description: "Check the job" } };
  const calls = [...Array(7).fill(same), { name: "Bash", input: { command: "echo changed", description: "Something else" } }];
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `script:calls ${JSON.stringify(calls)}` } });
  await expect.poll(async () => {
    const r = await (await request.get(`/api/sessions/${session.id}`)).json();
    return !r.running && r.events.filter((e: any) => e.kind === "turn_end").length;
  }, { timeout: 60_000 }).toBe(1);

  const evs = (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
  const outs: { text: string; error: boolean }[] = evs.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results)
    .map((r: any) => ({ text: typeof r.content === "string" ? r.content : r.content.map((c: any) => c.text ?? "").join("\n"), error: !!r.is_error }));
  expect(outs).toHaveLength(8);
  expect(outs.slice(0, 2).every((o) => !o.text.includes("same result"))).toBe(true);
  expect(outs[2]!.text).toContain("returned the same result 3 times in a row");
  expect(outs[2]!.text).toContain("WaitFor");
  expect(outs.slice(3, 5).every((o) => o.text.includes("still-running") && !o.text.startsWith("Not run"))).toBe(true);
  expect(outs[5]!.text).toContain("Not run: this exact Bash call returned the same result 5 times");
  expect(outs[6]!.text).toContain("Not run");
  expect(outs[7]!.text).toContain("changed");

  await page.goto(`/s/${session.id}`);
  await expect(page.getByTestId("tool-call")).toHaveCount(8);
  await page.getByTestId("tool-call").nth(5).locator("button").first().click();
  await shoot(page, "repeat-01-refused");
  expect((await (await request.get("/api/errors")).json()).errors.length).toBe(errorsBefore);
});

// A GPT shell result starts with an id and a time of its own each run, and a cut one names a log of its own:
// neither makes the answer another one, and a success is compared by what its log holds.
test("a command with the same output is noted, then refused, on a GPT shell and with its log named", async ({ request }) => {
  const ids = ((await (await request.get("/api/models")).json()).models as any[]).map((m) => m.id);
  test.skip(!ids.includes("scripted:gpt-stand-in"), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  for (const [model, call] of [
    ["scripted:gpt-stand-in", { name: "exec_command", input: { cmd: "echo no such target; exit 2", login: false } }],
    ["scripted:stand-in", { name: "Bash", input: { command: "seq 1 9000; exit 2", description: "Build" } }],
    ["scripted:stand-in", { name: "Bash", input: { command: "seq 1 9000", description: "List" } }],
  ] as const) {
    const { session } = await (await request.post("/api/sessions", { data: { model } })).json();
    await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
    await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `script:calls ${JSON.stringify(Array(6).fill(call))}` } });
    const events = async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
    await expect.poll(async () => (await events()).filter((e) => e.kind === "turn_end").length, { timeout: 60_000 }).toBe(1);
    const outs = (await events()).filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results).map((r: any) => String(r.content));
    expect(outs.map((o) => o.includes("returned the same result 3 times in a row")), model).toEqual([false, false, true, false, false, false]);
    expect(outs.map((o) => o.startsWith("Not run: this exact")), model).toEqual([false, false, false, false, false, true]);
  }
});

// Two calls that go round: told once by default, and with the switch in Settings > Models on, refused at the
// sixth round and ended after the third refusal, with the reason, an alert and a next message that goes on.
test("steps that go round are told, and end the turn once the owner turned that on", async ({ page, request }) => {
  const ids = ((await (await request.get("/api/models")).json()).models as any[]).map((m) => m.id);
  test.skip(!ids.includes("scripted:stand-in"), "the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in", title: "Going round" } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const calls = Array.from({ length: 16 }, (_, i) => ({ name: "Bash", input: { command: i % 2 ? "echo built" : "echo tested", description: i % 2 ? "Build" : "Test" } }));
  const say = (text: string) => request.post(`/api/sessions/${session.id}/messages`, { data: { text } });
  const events = async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
  const ends = async () => (await events()).filter((e) => e.kind === "turn_end").map((e) => e.data.reason);
  try {
    await page.goto(`/s/${session.id}`);
    await say(`script:calls ${JSON.stringify(calls)}`);
    await expect.poll(ends, { timeout: 60_000 }).toEqual(["end_turn"]);
    await expect(page.getByTestId("note")).toContainText("Told the model that its last 6 steps repeat");
    await shoot(page, "repeat-02-told");

    await page.goto("/settings/models");
    await page.getByTestId("end-repeats").click();
    await expect.poll(async () => (await (await request.get("/api/settings")).json()).settings.sessions.repeats).toBe("stop");
    await page.getByTestId("end-repeats-row").scrollIntoViewIfNeeded();
    await shoot(page, "repeat-03-setting");

    await page.goto(`/s/${session.id}`);
    await say(`script:calls ${JSON.stringify(calls)}`);
    await expect.poll(ends, { timeout: 60_000 }).toEqual(["end_turn", "looping"]);
    const turn = (await events()).slice((await events()).findLastIndex((e) => e.kind === "turn_start"));
    const outs = turn.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results).map((r: any) => String(r.content));
    expect(outs.map((o) => o.startsWith("Not run: this step repeats a cycle of 2 steps"))).toEqual([...Array(10).fill(false), true, true, true]);
    await expect(page.getByTestId("turn-reason").last()).toHaveText("Stopped: repeating itself");
    await expect(page.getByTestId("assistant-text").last()).toContainText("Report at the end: 13 of 16 steps taken");
    await expect.poll(async () => ((await (await request.get("/api/alerts")).json()).alerts as any[]).filter((a) => a.session_id === session.id).map((a) => a.title)).toContain("Stopped repeating itself: Going round");
    await shoot(page, "repeat-04-ended");

    await say("Say hello.");
    await expect.poll(ends, { timeout: 60_000 }).toEqual(["end_turn", "looping", "end_turn"]);
  } finally {
    await request.patch("/api/settings", { data: { sessions: { repeats: "note" } } });
    await request.delete(`/api/sessions/${session.id}`);
  }
});
