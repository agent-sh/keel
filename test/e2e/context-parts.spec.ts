import { expect, test } from "./isolate.ts";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { boxTools, SCRIPTED, shoot } from "./shots.ts";

const FIXTURE = `${import.meta.dirname}/fixtures/bulk-mcp.ts`;
const STAND_IN = "scripted:claude-stand-in";

test("a slow context inspection catches up once after a burst of tool results", async ({ page, request }) => {
  test.skip(!SCRIPTED, "needs the isolated scripted provider for a multi-step turn");
  const { session } = await (await request.post("/api/sessions", { data: { model: STAND_IN, title: "Inspect a live turn" } })).json();
  const path = `/api/sessions/${session.id}`;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  try {
    await page.route(`**${path}/context`, async (route) => {
      if (++reads !== 2) return route.continue();
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    await page.goto(`/s/${session.id}`);
    await (await boxTools(page)).getByTestId("context-meter").click();
    const parts = page.getByTestId("context-parts");
    const system = parts.locator('[data-part="system"]');
    const messages = parts.locator('[data-part="messages"]');
    await system.locator("summary").click();
    await messages.locator("summary").click();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(system.locator("summary")).toBeFocused();
    await expect(system).toHaveAttribute("open", "");
    await expect(messages).not.toHaveAttribute("open");
    const tools = ["Glob", "Grep", "NotebookEdit"];
    const calls = tools.map((tool) => ({ name: "ToolSearch", input: { query: `select:${tool}` } }));
    expect((await request.post(`${path}/messages`, { data: { text: `script:calls ${JSON.stringify(calls)}` } })).ok()).toBe(true);
    await held.promise;
    await expect(page.getByTestId("turn-end")).toHaveCount(1, { timeout: 60_000 });
    const { events } = await (await request.get(path)).json();
    const results = events.filter((e: { kind: string }) => e.kind === "tool_result").flatMap((e: any) => e.data.results);
    expect(results.map((r: any) => r.content)).toEqual(tools.map((tool_name) => [{ type: "tool_reference", tool_name }]));
    expect(reads).toBe(2);
    await expect(system.locator("summary")).toBeFocused();
    await expect(system).toHaveAttribute("open", "");
    await expect(messages).not.toHaveAttribute("open");
    await expect(parts.getByTestId("context-read-status")).toContainText("previous breakdown");
    await expect(system.getByTestId("context-part-tokens")).toBeVisible();
    await shoot(page, "context-refresh-in-progress");

    release.resolve();
    const info = await (await request.get(`${path}/context`)).json();
    await expect(page.getByTestId("context-parts")).toBeVisible();
    await expect(page.getByTestId("context-summary")).toHaveAttribute("title", `${info.parts.total_tokens.toLocaleString()} tokens`);
    expect(reads).toBe(3);
    await expect(system.locator("summary")).toBeFocused();
    await expect(system).toHaveAttribute("open", "");
    await expect(messages).not.toHaveAttribute("open");
    await expect(system.getByTestId("context-part-tokens")).toBeVisible();
    await expect(parts.getByTestId("context-read-status")).toHaveCount(0);
    await shoot(page, "context-live-turn");

    // A cleared conversation has no use for the former branch's figures.
    // Keep the disclosure keyboard-accessible even if its new breakdown fails.
    await page.route(`**${path}/context`, (route) => route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }), { times: 1 });
    expect((await request.post(`${path}/clear`)).ok()).toBe(true);
    const retry = parts.getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    await expect(system.locator("summary")).toBeFocused();
    await expect(system.getByTestId("context-part-tokens")).toBeHidden();
    await retry.click();
    await expect(retry).toHaveCount(0);
    await expect(page.getByTestId("context-popup").getByRole("heading", { name: "Context" })).toBeFocused();
    await expect(system.getByTestId("context-part-tokens")).toBeVisible();
    await expect(system).toHaveAttribute("open", "");
    await expect(messages).not.toHaveAttribute("open");
  } finally {
    release.resolve();
    await request.delete(path);
  }
});

test("a tool search near the context limit counts newly loaded definitions before sending", async ({ page, request }) => {
  const model = (await (await request.get("/api/models")).json()).models.find((m: any) => m.id === STAND_IN);
  test.skip(!SCRIPTED || !model, "needs the isolated Claude stand-in");
  const server = "searchfit";
  const names = Array.from({ length: 8 }, (_, i) => `mcp__${server}__item_0${i + 1}`);
  const usage = { input: model.context - 700, output: 10, cache_read: 0, cache_write: 0 };
  const lines = [
    { kind: "user", data: { text: "Find the inventory tools." } },
    { kind: "assistant", data: { blocks: [{ type: "tool_use", id: "inventory", name: "ToolSearch", input: { query: `select:${names.join(",")}` } }], model: STAND_IN, usage, stop: "tool_use" } },
    { kind: "tool_result", data: { results: [{ type: "tool_result", tool_use_id: "inventory", content: names.map((tool_name) => ({ type: "tool_reference", tool_name })) }] } },
  ];
  const sessions: string[] = [];
  const imported = async (lastInput?: number) => {
    const events = lastInput === undefined ? lines : [...lines, { kind: "assistant", data: { blocks: [{ type: "text", text: "Inventory tools ready." }], model: STAND_IN, usage: { ...usage, input: lastInput }, stop: "end_turn" } }];
    const header = { keel_export: 2, scope: "current branch", title: "Inventory tools", model: STAND_IN, events: events.length };
    const data = [header, ...events.map((e, i) => ({ ...e, ref: `e${i}`, ts: 1_700_000_000_000 + i }))].map((e) => JSON.stringify(e)).join("\n");
    const response = await request.post("/api/sessions/import", { data, headers: { "content-type": "application/x-ndjson" } });
    expect(response.ok()).toBe(true);
    const id: string = (await response.json()).session.id;
    sessions.push(id);
    return id;
  };
  try {
    expect((await request.post("/api/mcp/servers", { data: { name: server, command: "bun", args: [FIXTURE] } })).ok()).toBe(true);
    const fresh = await imported();
    await expect.poll(async () => {
      const context = await (await request.get(`/api/sessions/${fresh}/context`)).json();
      return context.parts.tools.groups.find((g: any) => g.key === `mcp:${server}`)?.carried;
    }).toBe(names.length);
    let inspected = 0;
    page.on("request", (r) => { if (r.url().endsWith(`/api/sessions/${fresh}/context`)) inspected++; });
    await page.goto(`/s/${fresh}`);
    const meter = (await boxTools(page)).getByTestId("context-meter");
    await expect(meter).toHaveText("99%");
    expect(inspected).toBe(0);
    await meter.click();
    const estimate = await (await request.get(`/api/sessions/${fresh}/context`)).json();
    expect(estimate.parts.total_tokens).toBeGreaterThan(model.context);
    await expect(page.getByTestId("context-summary")).toHaveAttribute("title", `About ${estimate.parts.total_tokens.toLocaleString()} tokens`);
    const overage = estimate.parts.total_tokens - model.context;
    const warning = `About ${overage.toLocaleString()} tokens over the window`;
    await expect(page.getByTestId("context-popup")).toContainText(warning);
    await expect(meter).toHaveText("Over");
    await expect(meter).toHaveAccessibleName(`Context. ${warning}`);
    await shoot(page, "context-search-loaded");
    await page.keyboard.press("Escape");
    const side = page.waitForResponse((r) => r.url().endsWith(`/api/sessions/${fresh}/side`) && r.request().method() === "POST");
    await page.getByTestId("composer").fill("/btw Are these tools ready?");
    await page.getByTestId("composer").press("Enter");
    const rejected = await side;
    expect(rejected.status()).toBe(409);
    expect((await rejected.json()).code).toBe("context_over_window");
    await expect(page.getByTestId("side-failed")).toContainText("so it was not sent");
    await shoot(page, "context-search-fit");

    // Clearing from another client replaces this history while the inspector is closed.
    expect((await request.post(`/api/sessions/${fresh}/clear`)).ok()).toBe(true);
    await expect(page.getByTestId("cleared")).toBeVisible();
    const cleared = (await boxTools(page)).getByTestId("context-meter");
    await expect(cleared).not.toHaveText("Over");
    expect(inspected).toBe(1);
    await cleared.click();
    await expect(page.getByTestId("context-summary")).toContainText("Next request");
    await expect(page.getByTestId("context-popup")).not.toContainText("over the window");

    const measured = await imported(usage.input);
    const after = await (await request.get(`/api/sessions/${measured}/context`)).json();
    expect(after.parts.total_tokens).toBe(usage.input + usage.output);
    const answer = await request.post(`/api/sessions/${measured}/side`, { data: { question: "Are these tools ready?" } });
    expect(answer.ok()).toBe(true);

    // A provider-measured input and output can fill the window exactly, even before opening the inspector.
    const full = await imported(model.context - usage.output);
    await page.goto(`/s/${full}`);
    const fullMeter = (await boxTools(page)).getByTestId("context-meter");
    await expect(fullMeter).toHaveText("Full");
    await expect(fullMeter).toHaveAccessibleName("Context. Fills the window");
  } finally {
    for (const id of sessions) await request.delete(`/api/sessions/${id}`);
    await request.delete(`/api/mcp/servers/${server}`);
  }
});

for (const wire of ["openai_responses", "chat_completions"] as const) {
  test(`the fresh GPT context meter sizes the definitions received over ${wire}`, async ({ page, request }) => {
    test.skip(!SCRIPTED, "needs the isolated test daemon for a temporary local provider");
    const provider = `context-${wire.replaceAll("_", "-")}`;
    const model = "gpt-context-test";
    let sent: { name?: string; function?: { name: string }; type: string; format?: { type: string; definition: string } }[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ data: [{ id: model, object: "model" }] }));
      }
      if (req.url !== (wire === "openai_responses" ? "/v1/responses" : "/v1/chat/completions")) { res.writeHead(404); return res.end(); }
      let body = "";
      for await (const chunk of req) body += chunk;
      const { tools } = JSON.parse(body);
      if (tools?.length) sent = tools;
      res.setHeader("content-type", "text/event-stream");
      if (wire === "chat_completions") {
        const choices = [{ index: 0, delta: { content: "Ready." }, finish_reason: "stop" }];
        res.write(`data: ${JSON.stringify({ id: "r1", choices, usage: { prompt_tokens: 100, completion_tokens: 2 } })}\n\n`);
        return res.end("data: [DONE]\n\n");
      }
      const item = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Ready." }] };
      const response = { id: "r1", output: [item], usage: { input_tokens: 100, output_tokens: 2 } };
      res.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `/api/providers/endpoints/${provider}`;
    let id: string | undefined;
    try {
      const base_url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      expect((await request.put(endpoint, { data: { config: { id: provider, label: "Context test", base_url, wire, auth: "none" } } })).ok()).toBe(true);
      const made = await request.post("/api/sessions", { data: { model: `${provider}:${model}`, title: "Patch review" } });
      expect(made.ok()).toBe(true);
      id = (await made.json()).session.id;
      const before = await (await request.get(`/api/sessions/${id}/context`)).json();
      expect(before.parts.measured).toBe(false);
      await page.goto(`/s/${id}`);
      await (await boxTools(page)).getByTestId("context-meter").click();
      await expect(page.getByTestId("context-summary")).toHaveAttribute("title", `About ${before.parts.total_tokens.toLocaleString()} tokens`);
      await shoot(page, wire === "openai_responses" ? "context-gpt-grammar" : "context-chat-functions");
      await page.keyboard.press("Escape");
      await page.getByTestId("composer").fill("Say when you are ready.");
      await page.keyboard.press("Enter");
      await expect(page.getByText("Ready.", { exact: true }).first()).toBeVisible();
      if (wire === "openai_responses") {
        expect(sent.find((t) => t.name === "apply_patch")).toMatchObject({ type: "custom", format: { type: "grammar", definition: expect.stringContaining("begin_patch") } });
      } else {
        expect(sent.find((t) => t.function?.name === "apply_patch")).toMatchObject({ type: "function", function: { parameters: { type: "object" } } });
      }
      const bytes = sent.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t)), 0);
      expect(before.parts.tools.tokens).toBe(Math.round(bytes / before.bytes_per_token));
    } finally {
      if (id) await request.delete(`/api/sessions/${id}`);
      await request.delete(endpoint);
      server.close();
    }
  });
}

test("the meter and its breakdown count a cleared tool result before another reply arrives", async ({ page, request }) => {
  test.skip(!SCRIPTED, "needs the scripted provider");
  const lines = [
    { kind: "user", data: { text: "Read the build log." } },
    { kind: "assistant", data: { blocks: [{ type: "tool_use", id: "log", name: "Read", input: { file_path: "/repo/build.log" } }] } },
    { kind: "tool_result", data: { results: [{ type: "tool_result", tool_use_id: "log", content: "Build succeeded.\n".repeat(8_000) }] } },
    { kind: "assistant", data: { blocks: [{ type: "text", text: "The build passed." }], model: STAND_IN, usage: { input: 50_000, output: 4, cache_read: 0, cache_write: 0 } } },
    { kind: "note", data: { kind: "cleared", text: "One older tool result was shortened.", ids: ["log"], dir: "/sample", chars: 128_000 } },
  ];
  const header = { keel_export: 2, scope: "current branch", title: "Build review", model: STAND_IN, events: lines.length };
  const data = [header, ...lines.map((e, i) => ({ ...e, ref: `e${i}`, ts: 1_700_000_000_000 + i }))].map((e) => JSON.stringify(e)).join("\n");
  const made = await request.post("/api/sessions/import", { data, headers: { "content-type": "application/x-ndjson" } });
  expect(made.ok()).toBe(true);
  const id = (await made.json()).session.id;
  const count = await (await request.get(`/api/sessions/${id}/context?view=count`)).json();
  const detail = await (await request.get(`/api/sessions/${id}/context`)).json();
  expect(count.measured_tokens).toBe(0);
  expect(count.context_used_tokens).toBe(count.estimated_tokens);
  expect(count.context_used_tokens).toBeGreaterThan(50);
  expect(count.context_used_tokens).toBeLessThan(200);
  expect(detail.context_used_tokens).toBe(count.context_used_tokens);
  expect(detail.zones.find((z: any) => z.key === "tool_results").estimated_tokens).toBeLessThan(150);
  await page.goto(`/s/${id}`);
  const meter = (await boxTools(page)).getByTestId("context-meter");
  await expect(meter).toHaveAttribute("title", /^About \d+ conversation tokens/);
  await meter.click();
  expect(detail.parts.total_tokens).toBeGreaterThan(count.context_used_tokens);
  await expect(page.getByTestId("context-summary")).toContainText("Next request · ~");
  await expect(page.getByTestId("context-summary")).toHaveAttribute("title", `About ${detail.parts.total_tokens.toLocaleString()} tokens`);
  await expect(page.getByTestId("context-popup")).toContainText(/Compaction threshold · \S+ message tokens/);
  await shoot(page, "context-cleared");
});

test.afterEach(async ({ request }) => {
  await request.delete("/api/mcp/servers/bulk").catch(() => {});
});

// Feature: the context popup shows what the next request carries: the system
// prompt by its blocks, the tool definitions by source (an MCP server of forty
// tools is a row of its own, with how many are loaded and how to save them),
// and the messages by origin. The parts are scaled to add up to the tokens the
// provider counted, and the popup says they are estimates.
test("context popup: system prompt, tools by server and messages by origin", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models as { id: string }[];
  test.skip(!SCRIPTED || !models.some((m) => m.id === STAND_IN), "needs the scripted Claude stand-in: run on the scripted provider (KEEL_SCRIPTED_PROVIDER=1)");
  await request.delete("/api/mcp/servers/bulk").catch(() => {});
  expect((await request.post("/api/mcp/servers", { data: { name: "bulk", command: "bun", args: [FIXTURE] } })).ok()).toBe(true);
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `context-parts-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: STAND_IN, title: "Context parts" } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const context = async () => (await (await request.get(`/api/sessions/${session.id}/context`)).json());
  try {
    // The server's forty tools are listed and none is loaded yet: its row costs nothing.
    await expect.poll(async () => (await context()).parts?.tools.groups.find((g: any) => g.key === "mcp:bulk")?.tools, { timeout: 30_000 }).toBe(40);

    // The model loads three of them by search; its reply is measured by the provider.
    await page.goto(`/s/${session.id}`);
    await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([{ name: "ToolSearch", input: { query: "select:mcp__bulk__item_01,mcp__bulk__item_02,mcp__bulk__item_03" } }])}`);
    await page.keyboard.press("Enter");
    await expect.poll(async () => {
      const r = await (await request.get(`/api/sessions/${session.id}`)).json();
      return !r.running && r.events.filter((e: any) => e.kind === "turn_end").length;
    }, { timeout: 60_000 }).toBe(1);

    const c = await context();
    const bulk = c.parts.tools.groups.find((g: any) => g.key === "mcp:bulk");
    expect(bulk).toMatchObject({ kind: "mcp", tools: 40, carried: 3 });
    expect(bulk.tokens).toBeGreaterThan(0);
    expect(bulk.save).toContain("earlier tool searches");
    // Every part is a share of what the provider counted: together they are exactly that count.
    expect(c.parts.measured).toBe(true);
    const sum = (list: { tokens: number }[]) => list.reduce((n, x) => n + x.tokens, 0);
    expect(c.parts.system.blocks.length).toBeGreaterThan(1);
    expect(sum(c.parts.tools.groups)).toBe(c.parts.tools.tokens);
    expect(c.parts.tools.tokens).toBeLessThanOrEqual(c.context_used_tokens);
    expect(bulk.tokens).toBeLessThanOrEqual(c.context_used_tokens);
    expect(c.parts.system.tokens + c.parts.tools.tokens + c.parts.messages.tokens).toBe(c.context_used_tokens);
    expect(c.parts.messages.rows.map((r: any) => r.key)).toContain("owner");

    // The popup: the server's row, how many are loaded, how to save them, and the estimate marked as such.
    await (await boxTools(page)).getByTestId("context-meter").click();
    const popup = page.getByTestId("context-popup");
    const row = popup.locator('[data-testid="tools-group"][data-group="mcp:bulk"]');
    await expect(row).toContainText("bulk");
    await expect(row).toContainText("3 of 40");
    await expect(row.getByTestId("tools-save")).toContainText("earlier tool searches");
    const builtin = c.parts.tools.groups.find((g: any) => g.key === "builtin");
    expect(builtin.carried).toBeLessThan(builtin.tools);
    await expect(popup.locator('[data-group="builtin"]')).toContainText(`${builtin.carried} of ${builtin.tools}`);
    // The sources with nothing in the request are one line, not a row each with the same sentence.
    await expect(popup.getByTestId("tools-deferred")).toHaveText(/^Deferred: \d+ groups?, none in the request$/);
    await expect(popup.getByTestId("tools-group").filter({ hasText: " 0 of " })).toHaveCount(0);
    await expect(popup.getByTestId("tools-save").filter({ hasText: "Reached through" })).toHaveCount(0);
    await expect(popup.locator('[data-testid="context-part"][data-part="system"]')).toBeVisible();
    await expect(popup.locator('[data-testid="context-part"][data-part="tools"] [data-testid="context-part-tokens"]')).toContainText("~");
    await expect(popup.locator('[data-testid="context-row"][data-row="message:owner"]')).toBeVisible();
    await expect(popup.getByTestId("context-parts-note")).toContainText("Estimates");
    await popup.locator('[data-testid="context-part"][data-part="system"]').locator("summary").click();
    await expect(popup.locator('[data-testid="context-part"][data-part="system"]')).toHaveAttribute("open", "");
    await shoot(page, "context-parts-1920");

    // A phone: the popup fits the screen and its rows read.
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    // (A tap on the resting box raises the tools, where the ring is.)
    await page.reload();
    await page.getByTestId("composer").click();
    await page.getByTestId("context-meter").click({ timeout: 10_000 });
    await expect(popup).toBeVisible();
    await popup.locator('[data-testid="context-part"][data-part="system"]').evaluate((d) => ((d as HTMLDetailsElement).open = true));
    const box = await popup.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await expect(popup.locator('[data-testid="tools-group"][data-group="mcp:bulk"]')).toBeVisible();
    await shoot(page, "context-parts-390");

    // Turning the server off stops new calls. The three definitions already loaded still travel with the conversation.
    const sessionUrl = `/api/sessions/${session.id}`;
    expect((await request.post(`${sessionUrl}/mcp/bulk/off`, { data: { off: true } })).ok()).toBe(true);
    const afterOff = (await context()).parts.tools.groups;
    expect(afterOff.find((g: any) => g.key === "mcp:bulk")).toBeUndefined();
    expect(afterOff.find((g: any) => g.key === "retained")).toMatchObject({ carried: 3, tokens: bulk.tokens });
    await expect(popup.locator('[data-group="retained"]')).toContainText("Previously loaded tools");
    await expect(row).toHaveCount(0);
    expect((await request.patch(sessionUrl, { data: { settings: { compact_at: 12_000 } } })).ok()).toBe(true);
    await expect(popup).toContainText("Compaction threshold · 12k tokens");
    await expect(popup.locator('[data-group="retained"]')).toBeVisible();
    await page.setViewportSize({ width: 1920, height: 1040 });
    await page.reload();
    await (await boxTools(page)).getByTestId("context-meter").click();
    await expect(popup.locator('[data-group="retained"]')).toContainText("Previously loaded tools");
    await shoot(page, "context-retained-tools");
    expect((await request.post(`${sessionUrl}/mcp/bulk/off`, { data: { off: false } })).ok()).toBe(true);
    await expect(row).toContainText("3 of 40");
    await expect(popup.locator('[data-group="retained"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    let closedReads = 0;
    page.on("request", (r) => { if (r.url().endsWith(`${sessionUrl}/context`)) closedReads++; });
    expect((await request.patch(sessionUrl, { data: { settings: { compact_at: 10_000 } } })).ok()).toBe(true);
    await expect((await boxTools(page)).getByTestId("context-meter")).toHaveAccessibleName(/Automatic compaction at 10k tokens/);
    expect(closedReads).toBe(0);
    expect((await request.post(`${sessionUrl}/mcp/bulk/off`, { data: { off: true } })).ok()).toBe(true);
    expect((await request.post(`${sessionUrl}/clear`)).ok()).toBe(true);
    expect((await context()).parts.tools.groups.some((g: any) => g.key === "retained")).toBe(false);
  } finally {
    await request.delete(`/api/sessions/${session.id}`).catch(() => {});
  }
});
