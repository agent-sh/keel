import { expect, test } from "./isolate.ts";
import { peerProblem } from "./peer.ts";
import { execFileSync } from "node:child_process";
import { writeSite } from "./fixtures/dev-site.ts";
import { ask, HAIKU, openPanel, shoot } from "./shots.ts";

// Feature: the portal. A dev server the session starts shows up in the
// Preview panel; opened, it runs in a sandboxed frame through the portal
// (its root-relative assets, its own fetch and its hot-reload socket stay
// inside), and the element picker hands what was clicked to the message box.
// A session of another daemon gets the same preview through that daemon.
// A port free now, so the dev server never meets another one. Deleting the
// session at the end stops it (a session's commands go with it).
const PORT = Number(execFileSync("python3", ["-c", "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1])"], { encoding: "utf8" }).trim());
const SITE = `${process.env.HOME}/.cache/keel-work/bun/dev-fleet/site-e2e`;
const PEER = process.env.KEEL_PEER_URL ?? "http://127.0.0.1:47975";

const site = () => writeSite(SITE);
// A real model starts the dev server from words; the stand-in from its script. The preview is the product's part.
const START = ask(
  `Use the Bash tool once with run_in_background true to run: bun serve.ts ${PORT}. Then reply "started".`,
  `script:calls ${JSON.stringify([{ name: "Bash", input: { command: `bun serve.ts ${PORT}`, run_in_background: true } }])}`,
);

test("portal: the session's dev server in the preview, assets and fetch inside, picker", async ({ page, request }) => {
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  site();
  const s = (await (await request.post("/api/sessions", { data: { workspace: SITE, title: "Preview a site", model: HAIKU } })).json()).session;
  await request.put(`/api/sessions/${s.id}/permissions`, { data: { mode: "full-auto" } });

  try {
    await page.goto(`/s/${s.id}`);
    await page.getByTestId("composer").fill(START);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("turn-end")).toBeVisible({ timeout: 120_000 });

    await openPanel(page, "preview");
    const port = page.locator(`[data-testid="preview-port"][data-port="${PORT}"]`);
    await expect(port).toBeVisible({ timeout: 15_000 });
    await port.click();
    const frame = page.frameLocator('[data-testid="preview-frame"]');
    await expect(frame.locator("h1")).toHaveText("Portal works");
    await expect(frame.locator("h1")).toHaveCSS("color", "rgb(13, 148, 136)");
    await expect(frame.locator("#d")).toHaveText("fetched through the portal");
    await expect(frame.locator(".ws")).toHaveText(["hello from the dev server", "echo ping test-hmr"]);
    await shoot(page, "fleet-portal-01-preview");

    const composer = page.getByTestId("composer");
    await composer.fill("Please check these elements.");
    await page.getByTestId("preview-point").click();
    await expect(page.getByTestId("preview-point")).toHaveAttribute("aria-pressed", "true");
    const picked = (selector: string, text: string) => `In the preview (http://127.0.0.1:${PORT}/), the element \`${selector}\` ("${text}"): `;
    const heading = picked("html > body > h1", "Portal works");
    await frame.locator("h1").click();
    await expect(composer).toHaveValue(`Please check these elements.\n${heading}`);
    await shoot(page, "fleet-portal-02-picked");

    const opening = page.waitForEvent("popup");
    await page.getByTestId("panel-popout").click();
    const detached = await opening;
    const popupFrame = detached.frameLocator('[data-testid="preview-frame"]');
    const detail = picked("p#d", "fetched through the portal");
    await popupFrame.locator("#d").click();
    const draft = `Please check these elements.\n${heading}\n${detail}`;
    await expect(composer).toHaveValue(draft);
    await expect(detached.getByRole("status").filter({ hasText: "Added to session draft" })).toBeVisible();
    await shoot(detached, "fleet-portal-04-detached-pick");

    // Two picks made while the owner is writing elsewhere wait for this session alone.
    await page.goto("/");
    await composer.fill("A separate draft");
    await popupFrame.locator("h1").click();
    await popupFrame.locator("#d").click();
    await expect(detached.getByRole("status").filter({ hasText: "3 elements added to session draft" })).toBeVisible();
    await detached.getByTestId("panel-dock-here").click();
    await expect.poll(() => detached.isClosed()).toBe(true);
    await expect(composer).toHaveValue("A separate draft");
    await page.goto(`/s/${s.id}`);
    const fullDraft = `${draft}\n${heading}\n${detail}`;
    await expect(composer).toHaveValue(fullDraft);

    // A page reload keeps the chosen server and uses the daemon's current portal URL.
    await page.reload();
    await expect(composer).toHaveValue(fullDraft);
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    await openPanel(page, "preview");
    await expect(frame.locator("#d")).toHaveText("fetched through the portal");

    // Closed, the same address is gone.
    const url = (await (await request.get(`/api/sessions/${s.id}/portal`)).json()).ports.find((p: any) => p.port === PORT).url;
    await port.click();
    expect((await request.get(url)).status()).toBe(404);
    await page.reload();
    await openPanel(page, "preview");
    await expect(port).toBeVisible();
    await expect(page.getByTestId("preview-frame")).toHaveCount(0);

    const errors = (await (await request.get("/api/errors")).json()).errors;
    expect(errors.slice(0, errors.length - errorsBefore).filter((e: any) => e.source !== "provider")).toEqual([]);
  } finally {
    await request.delete(`/api/sessions/${s.id}`);
  }
});

test("portal: a session of another daemon, previewed through it, socket included", async ({ page, request }) => {
  const peerWhy = await peerProblem(request, PEER);
  test.skip(!!peerWhy, peerWhy ?? "");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  site();
  const { machines } = await (await request.get("/api/fleet/machines")).json();
  let m = machines.find((x: any) => x.daemon_url === PEER);
  if (!m) m = (await (await request.post("/api/fleet/machines", { data: { name: "devbox", daemon_url: PEER, workspace_root: SITE } })).json()).machines.find((x: any) => x.daemon_url === PEER);
  // The session lives on the other daemon, which starts the dev server.
  const s = (await (await request.post(`${PEER}/api/sessions`, { data: { workspace: SITE, title: "Preview over there", model: HAIKU } })).json()).session;
  await request.put(`${PEER}/api/sessions/${s.id}/permissions`, { data: { mode: "full-auto" } });
  try {
    await page.goto(`/s/${m.id}--${s.id}`);
    await page.getByTestId("composer").fill(START);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("turn-end")).toBeVisible({ timeout: 120_000 });

    await openPanel(page, "preview");
    const port = page.locator(`[data-testid="preview-port"][data-port="${PORT}"]`);
    await expect(port).toBeVisible({ timeout: 15_000 });
    await port.click();
    await expect(page.getByTestId("preview-frame")).toHaveAttribute("src", new RegExp(`^/fleet-portal/${m.id}/${s.id}/${PORT}/`));
    const frame = page.frameLocator('[data-testid="preview-frame"]');
    await expect(frame.locator("h1")).toHaveCSS("color", "rgb(13, 148, 136)");
    await expect(frame.locator("#d")).toHaveText("fetched through the portal");
    await expect(frame.locator(".ws")).toHaveText(["hello from the dev server", "echo ping test-hmr"]);
    await shoot(page, "fleet-portal-03-remote");

    // Closed over there, this daemon's address for it is gone too.
    const src = (await page.getByTestId("preview-frame").getAttribute("src"))!;
    await port.click();
    // Closing travels to the other daemon and back: wait for it.
    await expect.poll(async () => (await request.get(src)).status()).toBe(404);
    const errors = (await (await request.get("/api/errors")).json()).errors;
    expect(errors.slice(0, errors.length - errorsBefore).filter((e: any) => e.source !== "provider")).toEqual([]);
  } finally {
    await request.delete(`${PEER}/api/sessions/${s.id}`);
  }
});
