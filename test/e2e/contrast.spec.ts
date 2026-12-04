import { expect, test } from "./isolate.ts";
import type { Page } from "./isolate.ts";
import { contrast } from "./text-contrast.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, boxTools, openPanel, shoot } from "./shots.ts";

// Feature: the color tokens read on every surface they are used on, in both
// themes. Warn text (a caption, or a chip on its own tint) has 4.5:1 against
// what is behind it, and the focus ring has 3:1 against the surface it is
// drawn on. Measured from the colors the browser paints, not from the token
// values, so a token outside sRGB is counted as it is shown.
const SURFACES = ["bg-bg", "bg-panel", "bg-raised", "bg-sunken"] as const;

// The contrast of each probe on each surface, both themes. A probe is the
// classes of the element whose color is read (its own background, if any, is
// painted first), or a CSS color to paint over the surface.
async function measure(page: Page, probes: { name: string; classes?: string; color?: string }[], surfaces: readonly string[] = SURFACES) {
  return page.evaluate(({ probes, surfaces }) => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    // Paints the colors one over the other and reads the pixel: what the screen shows, in sRGB.
    const flat = (...colors: string[]) => {
      ctx.clearRect(0, 0, 1, 1);
      for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: number[], b: number[]) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const out: { theme: string; surface: string; probe: string; ratio: number }[] = [];
    const root = document.documentElement;
    const was = root.classList.contains("dark");
    for (const theme of ["light", "dark"]) {
      root.classList.toggle("dark", theme === "dark");
      for (const surface of surfaces) {
        for (const p of probes) {
          const box = document.createElement("div");
          box.className = surface;
          const el = document.createElement("span");
          el.className = p.classes ?? "";
          el.textContent = "probe";
          box.append(el);
          document.body.append(box);
          const under = getComputedStyle(box).backgroundColor;
          const own = getComputedStyle(el).backgroundColor;
          const behind = flat(under, own);
          const drawn = flat(under, own, p.color ? getComputedStyle(root).getPropertyValue(p.color) : getComputedStyle(el).color);
          out.push({ theme, surface, probe: p.name, ratio: Math.round(ratio(drawn, behind) * 100) / 100 });
          box.remove();
        }
      }
    }
    root.classList.toggle("dark", was);
    return out;
  }, { probes, surfaces });
}

test("higher text contrast follows the system or a saved choice across windows", async ({ page }) => {
  await page.emulateMedia({ contrast: "no-preference" });
  await page.goto("/settings/general");
  const group = page.getByRole("radiogroup", { name: "Text contrast" });
  const system = group.getByRole("radio", { name: "System" });
  const higher = group.getByRole("radio", { name: "Higher" });
  const enabled = (p: Page) => p.locator("html[data-high-text-contrast]");
  await expect(system).toBeChecked();
  await expect(enabled(page)).toHaveCount(0);
  const probes = [
    { name: "timestamp", classes: "k-row-time" },
    { name: "secondary text", classes: "text-muted" },
    { name: "code comment", classes: "th-comment" },
  ];
  const surfaces = [...SURFACES, "bg-code"];
  const normal = await measure(page, probes, surfaces);
  const syntax = ["keyword", "string", "number", "function", "type", "property", "tag", "deleted", "inserted"]
    .map(name => ({ name, classes: `th-${name}` }));
  const normalCode = await measure(page, syntax, ["bg-code"]);
  const second = await page.context().newPage();
  try {
    await second.emulateMedia({ contrast: "no-preference" });
    await second.goto("/settings/general");
    await expect(second.getByRole("radiogroup", { name: "Text contrast" })).toBeVisible();
    await higher.click();
    await expect(enabled(page)).toHaveCount(1);
    await expect(enabled(second)).toHaveCount(1);
    const boosted = await measure(page, probes, surfaces);
    const boostedCode = await measure(page, syntax, ["bg-code"]);
    const status = await measure(page, [
      { name: "error", classes: "text-danger bg-danger-soft" },
      { name: "success", classes: "text-ok" },
      { name: "warning", classes: "text-warn bg-warn/15" },
      { name: "brass label", classes: "text-brass bg-brass-soft" },
      ...["need", "work", "wait", "fail"].map(name => ({ name, color: `--st-${name}-ink` })),
    ], surfaces);
    for (const theme of ["light", "dark"]) {
      const lowest = Math.min(...status.filter(row => row.theme === theme).map(row => row.ratio));
      console.log(`${theme} minimum higher-contrast status text: ${lowest}:1`);
    }
    expect(status.filter(row => row.ratio < 7)).toEqual([]);
    for (const theme of ["light", "dark"]) {
      const minimum = (rows: typeof normalCode) => Math.min(...rows.filter(row => row.theme === theme).map(row => row.ratio));
      console.log(`${theme} minimum highlighting contrast: ${minimum(normalCode)}:1 default, ${minimum(boostedCode)}:1 higher`);
    }
    for (const [i, row] of boostedCode.entries()) {
      expect(row.ratio, `${row.theme} ${row.probe}`).toBeGreaterThan(normalCode[i]!.ratio);
      expect(row.ratio, `${row.theme} ${row.probe}`).toBeGreaterThanOrEqual(7);
    }
    for (const [i, row] of boosted.entries()) {
      expect(row.ratio).toBeGreaterThan(normal[i]!.ratio);
      expect(row.ratio).toBeGreaterThanOrEqual(10);
    }
    for (const theme of ["light", "dark"]) {
      const minimum = (rows: typeof normal) => Math.min(...rows.filter((r) => r.theme === theme).map((r) => r.ratio));
      console.log(`${theme} minimum secondary text contrast: ${minimum(normal)}:1 system default, ${minimum(boosted)}:1 higher`);
    }
    await shoot(page, "settings-higher-text-contrast");
    await page.reload();
    await expect(higher).toBeChecked();
    await expect(enabled(page)).toHaveCount(1);
    await system.click();
    await expect(enabled(page)).toHaveCount(0);
    await expect(enabled(second)).toHaveCount(0);
    await page.emulateMedia({ contrast: "more" });
    await expect(enabled(page)).toHaveCount(1);
    await expect(system).toBeChecked();
    await page.emulateMedia({ contrast: "no-preference" });
    await expect(enabled(page)).toHaveCount(0);
  } finally { await second.close(); }
});

test("earlier side questions keep their readable text and identify the follow-up thread", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models;
  test.skip(!models.some((m: { id: string }) => m.id === "scripted:stand-in"), "needs the stand-in for two side answers");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:stand-in", title: "Build checks" } })).json();
  try {
    await page.goto(`/s/${session.id}`);
    await openPanel(page, "side");
    const panel = page.getByTestId("side-questions");
    const threads = panel.getByTestId("side-thread");
    const input = panel.getByTestId("side-input");
    await input.fill("Which checks cover the desktop build?");
    await input.press("Enter");
    await expect(threads).toHaveCount(1);
    await panel.getByRole("button", { name: "New thread" }).click();
    await expect(input).toHaveAttribute("placeholder", "Ask a side question");
    await input.fill("How can I check the installed revision?");
    await input.press("Enter");
    await expect(threads).toHaveCount(2);
    const minima: number[] = [];
    for (const preference of ["no-preference", "more"] as const) {
      await page.emulateMedia({ contrast: preference });
      await expect(page.locator("html[data-high-text-contrast]")).toHaveCount(preference === "more" ? 1 : 0);
      for (const theme of ["light", "dark"]) {
        await page.evaluate(theme => {
          document.documentElement.classList.add("theme-switch");
          document.documentElement.classList.toggle("dark", theme === "dark");
        }, theme);
        const earlier = threads.first();
        const ratios = await Promise.all([
          earlier.getByTestId("side-answer").locator("p").first(),
          earlier.getByTestId("side-put"), earlier.locator("p.tabular-nums"),
        ].map(el => el.evaluate(contrast)));
        console.log(`${theme} ${preference} earlier answer, action and usage: ${ratios.map(r => r.toFixed(2)).join(", ")}`);
        minima.push(Math.min(...ratios));
      }
    }
    expect(Math.min(...minima)).toBeGreaterThanOrEqual(7);
    await expect(threads.first().getByText("Earlier thread", { exact: true })).toBeVisible();
    await expect(threads.last().getByText("Current thread", { exact: true })).toBeVisible();
    await expect(input).toHaveAttribute("placeholder", "Ask a follow-up");
    await shoot(page, "side-thread-text-contrast");
  } finally { await request.delete(`/api/sessions/${session.id}`); }
});

test("a rejected plan keeps its explanation and proposed steps readable", async ({ page, request }) => {
  const model = "scripted:gpt-stand-in";
  const models = (await (await request.get("/api/models")).json()).models as { id: string }[];
  test.skip(!models.some(m => m.id === model), "needs the GPT stand-in to submit a rejected plan");
  const { session } = await (await request.post("/api/sessions", { data: { model, title: "Desktop build checks" } })).json();
  try {
    const plan = [
      { step: "Build the app", status: "completed" },
      { step: "Check the signature", status: "in_progress" },
      { step: "Open the app", status: "in_progress" },
      { step: "Record the result", status: "pending" },
    ];
    const calls = [{ name: "update_plan", input: { explanation: "Verify the desktop build before release.", plan } }];
    await page.goto(`/s/${session.id}`);
    const composer = page.getByTestId("composer");
    await composer.fill(ask("Show the proposed desktop verification steps.", `script:calls ${JSON.stringify(calls)}`));
    await composer.press("Enter");
    const call = page.locator('[data-testid="tool-call"][data-tool="update_plan"]');
    await expect(call.getByTestId("plan-rejected")).toContainText("At most one step can be in_progress");
    const trigger = call.getByRole("button", { name: /Plan update not applied/ });
    if (await trigger.getAttribute("aria-expanded") === "false") await trigger.click();
    const card = call.getByTestId("plan");
    await expect(card.getByRole("listitem")).toHaveCount(plan.length);
    const labels = [card.locator("p"), ...plan.map(item => card.getByText(item.step, { exact: true }))];
    const minima: number[] = [];
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => {
        document.documentElement.classList.add("theme-switch");
        document.documentElement.classList.toggle("dark", theme === "dark");
      }, theme);
      const ratios = await Promise.all(labels.map(label => label.evaluate(contrast)));
      console.log(`${theme} rejected plan explanation and steps: ${ratios.map(r => r.toFixed(2)).join(", ")}`);
      minima.push(Math.min(...ratios));
    }
    await shoot(page, "rejected-plan-text");
    expect(Math.min(...minima)).toBeGreaterThanOrEqual(7);
    await page.emulateMedia({ contrast: "more" });
    await expect(page.locator("html[data-high-text-contrast]")).toHaveCount(1);
    const reason = call.getByTestId("plan-rejected").getByText(/At most one step/);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
      const ratio = await reason.evaluate(contrast);
      console.log(`${theme} higher-contrast plan rejection: ${ratio.toFixed(2)}:1`);
      expect(ratio).toBeGreaterThanOrEqual(7);
    }
    await shoot(page, "rejected-plan-higher-contrast");
  } finally { await request.delete(`/api/sessions/${session.id}`); }
});

test("higher text contrast keeps terminal output readable with dim and custom ANSI colors", async ({ page, request }) => {
  const model = process.env.KEEL_TEST_MODEL ?? "scripted:stand-in";
  test.skip(!model.startsWith("scripted:"), "the stand-in runs a command with known colors");
  const workspace = test.info().outputPath("station-checks");
  mkdirSync(workspace, { recursive: true });
  const { session } = await (await request.post("/api/sessions", { data: { model, workspace, title: "Station checks" } })).json();
  const base = `/api/sessions/${session.id}`;
  try {
    await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
    await page.emulateMedia({ contrast: "no-preference" });
    await page.goto(`/s/${session.id}`);
    const reports = [
      ["2", "Waiting for a reading"], ["31", "Gauge unavailable"], ["32", "Gauge ready"],
      ["38;5;16", "Relay connected"], ["38;2;255;255;255", "Calibration complete"],
      ["38;2;153;153;153;48;2;153;153;153", "Sample recorded"],
      ["38;2;255;255;255;48;2;0;0;0", "Report saved"],
      ["38;2;0;0;0;48;2;255;255;255", "Run complete"],
      ["38;5;50;48;5;203", "Sensor restored"], ["38;5;203;48;5;50", "Sensor offline"],
    ];
    writeFileSync(join(workspace, "stations.sh"), "printf '" + reports.map(([sgr, text]) => `\\033[${sgr}m${text}\\033[0m\\n`).join("") + "'\n");
    await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([{ name: "Bash", input: { command: "sh stations.sh", description: "Check station readings" } }])}`);
    await page.getByTestId("composer").press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    // The stand-in quotes the first 300 characters it actually received. Every station fits
    // when the model gets the words, while the terminal below still uses the program's colors.
    const plain = reports.map(([, text]) => text).join("\n");
    const { events } = await (await request.get(base)).json();
    const carried = events.findLast((e: any) => e.kind === "assistant").data.blocks.find((b: any) => b.type === "text").text;
    expect(carried.split("\n\n")[0]).toBe(`Done with 1 call. Last result: ${plain}`);
    const raw = events.find((e: any) => e.kind === "tool_result").data.results[0].content.split("\n\n")[0];
    expect(raw).toBe(reports.map(([sgr, text]) => `\x1b[${sgr}m${text}\x1b[0m`).join("\n"));
    console.log(`Station readings: ${Buffer.byteLength(raw)} bytes in the transcript, ${Buffer.byteLength(plain)} bytes in the model's result`);
    await expect(page.getByTestId("assistant-text").last()).toContainText("Sensor offline");
    const card = page.getByTestId("tool-call").last();
    await card.locator("button").first().click();
    const output = card.getByTestId("terminal").locator("pre").last();
    const words = (index: number) => output.getByText(reports[index]![1]!, { exact: true });
    await expect(words(5)).toBeVisible();
    await expect(words(4)).toHaveCSS("color", "rgb(255, 255, 255)");
    expect(await words(5).evaluate(contrast)).toBe(1);
    await page.emulateMedia({ contrast: "more" });
    await expect(page.locator("html[data-high-text-contrast]")).toHaveCount(1);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((t) => {
        document.documentElement.classList.add("theme-switch");
        document.documentElement.classList.toggle("dark", t === "dark");
      }, theme);
      const ratios = await Promise.all(reports.map((_, index) => words(index).evaluate(contrast)));
      console.log(`${theme} terminal contrast ${ratios.map(r => r.toFixed(2)).join(", ")}`);
      expect(Math.min(...ratios), theme).toBeGreaterThanOrEqual(7);
      const colors = await Promise.all([1, 2].map(i => words(i).evaluate(el => getComputedStyle(el).color)));
      expect(colors[0]).not.toBe(colors[1]);
    }
    await shoot(page, "higher-contrast-terminal-output");
    await page.emulateMedia({ contrast: "no-preference" });
    await expect(words(4)).toHaveCSS("color", "rgb(255, 255, 255)");
    expect(await words(0).evaluate(contrast)).toBeGreaterThanOrEqual(4.5);
  } finally { await request.delete(base); }
});

test("named ANSI readings and navigation stay readable on the default report surface", async ({ page, request }) => {
  test.skip(!(process.env.KEEL_TEST_MODEL ?? "scripted:stand-in").startsWith("scripted:"), "the stand-in returns known report colors");
  const workspace = test.info().outputPath("color-survey");
  mkdirSync(workspace, { recursive: true });
  const rows = ["Instrument notes", "Probe offline", "Relay ready", "Pressure warning", "Flow readings", "Valve setting", "Sensor status", "Last observation"];
  const report = (dim: boolean) => rows.map((label, i) => `\x1b[${dim ? "2;" : ""}${30 + i}m${label}${dim ? " (previous)" : ""}\x1b[0m`).join("\n");
  writeFileSync(join(workspace, "station.txt"), report(false) + "\n\n" + report(true) + "\nSurvey complete.");
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:claude-stand-in", workspace, title: "Station readings" } })).json();
  const base = `/api/sessions/${session.id}`;
  try {
    await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
    await page.emulateMedia({ contrast: "no-preference" });
    await page.addInitScript(() => localStorage.setItem("keel.workbench", "false"));
    await page.goto(`/s/${session.id}`);
    const code = 'console.log("Checking stations.\\n".repeat(65)); return await Bun.file("station.txt").text();';
    await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([{ name: "run_code", input: { code } }])}`);
    await page.getByTestId("composer").press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    const folded = page.getByTestId("work-fold");
    if (await folded.isVisible()) await folded.click();
    const program = page.locator('[data-tool="run_code"]');
    const toggle = program.getByRole("button").first();
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    const output = program.getByTestId("code-output");
    const controls = program.getByRole("group", { name: "Navigate output" }).getByRole("button");
    await expect(controls.first()).toBeVisible();
    const minima = [];
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => {
        document.documentElement.classList.add("theme-switch");
        document.documentElement.classList.toggle("dark", theme === "dark");
      }, theme);
      const readings = await Promise.all((await output.locator(".k-ansi").all()).map(el => el.evaluate(contrast)));
      expect(readings).toHaveLength(2 * rows.length);
      const buttons = await Promise.all((await controls.all()).map(el => el.evaluate(contrast)));
      const groups = [readings.slice(0, rows.length), readings.slice(rows.length), buttons];
      const values = groups.map(group => Math.min(...group));
      console.log(`${theme} report contrast: named ${values[0]!.toFixed(2)}, dim ${values[1]!.toFixed(2)}, navigation ${values[2]!.toFixed(2)}`);
      minima.push(...values);
    }
    await shoot(page, "station-report-colors");
    expect(Math.min(...minima)).toBeGreaterThanOrEqual(4.5);
  } finally { await request.delete(base); }
});

test("Code Mode reports display and copy colored shell readings", async ({ page, request, context }) => {
  test.skip(!(process.env.KEEL_TEST_MODEL ?? "scripted:stand-in").startsWith("scripted:"), "the stand-in returns known shell readings from a program");
  const workspace = test.info().outputPath("code-stations");
  mkdirSync(workspace, { recursive: true });
  const pressure = "2;38;2;153;153;153;48;2;153;153;153";
  const temperature = "1;38:2::220:160:4;48:2:0:10:20:0";
  writeFileSync(join(workspace, "report.sh"), `printf '\\033[${pressure}mPressure stable\\033[0m\\n\\033[${temperature}mTemperature rising\\033[0m\\nInternal diagnostic\\n'\n`);
  const { session } = await (await request.post("/api/sessions", { data: { model: "scripted:claude-stand-in", workspace, title: "Pressure readings" } })).json();
  const base = `/api/sessions/${session.id}`;
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } });
    await page.goto(`/s/${session.id}`);
    const code = [
      'const readings = await tools.Bash({command: "sh report.sh"});',
      'return readings.split("\\n").slice(0, 2).join("\\n") + "\\n北 · Literal notation: \\\\x1b[32m";',
    ].join("\n");
    await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([{ name: "run_code", input: { code } }])}`);
    await page.getByTestId("composer").press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(1);
    const { events } = await (await request.get(base)).json();
    const report = "Pressure stable\nTemperature rising\n北 · Literal notation: \\x1b[32m";
    const raw = `\x1b[${pressure}mPressure stable\x1b[0m\n\x1b[${temperature}mTemperature rising\x1b[0m\n北 · Literal notation: \\x1b[32m`;
    expect(events.find((e: any) => e.kind === "tool_result").data.results[0].content).toBe(raw);
    expect(events.findLast((e: any) => e.kind === "assistant").data.blocks.find((b: any) => b.type === "text").text).toContain(raw);
    expect(await page.getByTestId("assistant-text").last().innerText()).toContain(report.replaceAll("\n", " "));
    const program = page.locator('[data-tool="run_code"]');
    const toggle = program.getByRole("button").first();
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    const output = program.getByTestId("code-output");
    expect(await output.textContent()).toBe(report);
    const label = program.getByText(/^Returned to the model/);
    const ratios: number[] = [];
    for (const dark of [false, true]) {
      await page.evaluate(dark => {
        document.documentElement.classList.add("theme-switch");
        document.documentElement.classList.toggle("dark", dark);
      }, dark);
      ratios.push(await label.evaluate(contrast));
    }
    console.log(`Program result label in light and dark: ${ratios.map(ratio => ratio.toFixed(2)).join(", ")}:1.`);
    expect(Math.min(...ratios)).toBeGreaterThanOrEqual(7);
    await expect(label).toHaveText(`Returned to the model · ${Buffer.byteLength(raw)} bytes`);
    const copySource = program.getByRole("button", { name: "Copy program source" });
    await copySource.focus();
    await copySource.press("Enter");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code);
    const alert = output.getByText("Temperature rising", { exact: true });
    await expect(alert).toHaveCSS("color", "rgb(220, 160, 4)");
    await expect(alert).toHaveCSS("background-color", "rgb(10, 20, 0)");
    await expect(alert).toHaveCSS("text-decoration-line", "none");
    await expect(alert).toHaveClass(/font-semibold/);
    const reading = output.getByText("Pressure stable", { exact: true });
    await page.emulateMedia({ contrast: "more" });
    await expect(page.locator("html[data-high-text-contrast]")).toHaveCount(1);
    for (const dark of [false, true]) {
      await page.evaluate(dark => {
        document.documentElement.classList.add("theme-switch");
        document.documentElement.classList.toggle("dark", dark);
      }, dark);
      const ratio = await reading.evaluate(contrast);
      console.log(`Code Mode reading contrast in ${dark ? "dark" : "light"} theme: ${ratio.toFixed(2)}:1`);
      expect(ratio).toBeGreaterThanOrEqual(7);
    }
    await output.hover();
    await program.getByTestId("copy-output").last().click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(report);
    await shoot(page, "code-mode-reading-contrast");
  } finally { await request.delete(base); }
});

test("warn text reads on every surface in both themes", async ({ page }) => {
  await page.goto("/settings/general");
  await page.getByTestId("text-size").waitFor();
  const got = await measure(page, [
    { name: "caption", classes: "text-caption text-warn" },
    { name: "chip", classes: "bg-warn/15 text-micro text-warn" },
  ]);
  console.log(got.map((g) => `${g.theme} ${g.surface} ${g.probe} ${g.ratio}`).join("\n"));
  expect(got).toHaveLength(16);
  expect(got.filter((g) => g.ratio < 4.5)).toEqual([]);
  // An icon in the warn color is a mark, not a word: it keeps the amber fill, and so does a bar (the context arc).
  for (const dark of [false, true]) {
    const c = await page.evaluate((dark) => {
      const root = document.documentElement;
      const was = root.classList.contains("dark");
      root.classList.toggle("dark", dark);
      const mk = (tag: string, cls: string) => { const el = document.createElementNS("http://www.w3.org/2000/svg", tag); el.setAttribute("class", cls); document.body.append(el); return el; };
      const icon = mk("svg", "text-warn"), arc = mk("svg", "stroke-warn");
      const word = Object.assign(document.createElement("span"), { className: "text-warn" }), fill = Object.assign(document.createElement("span"), { className: "bg-warn" });
      document.body.append(word, fill);
      const out = { icon: getComputedStyle(icon).color, arc: getComputedStyle(arc).stroke, word: getComputedStyle(word).color, fill: getComputedStyle(fill).backgroundColor };
      for (const el of [icon, arc, word, fill]) el.remove();
      root.classList.toggle("dark", was);
      return out;
    }, dark);
    expect(c.icon).toBe(c.fill);
    expect(c.arc).toBe(c.fill);
    if (!dark) expect(c.word).not.toBe(c.fill);
  }
});

// The other amber words: brass text (a caption, a chip on brass-soft) and the
// "working" state word of a session row, a rail card and a station head. In
// light they take the same ink as warn text; their icons keep the fill.
test("amber state words and brass text read on every surface in both themes", async ({ page }) => {
  await page.goto("/settings/general");
  await page.getByTestId("text-size").waitFor();
  const got = await measure(page, [
    { name: "brass caption", classes: "text-caption text-brass" },
    { name: "brass chip", classes: "bg-brass-soft text-micro text-brass" },
    { name: "working word", color: "--st-work-ink" },
  ]);
  console.log(got.map((g) => `${g.theme} ${g.surface} ${g.probe} ${g.ratio}`).join("\n"));
  expect(got).toHaveLength(24);
  expect(got.filter((g) => g.ratio < 4.5)).toEqual([]);
  // The state words really wear that ink, and a brass icon keeps the brass fill. (A list row's word is
  // quiet: its mark is the row's one state signal, and only what needs the owner keeps its ink there.)
  for (const dark of [false, true]) {
    const c = await page.evaluate((dark) => {
      const root = document.documentElement;
      const was = root.classList.contains("dark");
      root.classList.toggle("dark", dark);
      const box = document.createElement("div");
      box.innerHTML = `<div class="k-rail-card" data-watch="work"><span class="k-rail-card-word">w</span></div><div class="k-station" data-watch="work"><span class="k-station-word">w</span></div><i style="color: var(--st-work-ink)">ink</i><svg class="text-brass"></svg><b class="bg-brass">fill</b>`;
      document.body.append(box);
      const color = (sel: string) => getComputedStyle(box.querySelector(sel)!).color;
      const out = { words: [".k-rail-card-word", ".k-station-word"].map(color), ink: color("i"), icon: color("svg"), fill: getComputedStyle(box.querySelector("b")!).backgroundColor };
      box.remove();
      root.classList.toggle("dark", was);
      return out;
    }, dark);
    expect(c.words).toEqual([c.ink, c.ink]);
    expect(c.icon).toBe(c.fill);
  }
});

// One palette for a state (ui/src/styles.css): the word of each state is 4.5:1 on every surface and its mark (a
// dot's ring, an edge, a bar, an icon) is 3:1, in both themes; a fill with words on it (the yellow chip of what
// needs you) has its own ink at 4.5:1 on it.
test("a state's words read at 4.5:1, its marks at 3:1, and its chip has its own ink", async ({ page }) => {
  await page.goto("/settings/general");
  await page.getByTestId("text-size").waitFor();
  const states = ["need", "work", "wait", "fail", "done"];
  const words = await measure(page, states.map((t) => ({ name: `${t} word`, color: `--st-${t}-ink` })));
  expect(words).toHaveLength(40);
  expect(words.filter((g) => g.ratio < 4.5)).toEqual([]);
  const marks = await measure(page, states.map((t) => ({ name: `${t} mark`, color: `--st-${t}` })));
  expect(marks.filter((g) => g.ratio < 3)).toEqual([]);
  const chip = await page.evaluate(() => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    const rgb = (c: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const lum = (c: number[]) => { const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const root = document.documentElement;
    const was = root.classList.contains("dark");
    const out: number[] = [];
    for (const dark of [false, true]) {
      root.classList.toggle("dark", dark);
      const css = getComputedStyle(root);
      const [x, y] = [lum(rgb(css.getPropertyValue("--st-need-fill"))), lum(rgb(css.getPropertyValue("--st-need-on")))].sort((a, b) => b - a);
      out.push(Math.round(((x! + 0.05) / (y! + 0.05)) * 100) / 100);
    }
    root.classList.toggle("dark", was);
    return out;
  });
  expect(chip.filter((r) => r < 4.5)).toEqual([]);
});

// The ring is drawn on the surface around the control (offset out of it), so
// the surface is what it has to stand off from: the grey rail and panels too.
test("the focus ring stands off every surface in both themes", async ({ page }) => {
  await page.goto("/settings/general");
  await page.getByTestId("text-size").waitFor();
  const got = await measure(page, [{ name: "ring", color: "--ring" }]);
  console.log(got.map((g) => `${g.theme} ${g.surface} ${g.probe} ${g.ratio}`).join("\n"));
  expect(got).toHaveLength(8);
  expect(got.filter((g) => g.ratio < 3)).toEqual([]);
  // The ring a control really gets is that token, two pixels wide.
  await page.getByTestId("text-size").getByRole("radio", { checked: true }).focus();
  await page.keyboard.press("ArrowRight");
  const ring = await page.locator(":focus").evaluate((el) => { const c = getComputedStyle(el); return { style: c.outlineStyle, width: c.outlineWidth }; });
  expect(ring.style).toBe("solid");
  expect(ring.width).toBe("2px");
});

// Every word the owner reads has 4.5:1 (3:1 for large text) in both themes:
// the quiet text tokens and the state colors used as words on each surface,
// and, on a real session with its Changes panel open, every text node on
// screen: the list's faint text, an earlier turn's stats (its icons step back,
// its words do not), a diff's line numbers and signs.
test("every text reads in both themes, an earlier turn's stats and a diff's line numbers too", async ({ page, request }) => {
  await page.goto("/settings/general");
  await page.getByTestId("text-size").waitFor();
  const tokens = await measure(page, ["faint", "muted", "danger", "ok", "st-fail", "st-done", "st-need", "st-work", "st-wait", "accent-ink"].map((t) => ({ name: t, classes: `text-caption text-${t}` })));
  expect(tokens).toHaveLength(80);
  expect(tokens.filter((g) => g.ratio < 4.5)).toEqual([]);
  const small = await measure(page, [
    { name: "timestamp", classes: "k-row-time" },
    { name: "label", classes: "k-label" },
    { name: "tool output", classes: "text-caption text-muted" },
    { name: "code comment", classes: "th-comment" },
  ], [...SURFACES, "bg-code"]);
  for (const theme of ["light", "dark"]) {
    const values = small.filter(row => row.theme === theme);
    console.log(`${theme} minimum small text contrast: ${Math.min(...values.map(row => row.ratio))}:1`);
  }
  expect(small.filter(row => row.ratio < 7)).toEqual([]);

  const model = process.env.KEEL_TEST_MODEL ?? "scripted:stand-in";
  test.skip(!model.startsWith("scripted:"), "the turns are scripted");
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `contrast-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "a.ts"), "// A comment.\nexport const a = 1;\nexport const b = 2;\n");
  execFileSync("git", ["init", "-q"], { cwd: ws });
  const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model, title: "Contrast of every text" } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode: "full-auto" } });
  const turns = async (n: number) => expect.poll(async () => {
    const r = await (await request.get(`/api/sessions/${session.id}`)).json();
    return !r.running && r.events.filter((e: any) => e.kind === "turn_end").length;
  }, { timeout: 60_000 }).toBe(n);
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text: `Change the file. script:calls ${JSON.stringify([{ name: "Edit", input: { file_path: join(ws, "a.ts"), old_string: "export const b = 2;", new_string: "export const b = 3;\nexport const c = 4;" } }])}` } });
  await turns(1);
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text: "And say it is done." } });
  await turns(2);
  await page.goto(`/s/${session.id}`);
  await openPanel(page, "changes");
  await page.locator(".k-diff-no").first().waitFor();
  await expect(page.getByTestId("turn-end")).toHaveCount(2);
  // The panel has faded in: nothing is read half way through its entrance.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running" || a.effect?.getComputedTiming().iterations === Infinity));

  const scan = () => page.evaluate(() => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    const rgba = (css: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = "#000"; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0]!, d[1]!, d[2]!, d[3]! / 255]; };
    const over = (f: number[], b: number[]) => [0, 1, 2].map((i) => f[i]! * f[3]! + b[i]! * (1 - f[3]!)).concat(1);
    const lum = (c: number[]) => { const v = c.slice(0, 3).map((u) => { u /= 255; return u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!; };
    const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
    // What is painted behind an element: every background up to the first opaque one, composed.
    const behind = (el: Element) => {
      const stack: number[][] = [];
      for (let p: Element | null = el; p; p = p.parentElement) { const c = rgba(getComputedStyle(p).backgroundColor); if (c[3]! > 0) stack.push(c); if (c[3] === 1) break; }
      let b = rgba(getComputedStyle(document.body).backgroundColor);
      for (const c of stack.reverse()) b = over(c, b);
      return b;
    };
    const low: string[] = [];
    const seen = new Set<Element>();
    let texts = 0, stats = 0, numbers = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent!.trim();
      const el = n.parentElement;
      if (!t || !el || seen.has(el) || el.closest("[disabled],[aria-disabled=true]")) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const s = getComputedStyle(el);
      if (s.visibility === "hidden") continue;
      let op = 1;
      for (let p: Element | null = el; p; p = p.parentElement) op *= Number(getComputedStyle(p).opacity);
      if (!op) continue;
      texts++;
      if (el.closest('[data-testid="turn-end"]')) stats++;
      if (el.closest(".k-diff-no")) numbers++;
      const fg = rgba(s.color);
      fg[3] = fg[3]! * op;
      const bg = behind(el);
      const cr = ratio(over(fg, bg), bg);
      const px = parseFloat(s.fontSize);
      const big = px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700);
      if (cr < (big ? 3 : 4.5)) low.push(`${Math.round(cr * 100) / 100} "${t.slice(0, 30)}" ${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`);
    }
    return { texts, stats, numbers, low };
  });
  // A reply's row (its time, tokens and cost) shows while the reply is pointed at: the
  // earlier turn's is pointed at, and read once it has faded in.
  const foot = page.getByTestId("turn-end").first();
  await foot.hover();
  await expect.poll(() => foot.evaluate((el) => [...el.children].every((c) => getComputedStyle(c).opacity === "1"))).toBe(true);
  // Both themes are read before either is judged, so a light failure still says what dark does.
  const seen: Record<string, Awaited<ReturnType<typeof scan>>> = {};
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => { document.documentElement.classList.add("theme-switch"); document.documentElement.classList.toggle("dark", t === "dark"); }, theme);
    const got = seen[theme] = await scan();
    console.log(`${theme}: ${got.texts} texts, ${got.stats} in turn stats, ${got.numbers} line numbers, ${got.low.length} under the ratio\n${got.low.join("\n")}`);
  }
  for (const theme of ["light", "dark"]) {
    const got = seen[theme]!;
    // The earlier turn's stats and the diff's numbers were on screen and counted.
    expect(got.stats, theme).toBeGreaterThan(3);
    expect(got.numbers, theme).toBeGreaterThan(2);
    expect(got.low, theme).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove("theme-switch"));
  await shoot(page, "contrast-every-text");

  // Revisiting a branch leaves the previous prompt and its outcome available in the timeline.
  const base = `/api/sessions/${session.id}`;
  const { events } = await (await request.get(base)).json();
  const previous = events.find((e: any) => e.kind === "user" && e.data.text === "And say it is done.");
  await request.post(`${base}/head`, { data: { head_event_id: previous.parent, leaf: false } });
  await request.post(`${base}/messages`, { data: { text: "List the files that changed." } });
  await openPanel(page, "timeline");
  const row = page.locator('[data-testid="timeline-row"][data-branch="other"]').filter({ hasText: "And say it is done." });
  const prompt = row.getByTestId("timeline-about");
  const outcome = row.getByText(/on a branch not shown/);
  await expect(prompt).toBeVisible();
  await expect(outcome).toBeVisible();
  const stamps = page.getByTestId("timeline-row").locator("time");
  expect(await stamps.evaluateAll(times => times.every(el => {
    const date = new Date(el.getAttribute("datetime")!);
    return el.textContent === date.toLocaleString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  }))).toBe(true);
  const readings: number[] = [];
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => {
      document.documentElement.classList.add("theme-switch");
      document.documentElement.classList.toggle("dark", theme === "dark");
    }, theme);
    const ratios = await Promise.all([prompt, outcome].map(el => el.evaluate(contrast)));
    console.log(`${theme} other branch prompt and outcome: ${ratios.map(r => r.toFixed(2)).join(", ")}`);
    readings.push(...ratios);
  }
  expect(Math.min(...readings)).toBeGreaterThanOrEqual(7);
  await shoot(page, "contrast-timeline-branch");
});

// The light theme has contrast of surface: steel frames the work (the rail),
// paper is the page, white is what is worked on (a card, a side panel). On
// Settings the rail, the section list and a card are not three greys, and a
// side panel is not a slab of the rail's color.
test("the light theme steps from steel to paper to white", async ({ page, request }) => {
  await page.setViewportSize({ width: 1920, height: 1040 });
  await page.goto("/settings/general");
  await page.getByTestId("text-size").waitFor();
  await page.evaluate(() => { document.documentElement.classList.add("theme-switch"); document.documentElement.classList.remove("dark"); });
  // The luminance of what is painted behind an element.
  const lumOf = (sel: string) => page.locator(sel).first().evaluate((el) => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    let color = "";
    for (let p: Element | null = el; p; p = p.parentElement) { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = getComputedStyle(p).backgroundColor; ctx.fillRect(0, 0, 1, 1); if (ctx.getImageData(0, 0, 1, 1).data[3] === 255) { color = getComputedStyle(p).backgroundColor; break; } }
    const d = ctx.getImageData(0, 0, 1, 1).data;
    const [r, g, b] = [d[0]!, d[1]!, d[2]!].map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return { color, lum: 0.2126 * r! + 0.7152 * g! + 0.0722 * b! };
  });
  const step = (a: { lum: number }, b: { lum: number }) => Math.round(((Math.max(a.lum, b.lum) + 0.05) / (Math.min(a.lum, b.lum) + 0.05)) * 1000) / 1000;
  const rail = await lumOf(".k-rail"), list = await lumOf(".k-settings-rail"), body = await lumOf(".k-settings-body"), card = await lumOf(".k-settings-body .k-card");
  console.log(`rail ${rail.color}; section list ${list.color}; page ${body.color}; card ${card.color}; rail to page ${step(rail, body)}, page to card ${step(body, card)}`);
  expect(list.color).toBe(body.color);
  expect(step(rail, body)).toBeGreaterThanOrEqual(1.12);
  expect(step(body, card)).toBeGreaterThanOrEqual(1.06);
  expect(card.lum).toBeGreaterThan(body.lum);
  expect(body.lum).toBeGreaterThan(rail.lum);

  const model = process.env.KEEL_TEST_MODEL ?? "scripted:stand-in";
  const { session } = await (await request.post("/api/sessions", { data: { model, title: "Surfaces in light" } })).json();
  await page.goto(`/s/${session.id}`);
  await openPanel(page, "files");
  await page.evaluate(() => { document.documentElement.classList.add("theme-switch"); document.documentElement.classList.remove("dark"); });
  const side = await lumOf('[data-testid="side-panel"]');
  expect(side.color).toBe(card.color);
  expect(step(rail, side)).toBeGreaterThanOrEqual(1.2);
  await shoot(page, "contrast-surfaces");

  // A card on the raised panel separates by its surface, not by a hairline alone: the
  // Session panel's sections are set into the panel on the page's paper. (The Tokens panel,
  // measured here first, has no tiles since it tells a session's cost as a list of turns.)
  await openPanel(page, "session");
  await expect.poll(() => page.getByTestId("side-panel").locator("section[class*=border-line]").count()).toBeGreaterThan(2);
  await page.evaluate(() => { document.documentElement.classList.add("theme-switch"); document.documentElement.classList.remove("dark"); });
  const tile = await page.getByTestId("side-panel").evaluate((panel) => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 1;
    const ctx = cv.getContext("2d", { willReadFrequently: true })!;
    const lum = (css: string) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; if (d[3] !== 255) return null; const [r, g, b] = [d[0]!, d[1]!, d[2]!].map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
    const own = lum(getComputedStyle(panel).backgroundColor)!;
    // The bordered boxes in the panel's body that paint a surface of their own.
    const cards = [...panel.querySelectorAll<HTMLElement>(":scope > :not(.k-surface-head) *")].filter((el) => parseFloat(getComputedStyle(el).borderTopWidth) >= 1 && el.getBoundingClientRect().width > 80 && el.getBoundingClientRect().height > 40 && lum(getComputedStyle(el).backgroundColor) !== null);
    return { n: cards.length, steps: cards.map((el) => { const l = lum(getComputedStyle(el).backgroundColor)!; return Math.round(((Math.max(l, own) + 0.05) / (Math.min(l, own) + 0.05)) * 1000) / 1000; }) };
  });
  console.log(`cards on the raised panel: ${tile.n}, steps ${[...new Set(tile.steps)].join(", ")}`);
  expect(tile.n).toBeGreaterThan(2);
  expect(Math.min(...tile.steps)).toBeGreaterThanOrEqual(1.06);
  await shoot(page, "contrast-card-on-panel");
});

// Words that must not go under the ratio on their own ground: the folded rail's quietest
// (its count of the sessions at rest, a row at rest), and the name of a switch that is off
// with its group (Network in the sandbox), which was dimmed with its switch.
test("the folded rail's quiet words and a switched-off setting's name read in both themes", async ({ page, request }) => {
  const model = process.env.KEEL_TEST_MODEL ?? "scripted:stand-in";
  const { session } = await (await request.post("/api/sessions", { data: { model, title: "Words on their own ground" } })).json();
  await page.setViewportSize({ width: 1920, height: 1040 });
  await page.goto(`/s/${session.id}`);
  await (await boxTools(page)).getByTestId("permission-menu").first().click();
  const name = page.getByText("Network in the sandbox");
  await name.waitFor();
  await expect(page.getByRole("dialog").filter({ has: name })).toHaveCSS("opacity", "1");
  const got: string[] = [];
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => { document.documentElement.classList.add("theme-switch"); document.documentElement.classList.toggle("dark", t === "dark"); }, theme);
    const network = await name.evaluate(contrast);
    // The folded rail's quietest words: the count of the sessions at rest, and a row at rest.
    const tally = await page.evaluate((fn) => {
      const rail = document.createElement("div");
      rail.className = "k-rail";
      rail.innerHTML = '<button class="k-tick k-tick-rest"><span class="k-tick-word">+27</span></button><button class="k-tick" data-watch="done"><span class="k-tick-word">Notes</span></button>';
      document.body.append(rail);
      const r = Math.min(...[...rail.querySelectorAll("span")].map((el) => new Function(`return (${fn})`)()(el) as number));
      rail.remove();
      return r;
    }, contrast.toString());
    got.push(`${theme}: network ${network}, folded rail's count ${tally}`);
    expect(network, `${theme} network`).toBeGreaterThanOrEqual(4.5);
    expect(tally, `${theme} tally`).toBeGreaterThanOrEqual(4.5);
  }
  console.log(got.join("\n"));
});
