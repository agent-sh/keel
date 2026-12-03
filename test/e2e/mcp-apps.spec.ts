import { expect, test, type WebSocketRoute } from "./isolate.ts";
import { endsAre, SCRIPTED, shoot } from "./shots.ts";
import { APP_MAX_SHARE } from "../../src/mcp/apps.ts";

const FIXTURE = `${import.meta.dirname}/fixtures/app-mcp.ts`;
const STAND_IN = "scripted:stand-in";
const NAME = "board";

test("an MCP app and its downloadable score sheet survive a transcript reload", async ({ page, request }) => {
  test.skip(!SCRIPTED, "uses scripted models and a local scoreboard MCP app");
  const server = `scoreboard${Date.now()}`, tool = `${server}__board`;
  const added = await request.post("/api/mcp/servers", { data: { name: server, command: "bun", args: [FIXTURE, "--score-sheet"] } });
  expect(added.ok()).toBe(true);
  try {
    for (const nested of [false, true]) {
      const model = nested ? "scripted:gpt-stand-in" : STAND_IN;
      const { session } = await (await request.post("/api/sessions", { data: { model, title: "Team standings" } })).json();
      const base = `/api/sessions/${session.id}`;
      try {
        await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
        await page.goto(`/s/${session.id}`);
        const invocation = nested
          ? { name: "run_code", input: { code: `await tools.call(${JSON.stringify(tool)}, {team:"blue"});\nreturn "Standings updated.";` } }
          : { name: "mcp_call", input: { tool, arguments: { team: "blue" } } };
        await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([invocation])}`);
        await page.keyboard.press("Enter");
        await endsAre(page, 1);
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          if (nested) {
            const program = page.locator('[data-tool="run_code"]').getByRole("button").first();
            if (await program.getAttribute("aria-expanded") !== "true") await program.click();
          }
          const app = page.getByTestId("mcp-app");
          await expect(app).toHaveAttribute("data-state", "ready");
          await expect(app.frameLocator("iframe").locator("#first")).toHaveText("first: blue has 0 points");
          const call = page.getByTestId("tool-call").filter({ has: page.getByRole("button").filter({ hasText: tool }) }).last();
          const trigger = call.getByRole("button").first();
          if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
          const file = call.getByRole("link", { name: /Download scores\.csv/ });
          await expect(file).toBeVisible();
          const download = await request.get((await file.getAttribute("href"))!);
          expect(download.ok()).toBe(true);
          expect(await download.text()).toBe("team,points\nblue,0\n");
        }
        if (nested) {
          const view = page.getByTestId("mcp-app-frame");
          const body = page.frameLocator('[data-testid="mcp-app-frame"]').locator("body");
          const board = page.frameLocator('[data-testid="mcp-app-frame"]');
          await view.scrollIntoViewIfNeeded();
          const link = board.locator("#link");
          const button = (await link.boundingBox())!;
          await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2);
          await link.click();
          await expect(page.getByTestId("mcp-app-link")).toBeVisible();
          // Reload only the embedded page. Its host in the open transcript survives.
          await body.evaluate(el => { el.dataset.beforeReload = "yes"; });
          await page.getByRole("button", { name: "Reload app", exact: true }).click();
          await expect(body).not.toHaveAttribute("data-before-reload", "yes");
          await expect(board.locator("#first")).toHaveText("first: blue has 0 points");
          await expect(body).toHaveAttribute("data-team", "blue");
          await expect(page.getByTestId("mcp-app-link")).toHaveCount(0);
          // An app can also reconnect its client inside the same document.
          await board.locator("#first").evaluate(el => {
            el.textContent = "";
            return Reflect.get(window, "connectBoard")();
          });
          await expect(board.locator("#first")).toHaveText("first: blue has 0 points");
          // Wait for a ping behind a duplicate ready notification before counting deliveries.
          await body.evaluate(() => new Promise<void>(resolve => {
            function pong(e: MessageEvent) {
              if (e.source !== parent || e.data?.id !== "ready-check") return;
              window.removeEventListener("message", pong);
              resolve();
            }
            window.addEventListener("message", pong);
            parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
            parent.postMessage({ jsonrpc: "2.0", id: "ready-check", method: "ping" }, "*");
          }));
          await expect(body).toHaveAttribute("data-results", "2");
          const desktop = page.viewportSize()!;
          for (const size of [desktop, { width: 390, height: 640 }, desktop]) {
            await page.setViewportSize(size);
            await expect(body).toHaveAttribute("data-host-max-height", String(Math.round(size.height * APP_MAX_SHARE)));
            await expect.poll(async () => Number(await body.getAttribute("data-host-width")) - await view.evaluate(el => el.clientWidth)).toBe(0);
            await expect.poll(() => body.evaluate(el => el.getBoundingClientRect().bottom - window.innerHeight)).toBeLessThanOrEqual(1);
          }
          await shoot(page, "mcp-app-score-sheet");
          await page.getByTestId("composer").fill("script:find updated scores.csv");
          await page.keyboard.press("Enter");
          await endsAre(page, 2);
          await expect(page.getByTestId("assistant-text").last()).toContainText(/Standings updated\.\s+Not in the request\./);
        }
      } finally {
        await request.delete(base);
      }
    }
  } finally {
    await request.delete(`/api/mcp/servers/${server}`);
  }
});

// Feature: MCP Apps. A tool whose definition names a ui:// page has the page
// drawn beside its call, in a sandboxed frame under the policy its server
// declared. The app calls a tool of its own server through the permission
// gate (a card, as the model's call of it would have), and the result comes
// back into the app; a tool its server keeps from apps, and a tool of another
// server, are refused with a line under the app. A link opens only on the
// owner's press, and a message goes to the model as the app's. A reload
// draws the same app, from what the session kept.
test.afterEach(async ({ request }) => {
  await request.delete(`/api/mcp/servers/${NAME}`).catch(() => {});
});

test("mcp apps: drawn beside the call, calling its own tools through the gate", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models.map((m: any) => m.id);
  test.skip(!models.includes(STAND_IN), "needs the scripted provider: the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  await request.delete(`/api/mcp/servers/${NAME}`).catch(() => {});
  expect((await request.post("/api/mcp/servers", { data: { name: NAME, command: "bun", args: [FIXTURE, "--domains"] } })).ok()).toBe(true);
  const server = async () => ((await (await request.get("/api/mcp/servers")).json()).servers as any[]).find((s) => s.name === NAME);
  await expect.poll(async () => (await server())?.state, { timeout: 30_000 }).toBe("ready");
  // The board is a read; the app's tally is not, so a call of it asks first.
  expect((await request.put(`/api/mcp/servers/${NAME}/reads`, { data: { tools: ["board"] } })).ok()).toBe(true);

  const { session } = await (await request.post("/api/sessions", { data: { title: `Apps ${Date.now()}`, model: STAND_IN } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "ask" } });
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket(/\/ws$/, (ws) => { ws.connectToServer(); socket = ws; });
  await page.goto(`/s/${session.id}`);
  // The model calls the board; a tool the server keeps for its apps is not the model's to call.
  await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([
    { name: "mcp_call", input: { tool: "board__board", arguments: { team: "blue" } } },
    { name: "mcp_call", input: { tool: "board__tally", arguments: {} } },
  ])}`);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("turn-end")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('[data-testid="tool-call"]').last()).toContainText("board__tally");
  const evs = (await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[];
  const results = evs.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results);
  expect(results.at(-1).content).toContain("No tool named board__tally");

  const app = page.getByTestId("mcp-app");
  await expect(app).toHaveCount(1);
  await expect(app).toHaveAttribute("data-state", "ready", { timeout: 20_000 });
  await expect(app.getByTestId("mcp-app-server")).toHaveText(NAME);
  const frame = page.frameLocator('[data-testid="mcp-app-frame"]');
  // A press in the app, as the owner makes it: the pointer comes over the frame first (a frame the
  // owner left is closed to input until the pointer is over it again: ui/src/lib/frames.ts).
  const press = async (id: string) => {
    const box = (await frame.locator(id).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await frame.locator(id).click();
  };
  await expect(frame.locator("#first")).toHaveText("first: blue has 0 points");
  await expect(frame.locator("body")).toHaveAttribute("data-host-platform", "web");
  await expect(frame.locator("#theme")).toHaveText(/theme: (light|dark)/);
  // Sized to its content: the app said how tall it is.
  const tall = await app.locator(".k-mcpapp-frame").evaluate((el) => el.getBoundingClientRect().height);
  expect(tall).toBeGreaterThan(48);
  // The page reaches only what its server declared, with scripts only and no same origin.
  const frameEl = app.getByTestId("mcp-app-frame");
  expect(await frameEl.getAttribute("sandbox")).toBe("allow-scripts");
  const pageRes = await request.get((await frameEl.getAttribute("src"))!);
  const csp = pageRes.headers()["content-security-policy"]!;
  expect(csp).toContain("sandbox allow-scripts");
  expect(csp).toContain("connect-src https://api.example.com;");
  expect(csp).toContain("script-src 'unsafe-inline' https://cdn.example.com;");
  expect(csp).not.toContain("'self'");
  await shoot(page, "mcp-apps-01-drawn");
  // A reconnect refreshes the app record. The same open frame must keep receiving host changes.
  await frame.locator("body").evaluate(el => { el.dataset.beforeReconnect = "yes"; });
  const appId = await app.getAttribute("data-app");
  const refresh = page.waitForResponse(r => r.url().endsWith(`/mcp-apps/${appId}`) && r.ok());
  await socket!.close({ code: 4000, reason: "test reconnect" });
  await refresh;
  await expect(frame.locator("body")).toHaveAttribute("data-before-reconnect", "yes");
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect(frame.locator("#theme")).toHaveText("theme: dark");
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await expect(frame.locator("#theme")).toHaveText("theme: light");

  // The app's call goes through the session's gate: a card, as the model's call of tally would have.
  await press("#tally");
  const card = page.getByTestId("approval").first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  // The card says the app asks, not the model.
  await expect(card.getByTestId("approval-notice")).toHaveText(`The ${NAME} app asks to use ${NAME}__tally.`);
  await shoot(page, "mcp-apps-02-asks");
  await card.getByTestId("allow-once").click();
  await expect(frame.locator("#out")).toHaveText("tally: blue has 1 points");
  const calls = app.getByTestId("mcp-app-call");
  await expect(calls).toHaveCount(1);
  await expect(calls.first()).toContainText("Called");
  await expect(calls.first()).toContainText("blue has 1 points");

  // A tool its server keeps from apps, and another server's tool, are refused, each with a line.
  await press("#secret");
  await expect(frame.locator("#out")).toHaveText(`secret refused: ${NAME} keeps its tool secret from its apps`);
  await press("#other");
  await expect(frame.locator("#out")).toHaveText(`echo__echo refused: ${NAME} offers no tool echo__echo: an app calls only its own server's tools`);
  await expect(calls).toHaveCount(3);
  await expect(calls.nth(1)).toContainText("Refused");
  await expect(calls.nth(2)).toContainText("echo__echo");

  // A link waits for the owner's press; dismissed, the app is told so and nothing opens.
  const opened: string[] = [];
  page.context().on("page", (p) => opened.push(p.url()));
  await press("#link");
  const ask = app.getByTestId("mcp-app-link");
  await expect(ask).toBeVisible();
  await expect(app.getByTestId("mcp-app-link-url")).toHaveText("https://example.com/rules");
  await shoot(page, "mcp-apps-03-link");
  await ask.getByTestId("mcp-app-link-dismiss").click();
  await expect(frame.locator("#out")).toHaveText("link refused: Link opening denied by user");
  expect(opened).toEqual([]);

  // A message goes to the model as the app's, shown to the owner as not theirs.
  await press("#say");
  await expect(frame.locator("#out")).toHaveText("message: sent");
  const said = page.getByTestId("channel-event");
  await expect(said).toBeVisible({ timeout: 20_000 });
  await expect(said.getByTestId("channel-source")).toHaveText(`${NAME} app`);
  await expect(said).toContainText("The board says blue leads.");
  await expect(page.getByTestId("turn-end")).toHaveCount(2, { timeout: 60_000 });
  const told = ((await (await request.get(`/api/sessions/${session.id}`)).json()).events as any[]).find((e) => e.kind === "user" && e.data.kind === "channel");
  expect(told.data.text).toContain("not the owner's words");
  await shoot(page, "mcp-apps-04-message");

  // A reload draws the same app from what the session kept, with the calls it made.
  await page.reload();
  const again = page.getByTestId("mcp-app");
  await expect(again).toHaveAttribute("data-state", "ready", { timeout: 20_000 });
  await expect(page.frameLocator('[data-testid="mcp-app-frame"]').locator("#first")).toHaveText("first: blue has 0 points");
  await expect(again.getByTestId("mcp-app-call")).toHaveCount(3);
  await shoot(page, "mcp-apps-05-reloaded");

  // The owner replaces the server by another under the same name: the kept app reaches nothing of it.
  expect((await request.delete(`/api/mcp/servers/${NAME}`)).ok()).toBe(true);
  expect((await request.post("/api/mcp/servers", { data: { name: NAME, command: "bun", args: [FIXTURE] } })).ok()).toBe(true);
  await expect.poll(async () => (await server())?.state, { timeout: 30_000 }).toBe("ready");
  await press("#tally");
  await expect(frame.locator("#out")).toHaveText(`tally refused: this app came from another server named ${NAME}`);
  await expect(again.getByTestId("mcp-app-call")).toHaveCount(4);
  await expect(page.getByTestId("approval")).toHaveCount(0);

  // Once the last view closes, reconnecting needs none of this board's stored result.
  await page.getByTestId("new-session").click();
  await expect(again).toHaveCount(0);
  const boardPath = `/api/sessions/${session.id}/mcp-apps/${appId}`;
  let boardReads = 0;
  page.on("request", r => { if (new URL(r.url()).pathname === boardPath && r.method() === "GET") boardReads++; });
  const synced = page.waitForResponse(r => new URL(r.url()).pathname === "/api/sessions" && r.ok());
  await socket!.close({ code: 4000, reason: "test reconnect away from the board" });
  await synced;
  expect(boardReads).toBe(0);
  await page.locator(`[data-testid="session-row"][data-session="${session.id}"]`).click();
  await expect(again.getByTestId("mcp-app-call")).toHaveCount(4);
  await expect(frame.locator("#first")).toHaveText("first: blue has 0 points");
  expect(boardReads).toBe(1);

  const errors = (await (await request.get("/api/errors")).json()).errors as any[];
  expect(errors.length, JSON.stringify(errors.slice(0, 3).map((e) => e.message))).toBe(errorsBefore);
});

test("mcp apps: a page that never speaks is told, not left loading", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models.map((m: any) => m.id);
  test.skip(!models.includes(STAND_IN), "needs the scripted provider: the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  await request.delete(`/api/mcp/servers/${NAME}`).catch(() => {});
  expect((await request.post("/api/mcp/servers", { data: { name: NAME, command: "bun", args: [FIXTURE] } })).ok()).toBe(true);
  await expect.poll(async () => ((await (await request.get("/api/mcp/servers")).json()).servers as any[]).find((s) => s.name === NAME)?.state, { timeout: 30_000 }).toBe("ready");
  expect((await request.put(`/api/mcp/servers/${NAME}/reads`, { data: { tools: ["mute"] } })).ok()).toBe(true);
  const { session } = await (await request.post("/api/sessions", { data: { title: `Mute app ${Date.now()}`, model: STAND_IN } })).json();
  await page.goto(`/s/${session.id}`);
  await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([{ name: "mcp_call", input: { tool: `${NAME}__mute`, arguments: {} } }])}`);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("turn-end")).toBeVisible({ timeout: 60_000 });
  const app = page.getByTestId("mcp-app");
  await expect(app.getByTestId("mcp-app-loading")).toBeVisible();
  // Its handshake time passes with no word from the page (HANDSHAKE_MS, ten seconds).
  await expect(app).toHaveAttribute("data-state", "stalled", { timeout: 25_000 });
  await expect(app.getByTestId("mcp-app-stalled")).toHaveText("The app hasn’t finished starting after 10 seconds.");
  await shoot(page, "mcp-apps-06-stalled");
});
