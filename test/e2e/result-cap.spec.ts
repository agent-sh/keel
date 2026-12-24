import { expect, test } from "./isolate.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, SCRIPTED, shoot } from "./shots.ts";

// Feature: no tool stores more than the one cap. A search asked for five
// thousand matching lines returns half a megabyte: the session keeps its
// head, its tail and the path of the file with all of it, and the turn ends
// (a result that long used to fill the window, and the turn compacted and
// asked again without end).
const MODEL = "scripted:stand-in";
const CAP = 30_000;

test("GPT shell output budgets preserve whole UTF-8 characters and count the full log", async ({ page, request }, info) => {
  test.skip(!SCRIPTED, "uses a scripted GPT model to set the shell output budget");
  const workspace = info.outputPath("station-logs");
  mkdirSync(workspace, { recursive: true });
  const first = "開始 " + "状".repeat(63) + " ", last = " " + "ש".repeat(97) + " ✓";
  const readings = first + "🌊" + "בדיקה".repeat(12) + "📍" + last;
  const short = "チェック完了 ✓";
  const big = "a".repeat(2_000_000);
  const logs = [readings, short, big];
  logs.forEach((log, i) => writeFileSync(join(workspace, `station-${i}.log`), log));
  const calls = logs.map((_, i) => ({ name: "exec_command", input: { cmd: `cat station-${i}.log`, login: false, max_output_tokens: 100 } }));
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:gpt-stand-in", workspace, title: "Station readings" } })).json();
  const base = `/api/sessions/${session.id}`;
  try {
    await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
    await page.goto(`/s/${session.id}`);
    await page.getByTestId("composer").fill(ask("Read the three station logs.", `script:calls ${JSON.stringify(calls)}`));
    await page.getByTestId("composer").press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    const { events } = await (await request.get(base)).json();
    const results: string[] = events.filter((e: any) => e.kind === "tool_result").flatMap((e: any) => e.data.results.map((r: any) => r.content));
    expect(results).toHaveLength(3);
    const removed = Buffer.byteLength(readings) - Buffer.byteLength(first + last);
    expect(results[0]).toContain(`Original token count: ${Math.ceil(Buffer.byteLength(readings) / 4)}`);
    expect(results[0]).toContain(`Output:\n${first}\n…${Math.ceil(removed / 4)} tokens truncated`);
    expect(results[0]).toContain(`)…\n${last}`);
    expect(results[1]).toContain(`Output:\n${short}`);
    expect(results[1]).not.toContain("Original token count:");
    expect(results[2]).toContain("Original token count: 500000");
    expect(results[2]).toContain("…499900 tokens truncated");
    const { jobs } = await (await request.get(`${base}/jobs`)).json();
    calls.forEach((c, i) => expect(readFileSync(jobs.find((j: any) => j.command === c.input.cmd).log, "utf8")).toBe(logs[i]!));
    const call = page.locator('[data-testid="tool-call"][data-tool="exec_command"]').first();
    await call.getByRole("button").first().click();
    await expect(call).toContainText("tokens truncated");
    await shoot(page, "gpt-shell-station-budget");
  } finally { await request.delete(base); }
});

test("GPT can request just the shell status and a small excerpt on the next poll", async ({ page, request }, info) => {
  test.skip(!SCRIPTED, "needs scripted GPT calls with explicit shell output budgets");
  const workspace = info.outputPath("budgeted-readings");
  mkdirSync(workspace, { recursive: true });
  const reading = "HEAD" + "海".repeat(12_000) + "TAIL";
  writeFileSync(join(workspace, "readings.log"), reading);
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:gpt-stand-in", workspace, title: "Station output checks" } })).json();
  const base = `/api/sessions/${session.id}`;
  const release = join(workspace, "continue");
  try {
    await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
    await page.goto(`/s/${session.id}`);
    const send = async (words: string, name: string, input: Record<string, unknown>) => {
      const composer = page.getByTestId("composer");
      await composer.fill(ask(words, `script:calls ${JSON.stringify([{ name, input }])}`));
      await composer.press("Enter");
    };
    // The first poll ends halfway through an emoji. The next poll owns that character.
    const cmd = "cat readings.log; printf '\\360\\237'; while [ ! -f continue ]; do sleep 0.1; done; printf '\\214\\212'; tail -c +5 readings.log; exit 7";
    await send("Start the station check and report its status.", "exec_command", { cmd, login: false, yield_time_ms: 1000, max_output_tokens: 0 });
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    const { jobs } = await (await request.get(`${base}/jobs`)).json();
    const job = jobs.find((j: { command: string }) => j.command === cmd);
    writeFileSync(release, "");
    await send("Report the first and last four bytes of the next reading.", "write_stdin", { session_id: job.num, max_output_tokens: 2 });
    await expect(page.getByTestId("turn-end")).toHaveCount(2);
    const { events } = await (await request.get(base)).json();
    const results: string[] = events.filter((e: any) => e.kind === "tool_result").flatMap((e: any) => e.data.results.map((r: any) => r.content));
    expect(results).toHaveLength(2);
    // Count the fixture's output without including the process status, log path or hook notes.
    const excerpts = results.map(r => (r.split("\nOutput:\n")[1]!.match(/HEAD|🌊|海+|TAIL/g) ?? []).join(""));
    console.log(`Retained shell output in bytes for budgets 0 and 2: ${excerpts.map(s => Buffer.byteLength(s)).join(", ")}`);
    expect(excerpts.map(s => Buffer.byteLength(s))).toEqual([0, 8]);
    expect(results[0]).toContain(`Process running with session ID ${job.num}`);
    expect(results[0]).toContain(`9002 tokens truncated (the whole output is in ${job.log})`);
    expect(results[1]).toContain("Process exited with code 7");
    expect(results[1]).toContain(`Output:\n🌊\n…9000 tokens truncated (the whole output is in ${job.log})…\nTAIL`);
    expect(readFileSync(job.log, "utf8")).toBe(reading + "🌊" + reading.slice(4));
    const poll = page.locator('[data-testid="tool-call"][data-tool="write_stdin"]');
    const trigger = poll.getByRole("button").first();
    await expect(poll.getByTestId("call-state")).toHaveText("exit 7");
    await expect(trigger).toHaveAccessibleName(new RegExp(`Checked output\\s+exit 7\\s+session ${job.num}\\b`));
    if (await trigger.getAttribute("aria-expanded") === "false") await trigger.click();
    const terminal = poll.getByTestId("terminal");
    await expect(terminal).toBeVisible();
    await expect(terminal).toContainText("TAIL");
    await shoot(page, "gpt-small-shell-budget");
  } finally {
    writeFileSync(release, "");
    await request.delete(base);
  }
});

test("GPT command failures stay visible in grouped and folded work", async ({ page, request }, info) => {
  test.skip(!SCRIPTED, "needs a scripted GPT model to run two shell commands in one step");
  const workspace = info.outputPath("build-check");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "sample.log"), "Process exited with code 91\nProcess running with session ID 52\n");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:gpt-stand-in", workspace, title: "Build checks" } })).json();
  const base = `/api/sessions/${session.id}`;
  try {
    await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
    await page.goto(`/s/${session.id}`);
    const composer = page.getByTestId("composer");
    const calls = ["cat sample.log", "printf 'error: station report is missing\\n' >&2; exit 23"].map(cmd => ({ name: "exec_command", input: { cmd, login: false } }));
    await composer.fill(ask("Read the sample log and check the station report.", `script:batch ${JSON.stringify(calls)}`));
    await composer.press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    const step = page.getByTestId("work-step");
    await expect(step.getByTestId("step-state")).toHaveText("1 failed");
    const failed = step.locator('[data-testid="tool-call"][data-state="error"]');
    await expect(failed.getByTestId("call-state")).toHaveText("exit 23");
    await expect(failed.getByTestId("tool-why")).toHaveText("error: station report is missing");
    await step.locator(".k-line[data-step]").click();
    const good = step.locator('[data-testid="tool-call"][data-state="ok"]');
    await expect(good.getByTestId("call-state")).toHaveCount(0);
    await expect(good.getByRole("button").first()).not.toContainText("session 52");
    await shoot(page, "gpt-command-exit");
    await composer.fill(ask("Thanks.", "script:say Acknowledged."));
    await composer.press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(2);
    await page.reload();
    await expect(page.getByTestId("work-fold")).toContainText("1 failed");
  } finally { await request.delete(base); }
});

test("native shell excerpts keep color codes whole at both cuts", async ({ page, request }, info) => {
  test.skip(!SCRIPTED, "needs scripted models to request each family's exact output budget");
  const workspace = info.outputPath("transfer-audit");
  mkdirSync(workspace, { recursive: true });
  await page.setViewportSize({ width: 1920, height: 1040 });
  const command = "cat transfer.log", description = "Read the transfer audit";
  const profiles = [
    { family: "claude", name: "Bash", input: { command, description }, head: 1000, tail: 1000 },
    { family: "gpt", name: "exec_command", input: { cmd: command, max_output_tokens: 100, login: false }, head: 200, tail: 200 },
    { family: "gemini", name: "run_shell_command", input: { command, description }, head: 15000, tail: 13500 },
    { family: "grok", name: "run_terminal_command", input: { command, description }, head: 10000, tail: 9000 },
  ];
  const color = "\x1b[38;2;79;93;141m";
  const pad = (length: number) => "\x1b[0m".repeat(Math.floor(length / 4)) + " ".repeat(length % 4);
  for (const { family, name, input, head, tail } of profiles) {
    const first = "Meter A17 verified\n", checkpoint = "Source verified", resume = "Destination verified", last = "\nMeter B29 verified";
    const log = first + pad(head - 5 - first.length - checkpoint.length) + checkpoint + color
      + "Record verified.\n".repeat(2000) + color + resume + pad(tail - 5 - resume.length - last.length) + last;
    writeFileSync(join(workspace, "transfer.log"), log);
    const { session } = await (await request.post("/api/sessions", { data: { model: `scripted:${family}-stand-in`, workspace, title: "Transfer audit" } })).json();
    const base = `/api/sessions/${session.id}`;
    try {
      await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
      await page.goto(`/s/${session.id}`);
      const send = async (prompt: string) => {
        await page.getByTestId("composer").fill(prompt);
        await page.getByTestId("composer").press("Enter");
      };
      await send(ask(description, `script:calls ${JSON.stringify([{ name, input }])}`));
      await expect(page.getByTestId("turn-end")).toHaveCount(1);
      const { events } = await (await request.get(base)).json();
      const stored = events.find((e: any) => e.kind === "tool_result").data.results[0].content;
      // Gemini's and Grok's success goes whole to the engine, which cuts it once: the file has all of it.
      const spill = /chars cut; full output \(\d+ lines\) saved to ([^\n]+?) \.\.\.\]/.exec(stored);
      const whole = family === "gemini" || family === "grok";
      if (whole) expect(readFileSync(spill![1]!, "utf8"), family).toContain(log);
      else {
        expect(stored, family).toContain(`${checkpoint}\n`);
        expect(stored, family).toContain(`\n${resume}`);
      }
      expect(stored.replaceAll("\x1b[0m", ""), family).not.toMatch(/\x1b|^\s*(?:\[?0?m|;141m)(?:\s|$)/m);
      const { jobs } = await (await request.get(`${base}/jobs`)).json();
      expect(readFileSync(jobs.find((j: any) => j.command === command).log, "utf8")).toBe(log);
      if (family === "claude") {
        const card = page.getByTestId("tool-call").last();
        await card.locator(".k-line").click();
        const output = card.getByTestId("terminal").locator("pre").last();
        await expect(output).toHaveText(/^\s*Destination verified\s*Meter B29 verified\s*$/);
        await expect(output).toBeVisible();
        await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== "running" || a.effect?.getComputedTiming().iterations === Infinity));
        await shoot(page, "transfer-audit-excerpt");
      }
      await send(ask("Check which readings reached you.", "script:find A17 B29 141m"));
      await expect(page.getByTestId("turn-end")).toHaveCount(2);
      const reply = page.getByTestId("assistant-text").last();
      await expect(reply).toContainText(first.trim());
      await expect(reply).toContainText(last.trim());
      await expect(reply).toContainText("Not in the request.");
      await expect(reply).not.toContainText("141m");
    } finally { await request.delete(base); }
  }
});

test("a failed command's cut result names its log, and a search of it finds the failure", async ({ page, request }, info) => {
  const workspace = info.outputPath("release-check");
  mkdirSync(workspace, { recursive: true });
  const rows = (from: number) => Array.from({ length: 3000 }, (_, i) => `ok ${from + i} station reading accepted`);
  const log = [...rows(1), "FAIL station 3001 has no reading", ...rows(3002)].join("\n");
  writeFileSync(join(workspace, "check.log"), log);
  const { session } = await (await request.post("/api/sessions", { data: { model: MODEL, workspace, title: "Release check" } })).json();
  const base = `/api/sessions/${session.id}`;
  try {
    await request.put(`${base}/permissions`, { data: { mode: "full-auto" } });
    const results = async () => ((await (await request.get(base)).json()).events as any[]).filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results);
    const run = async (call: unknown, turns: number) => {
      await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([call])}`);
      await page.getByTestId("composer").press("Enter");
      await expect(page.getByTestId("turn-end")).toHaveCount(turns);
    };
    await page.goto(`/s/${session.id}`);
    await run({ name: "Bash", input: { command: "cat check.log; exit 1", description: "Check the release" } }, 1);
    const failed = (await results())[0];
    expect(failed.is_error).toBe(true);
    expect(failed.content).not.toContain("FAIL station");
    const path = /chars cut; full output \(6001 lines\) saved to ([^\n]+?); search it before running the command again \.\.\.\]/.exec(failed.content)![1]!;
    const card = page.locator('[data-testid="tool-call"][data-state="error"]').first();
    // (A card that stood open as its command ended stays as it was: a reload shows it as a line.)
    await page.reload();
    const line = card.locator(".k-line").first();
    await expect(line).toHaveAttribute("aria-expanded", "false");
    await line.click();
    await expect(card.getByTestId("output-gap")).toHaveText(/^[\d,]+ characters not shown here$/);
    await expect(card.getByTestId("terminal")).not.toContainText("saved to");
    await shoot(page, "failed-command-log");
    await card.getByTestId("output-whole").click();
    await expect(card.getByTestId("whole-output")).toContainText("ok 1 station reading accepted");
    await run({ name: "Grep", input: { pattern: "^FAIL", path, output_mode: "content" } }, 2);
    expect((await results())[1].content).toContain("3001:FAIL station 3001 has no reading");
  } finally { await request.delete(base); }
});

test("a result past the cap is kept as its head, its tail and a file", async ({ page, request }) => {
  const s = (await (await request.post("/api/sessions", { data: { model: MODEL, title: `Result cap ${Date.now()}` } })).json()).session;
  await request.put(`/api/sessions/${s.id}/permissions`, { data: { mode: "full-auto" } });
  const dir = join(s.workspace, `cap-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const line = (i: number) => `export function parse(input: string): string[] { return input.split("\\n").filter(Boolean); } // row ${i}`;
  writeFileSync(join(dir, "big.ts"), Array.from({ length: 4000 }, (_, i) => line(i)).join("\n") + "\n");
  const calls = [{ name: "Grep", input: { pattern: "parse", path: dir, output_mode: "content", head_limit: 5000 } }];
  await request.post(`/api/sessions/${s.id}/messages`, { data: { text: `script:calls ${JSON.stringify(calls)}` } });
  const events = async () => (await (await request.get(`/api/sessions/${s.id}`)).json()).events as any[];
  await expect.poll(async () => (await events()).filter((e) => e.kind === "turn_end").length, { timeout: 30_000 }).toBe(1);

  const ev = await events();
  const results = ev.filter((e) => e.kind === "tool_result");
  expect([results.length, ev.filter((e) => e.kind === "compaction").length]).toEqual([1, 0]);
  const text = results[0].data.results[0].content as string;
  expect(text.length).toBeLessThanOrEqual(CAP);
  expect(text).toContain("row 0");
  expect(text).toContain("row 3999");
  const saved = /full output \(\d+ lines\) saved to (\S+) \.\.\.\]/.exec(text)![1]!;
  expect(existsSync(saved)).toBe(true);
  const whole = readFileSync(saved, "utf8");
  expect(whole.length).toBeGreaterThan(400_000);
  expect(whole).toContain("row 2000");

  await page.goto(`/s/${s.id}`);
  const call = page.getByTestId("tool-call").first();
  await call.getByRole("button").first().click();
  await expect(call).toContainText("saved to");
  await shoot(page, "result-cap-01");
});

test("a long Bash log opens at its verdict and keeps its beginning and full log", async ({ page, request }, info) => {
  const workspace = info.outputPath("inventory");
  mkdirSync(workspace, { recursive: true });
  const session = (await (await request.post("/api/sessions", { data: { model: MODEL, workspace, title: "Inventory reconciliation" } })).json()).session;
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const report = "inventory-report.log";
  const start = "Reconciliation batch NW-817 · warehouse 04";
  const verdict = "Verified 48,000 inventory records · 0 mismatches";
  const rows = Array.from({ length: 48_000 }, (_, i) => `Validated inventory record ${String(i + 1).padStart(5, "0")}`);
  const output = [start, ...rows, verdict, ""].join("\n");
  writeFileSync(join(session.workspace, report), output);
  const calls = [{ name: "Bash", input: { command: `cat ${report}`, description: "Read the inventory reconciliation report" } }];
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `script:calls ${JSON.stringify(calls)}` } });
  const events = async () => (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
  await expect.poll(async () => (await events()).some(e => e.kind === "turn_end"), { timeout: 30_000 }).toBe(true);
  await page.goto(`/s/${session.id}`);
  const call = page.getByTestId("tool-call").first();
  await call.locator(".k-line").click();
  await expect(call.getByTestId("output-more")).toBeVisible();
  await shoot(page, "inventory-log");

  const result = (await events()).filter(e => e.kind === "tool_result")[0].data.results[0].content;
  expect(result).toContain(start);
  expect(result).toContain(verdict);
  expect(result).toContain(`${Buffer.byteLength(output)} bytes`);
  expect(result).not.toContain(rows[24_000]);
  expect(result.length).toBeLessThan(2_500);
  const pre = call.getByTestId("terminal").locator("pre").last();
  await expect(pre).toContainText(verdict);
  await expect(call.getByRole("button", { name: "End", exact: true })).toHaveAttribute("aria-pressed", "true");
  await call.getByRole("button", { name: "Beginning", exact: true }).click();
  await expect(pre).toContainText(start);
  await call.getByTestId("output-whole").click();
  await expect(call.getByTestId("whole-output")).toContainText(rows[150]!);
  await call.getByTestId("output-leave").click();
  await expect(pre).toContainText(start);
  await call.getByRole("button", { name: "End", exact: true }).click();
  await expect(pre).toContainText(verdict);
  await call.getByTestId("output-whole").click();
  const whole = call.getByTestId("whole-output");
  await expect(whole).toContainText(verdict);
  await expect.poll(() => whole.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  await call.getByTestId("output-prev").click();
  await expect(whole).not.toContainText(verdict);
  await call.getByTestId("output-next").click();
  await expect(whole).toContainText(verdict);
});
