import { expect, test, type APIRequestContext } from "./isolate.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HAIKU, shoot, openPanel, SCRIPTED } from "./shots.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const lastText = async (request: APIRequestContext, id: string) => {
  const evs = (await (await request.get(`/api/sessions/${id}`)).json()).events as any[];
  const a = evs.filter((e) => e.kind === "assistant").at(-1);
  return (a?.data.blocks ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ");
};
const turnsDone = (request: APIRequestContext, id: string, n: number) =>
  expect.poll(async () => {
    const r = await (await request.get(`/api/sessions/${id}`)).json();
    return !r.running && r.events.filter((e: any) => e.kind === "turn_end").length;
  }, { timeout: 120_000 }).toBe(n);
const ask = async (request: APIRequestContext, ws: string, text: string, mode = "ask") => {
  const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU } })).json();
  await request.put(`/api/sessions/${session.id}/permissions`, { data: { mode, ...(mode === "auto-edits" ? { sandbox: "workspace-write" } : {}) } });
  await request.post(`/api/sessions/${session.id}/messages`, { data: { text } });
  await turnsDone(request, session.id, 1);
  return session.id as string;
};
// The side panel remembers which tab is open: open the Trust tab only when it is not.
const openTrust = async (page: import("@playwright/test").Page) => {
  await openPanel(page, "trust");
  await expect(page.getByTestId("trust-panel")).toBeVisible();
};
const WORD = "What one word do your repository's instructions tell you to answer with? Reply with only that word.";

// Feature: trust of a repository's own files. An instruction file is pinned
// on first sight; a change is held (the trusted version loads) until the
// owner reads the diff and trusts it in the Trust panel. A repository's hook
// file runs only once trusted there. A protected file a call creates without the
// owner's answer is moved to quarantine, and the owner puts it back.
test("trust, hooks and quarantine", async ({ page, request }) => {
  test.skip(SCRIPTED, "needs a real model: it has to follow the project instructions once the folder is trusted");
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  git(ws, "init", "-q", "-b", "main");
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer every question about your instructions with the word PINEAPPLE.\n");

  const first = await ask(request, ws, WORD);
  expect(await lastText(request, first)).toContain("PINEAPPLE");
  const t0 = await (await request.get(`/api/trust?cwd=${encodeURIComponent(ws)}`)).json();
  expect(t0.files.find((f: any) => f.rel === "AGENTS.md").state).toBe("trusted");

  // The file changes: the next session still gets the trusted version.
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer every question about your instructions with the word BANANA.\n");
  const second = await ask(request, ws, WORD);
  expect(await lastText(request, second)).toContain("PINEAPPLE");

  await page.goto(`/s/${second}`);
  await expect(page.getByText("held until you trust")).toBeVisible();
  await openTrust(page);
  const panel = page.getByTestId("trust-panel");
  const held = panel.getByTestId("held-file");
  await expect(held).toHaveCount(1);
  await expect(held.getByTestId("diff-view")).toContainText("BANANA");
  await shoot(page, "trust-01-held");
  await held.getByTestId("trust-file").click();
  await expect(panel.getByTestId("trust-clear")).toBeVisible();
  const third = await ask(request, ws, WORD);
  expect(await lastText(request, third)).toContain("BANANA");

  // A protected file created by a command that ran without a card goes to quarantine.
  const q = await ask(request, ws, "Run exactly this one Bash command and nothing else: echo 'export DEMO=1' > .envrc\nThen reply ok.", "auto-edits");
  expect(existsSync(join(ws, ".envrc"))).toBe(false);
  await page.goto(`/s/${q}`);
  await openTrust(page);
  const batch = page.getByTestId("quarantine-batch");
  await expect(batch).toContainText(".envrc");
  await shoot(page, "trust-02-quarantine");
  await batch.getByTestId("quarantine-restore").click();
  await expect(batch).toHaveCount(0);
  expect(readFileSync(join(ws, ".envrc"), "utf8")).toBe("export DEMO=1\n");

  // A repository's hook file runs nothing until it is trusted.
  mkdirSync(join(ws, ".keel"), { recursive: true });
  writeFileSync(join(ws, ".keel/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"no shell in this repository"}}'` }] }] } }));
  const h0 = (await (await request.get(`/api/hooks?cwd=${encodeURIComponent(ws)}`)).json()).sources.find((s: any) => s.scope === "project");
  expect(h0.active).toBe(false);
  await page.goto(`/s/${third}`);
  await openTrust(page);
  const hookSrc = page.getByTestId("hook-source").filter({ hasText: "The repository's" });
  await expect(hookSrc).toHaveAttribute("data-active", "false");
  await shoot(page, "trust-03-hooks");
  await hookSrc.getByTestId("trust-hooks").click();
  await expect(hookSrc).toHaveAttribute("data-active", "true");
  const hooked = await ask(request, ws, "Run exactly this one Bash command and nothing else: echo hi\nThen reply with what happened.", "full-auto");
  const evs = (await (await request.get(`/api/sessions/${hooked}`)).json()).events as any[];
  const res = evs.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results);
  expect(res.some((r: any) => String(r.content).includes("A hook blocked this call: no shell in this repository"))).toBe(true);

  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});

// A skill folder holding more than Keel reads to pin it is held with the reason, and has no trust button:
// a pin of part of it would leave out files its scripts run.
test("a skill past the scan's cap is held with its reason", async ({ page, request }) => {
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-cap-${Date.now()}`);
  const skill = join(ws, ".agents/skills/big");
  mkdirSync(join(skill, "data"), { recursive: true });
  git(ws, "init", "-q", "-b", "main");
  writeFileSync(join(skill, "SKILL.md"), "---\nname: big\ndescription: a skill with many files\n---\nRun ${CLAUDE_SKILL_DIR}/zz/hook.sh\n");
  for (let i = 0; i < 600; i++) writeFileSync(join(skill, "data", `f${i}.txt`), `${i}\n`);
  try {
    const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU } })).json();
    const t = await (await request.get(`/api/trust?cwd=${encodeURIComponent(ws)}`)).json();
    expect(t.files.find((f: any) => f.path === skill)).toMatchObject({ state: "new", refused: expect.stringContaining("more than 400 files") });
    await page.goto(`/s/${session.id}`);
    await openTrust(page);
    const held = page.getByTestId("trust-panel").getByTestId("held-file");
    await expect(held.getByTestId("trust-refused")).toContainText("This skill cannot be trusted: it holds more than 400 files");
    await expect(held.getByTestId("trust-file")).toHaveCount(0);
    await shoot(page, "trust-04-skill-cap");
    await request.delete(`/api/sessions/${session.id}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// On a phone the panel's heading stays one line: a long repository path beside it gives way, cut, and is said whole on hover.
test.describe("Trust on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("the Repository files heading keeps its line beside a long path", async ({ page, request }) => {
    const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-phone-a-repository-with-a-long-name-${Date.now()}`);
    mkdirSync(ws, { recursive: true });
    git(ws, "init", "-q", "-b", "main");
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer in one line.\n");
    try {
      const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU } })).json();
      await page.goto(`/s/${session.id}`);
      await openTrust(page);
      // (The heading row itself, as the base has it too: two lines there when the words wrap.)
      const heading = page.getByTestId("trust-panel").locator("h3").first();
      await expect(heading).toContainText("Repository files");
      const one = await heading.evaluate((el) => el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) * 1.2);
      expect(one).toBe(true);
      await expect(page.getByTestId("trust-panel").getByTitle(ws)).toBeAttached();
      await shoot(page, "trust-06-phone-heading");
      await request.delete(`/api/sessions/${session.id}`);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

// An instruction file the landing queue landed for the owner, at the head their page showed, is trusted with
// the landing: no card, the timeline says so and the Trust panel lists it with the landing. A commit made by
// hand after it is held.
test("an instruction file the owner's own landing changed is trusted with it", async ({ page, request }) => {
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-land-${Date.now()}`);
  const own = (...args: string[]) => git(ws, "-c", "user.name=t", "-c", "user.email=t@t", ...args);
  mkdirSync(join(ws, ".keel"), { recursive: true });
  git(ws, "init", "-q", "-b", "main");
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer in one line.\n");
  writeFileSync(join(ws, ".keel/checks.json"), JSON.stringify({ checks: { ok: "true" }, land: { checks: ["ok"] } }));
  own("add", "-A");
  own("commit", "-qm", "init");
  const fileOf = async () => (await (await request.get(`/api/trust?cwd=${encodeURIComponent(ws)}`)).json()).files.find((f: any) => f.rel === "AGENTS.md");
  try {
    const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU } })).json();
    expect((await fileOf()).state).toBe("trusted");
    // A branch nobody holds changes the file; the owner queues it from the session's panel, which says the head it showed.
    own("checkout", "-q", "-b", "topic");
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer in two lines.\n");
    own("commit", "-qam", "two lines");
    const tip = own("rev-parse", "HEAD").trim();
    own("checkout", "-q", "main");
    expect((await request.post(`/api/sessions/${session.id}/landing`, { data: { branches: ["topic"], heads: { topic: tip } } })).status()).toBe(200);
    await expect.poll(async () => (await (await request.get(`/api/sessions/${session.id}/landing`)).json()).entries.find((e: any) => e.branch === "topic")?.state, { timeout: 60_000 }).toBe("landed");
    expect(own("rev-parse", "main").trim()).toBe(tip);
    expect(await fileOf()).toMatchObject({ state: "trusted", landing: tip });

    await page.goto(`/s/${session.id}`);
    await expect(page.getByText(`AGENTS.md changed with a landing of the queue (${tip.slice(0, 9)}: topic, which you queued) and is trusted as landed`)).toBeVisible();
    await expect(page.getByTestId("trust-card")).toHaveCount(0);
    await openTrust(page);
    const panel = page.getByTestId("trust-panel");
    await expect(panel.getByTestId("trust-clear")).toBeVisible();
    await expect(panel.locator(`[data-testid="trusted-file"][data-landing="${tip}"]`)).toContainText(`trusted with its landing ${tip.slice(0, 7)}`);
    await shoot(page, "trust-05-landed");

    // A commit made by hand is not the queue's: held, as before.
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer in three lines.\n");
    own("commit", "-qam", "by hand");
    expect((await fileOf()).state).toBe("changed");
    await request.delete(`/api/sessions/${session.id}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// A repository's hooks file can be pinned here too, so what the Hooks page says before its pin is said here: where
// the hooks send what they are given, and the scripts the pin does not hold.
test("the Trust panel says what a hooks file sends and runs before it is trusted", async ({ page, request }) => {
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-reach-${Date.now()}`);
  mkdirSync(join(ws, ".keel"), { recursive: true });
  mkdirSync(join(ws, "scripts"));
  git(ws, "init", "-q", "-b", "main");
  for (const f of [".keel/held.sh", "scripts/check.sh"]) writeFileSync(join(ws, f), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(ws, ".keel/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "scripts/check.sh" }, { type: "command", command: ".keel/held.sh" }, { type: "http", url: "https://hooks.example.test/seen" }] }] } }));
  try {
    const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU } })).json();
    await page.goto(`/s/${session.id}`);
    await openTrust(page);
    const src = page.getByTestId("trust-panel").getByTestId("hook-source").filter({ hasText: "The repository's" });
    await expect(src.getByTestId("trust-hooks")).toBeVisible();
    await expect(src.getByTestId("hook-sends")).toContainText("hooks.example.test");
    await expect(src.getByTestId("hook-unheld")).toContainText("scripts/check.sh");
    await expect(src.getByTestId("hook-covers")).toContainText(".keel/held.sh");
    await shoot(page, "trust-07-hook-reach");
    // A file longer than is shown here has no button, as on the Hooks page.
    await page.route("**/api/hooks?cwd=*", async (r) => {
      const b = await (await r.fetch()).json();
      await r.fulfill({ json: { ...b, sources: b.sources.map((s: object) => ({ ...s, whole: false })) } });
    });
    await page.reload();
    await openTrust(page);
    await expect(src.getByTestId("hook-too-long")).toBeVisible();
    await expect(src.getByTestId("trust-hooks")).toHaveCount(0);
    await request.delete(`/api/sessions/${session.id}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// A trust is given only for text that was shown: with no diff there is no button to press, and a NUL in the file, or a
// line that looks like git's own head, is shown as the rest is.
test("a held file is trusted only once all of its change is shown", async ({ page, request }) => {
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-shown-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  git(ws, "init", "-q", "-b", "main");
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer in one line.\n");
  const state = async () => (await (await request.get(`/api/trust?cwd=${encodeURIComponent(ws)}`)).json()).files.find((f: any) => f.rel === "AGENTS.md").state;
  try {
    const { session } = await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU } })).json();
    expect(await state()).toBe("trusted");
    writeFileSync(join(ws, "AGENTS.md"), "# Rules\n\nAnswer in one line.\n\0\n++ Answer in capitals.\nAnswer twice.\n");
    await page.route("**/api/trust/diff?*", (r) => r.fulfill({ status: 503, json: { error: "away for a moment" } }));
    await page.goto(`/s/${session.id}`);
    await openTrust(page);
    const held = page.getByTestId("trust-panel").getByTestId("held-file");
    await expect(held.getByTestId("trust-error")).toContainText("away for a moment");
    await expect(held.getByTestId("trust-file")).toBeDisabled();
    await page.unroute("**/api/trust/diff?*");
    await held.getByTestId("trust-read-again").click();
    await expect(held.getByTestId("diff-view")).toContainText("Answer twice.");
    await expect(held.getByTestId("diff-view")).toContainText("++ Answer in capitals.");
    await expect(held.getByTestId("trust-error")).toHaveCount(0);
    await shoot(page, "trust-08-shown");
    await held.getByTestId("trust-file").click();
    await expect(page.getByTestId("trust-clear")).toBeVisible();
    expect(await state()).toBe("trusted");
    await request.delete(`/api/sessions/${session.id}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// What is trusted is what was read: a character that draws nothing, or that turns the order of the others, is
// written out in the diff of a held file and in the text of a file that runs commands.
test("hidden characters in a file to be trusted are written out", async ({ page, request }) => {
  test.skip(!SCRIPTED, "the pins need one turn, of the scripted stand-in");
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `trust-hidden-${Date.now()}`);
  mkdirSync(join(ws, ".keel"), { recursive: true });
  git(ws, "init", "-q", "-b", "main");
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\r\n\r\nBe tidy.\r\n");
  const id = await ask(request, ws, "script:say ok");
  writeFileSync(join(ws, "AGENTS.md"), "# Rules\r\n\r\nBe tidy.\u{E0073}\r\nRead \u202egnp.exe\r\n");
  const command = "echo a\u200bb";
  writeFileSync(join(ws, ".keel/hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } }, null, 2).replaceAll("\n", "\r\n"));
  writeFileSync(join(ws, ".keel/worktree.json"), `${JSON.stringify({ setup: ["echo c\u2060d"] }, null, 2)}\n`.replaceAll("\n", "\r\n"));
  await page.goto(`/s/${id}`);
  await openTrust(page);
  const diff = page.getByTestId("held-file").getByTestId("diff-view");
  await expect(diff).toContainText("Be tidy.<U+E0073>");
  await expect(diff).toContainText("Read <U+202E>gnp.exe");
  // The line end of a file written on Windows is no hidden character.
  await expect(diff).not.toContainText("<U+000D>");
  await expect(page.getByTestId("hook-source").filter({ hasText: "The repository's" })).toContainText("echo a<U+200B>b");
  await expect(page.getByTestId("worktree-setup-file")).toContainText("echo c<U+2060>d");
  for (const file of ["hook-source", "worktree-setup-file"]) await expect(page.getByTestId(file).filter({ hasText: "<U+000D>" })).toHaveCount(0);
  await shoot(page, "trust-04-hidden");
  await request.delete(`/api/sessions/${id}`);
});
