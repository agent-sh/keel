import { expect, test, type Page } from "./isolate.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_KEY, startFake } from "./fixtures/fake-endpoint.ts";
import { ownDaemon } from "./peer.ts";
import { exited } from "./own-daemon.ts";
import { boxTools, HAIKU, SCRIPTED, shoot } from "./shots.ts";

// Feature: Settings > Providers shows every provider with its listing state and
// the plugins; one session moves between providers and model families
// (Claude on Bedrock, GPT on the ChatGPT sign-in, then a provider plugin)
// and each turn runs its tool call and shows its cost where a price is known.
// Every model comes from this daemon's listing; a step whose kind of model is
// not listed here is skipped with a note, so the spec runs on any accounts.
type Listed = { id: string; name: string; provider: string; family: string };
const pick = async (page: Page, m: Listed) => {
  await (await boxTools(page)).getByTestId("model-picker").last().click();
  await page.getByPlaceholder("Search models").fill(m.name);
  await page.locator(`[data-testid="model-option"][data-model="${m.id}"]`).first().click();
  // With a warm prompt cache the switch asks first (switch-warning.spec covers it).
  // (The picker is behind the box's +, which may have closed: the switch is read from it either way.)
  const confirm = page.getByTestId("confirm");
  const trigger = page.getByTestId("model-picker").last().filter({ hasText: m.name });
  await expect(confirm.or(trigger)).toBeAttached();
  if (await confirm.isVisible()) await confirm.getByRole("button", { name: "Switch" }).click();
  await expect((await boxTools(page)).getByTestId("model-picker").last().filter({ hasText: m.name })).toBeVisible();
};

test("providers and a cross-family session", async ({ page, request }) => {
  test.skip(SCRIPTED, "needs the listings of real providers, and models of two families");
  // A refresh first: a listing that keeps failing is recorded once, so the
  // refresh in the panel below adds no error.
  const providers = await (await request.post("/api/providers/refresh", { data: {}, timeout: 120_000 })).json();
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;

  await page.goto("/settings/providers");
  const panel = page.getByTestId("providers-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator('[data-provider="bedrock"]')).toContainText("models");
  await panel.getByTestId("providers-refresh").click();
  await expect(panel.getByTestId("providers-refresh")).toBeEnabled({ timeout: 120_000 });
  // The plugins are Customize > Plugins's: here one line links there, no copy of their rows.
  await expect(panel.getByTestId("plugin-row")).toHaveCount(0);
  if (providers.plugins.length) await expect(panel.getByTestId("providers-plugins-link")).toContainText(`${providers.plugins.length} provider plugin`);
  await shoot(page, "providers-01-panel");
  if (providers.plugins.length) {
    await panel.getByTestId("providers-plugins-link").click();
    await expect(page.getByTestId("plugins-settings")).toBeVisible();
  }
  await page.goto("/");

  const listed: Listed[] = (await (await request.get("/api/models")).json()).models;
  const haiku = listed.find((m) => m.id === HAIKU);
  expect(haiku, `${HAIKU} is listed`).toBeTruthy();
  await pick(page, haiku!);
  await page.getByTestId("composer").fill("Run `echo one` with the Bash tool, then reply with its output only.");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("turn-end")).toHaveCount(1, { timeout: 120_000 });
  await expect(page.getByTestId("turn-cost").first()).toBeVisible();

  let turns = 1;
  // A GPT model on a built-in provider, the ChatGPT sign-in first.
  const gpts = listed.filter((m) => m.family === "gpt" && !m.provider.includes("/") && !/pro|high/i.test(m.name));
  const gpt = gpts.find((m) => m.provider === "chatgpt") ?? gpts[0];
  if (!gpt) test.info().annotations.push({ type: "skipped step", description: "no GPT model is listed on this daemon" });
  if (gpt) {
    await pick(page, gpt);
    await page.getByTestId("composer").fill("Run `echo two` with your shell tool, then reply with its output only.");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(++turns, { timeout: 120_000 });
  }
  // A plugin provider's model: one whose family is not Claude, to cross a wire.
  const viaPlugin = listed.find((m) => m.provider.includes("/") && m.family !== "claude" && !/pro|high|orchestr/i.test(m.name));
  if (!viaPlugin) test.info().annotations.push({ type: "skipped step", description: "no provider plugin lists a non-Claude model here" });
  if (viaPlugin) {
    await pick(page, viaPlugin);
    await page.getByTestId("composer").fill("Run `echo three` with your shell tool, then reply with its output only.");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("turn-end")).toHaveCount(++turns, { timeout: 120_000 });
  }
  await expect(page.getByTestId("assistant-text").last()).not.toBeEmpty();
  expect(await page.getByTestId("tool-call").count()).toBeGreaterThanOrEqual(turns);
  await shoot(page, "providers-02-switched");

  // The usage report prices the Bedrock calls and counts the plan calls as included.
  const sid = page.url().match(/\/s\/([\w-]+)/)![1];
  const usage = await (await request.get(`/api/usage?group=provider&session_id=${sid}`)).json();
  const bedrock = usage.buckets.find((b: any) => b.key === "bedrock");
  expect(bedrock.priced_cost_usd).toBeGreaterThan(0);
  expect(usage.total.calls).toBeGreaterThanOrEqual(turns * 2);

  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});

// The report answers within a bound, also while a key is still being read
// (a keyring that waits on an unlock, a helper that hangs): it then says
// `keys_read: false`, and a provider it lists as set up may have no key.
// The page says the keys are still being read and reads again until they
// are. The daemon is real; its report is answered here as a daemon with a
// slow key store would: unread at first, with a provider nobody confirmed.
test("a report whose keys are still being read says so and is read again", async ({ page, request }) => {
  const real = await (await request.get("/api/providers")).json();
  expect(real.keys_read).toBe(true);
  const ghost = { id: "unread-e2e", label: "Unconfirmed provider", wire: "openai_chat", kind: "builtin", available: true, detail: "keyring unread-e2e-key", listing: { state: "never", models: 0 } };
  let reads = 0, unreadAnswers = 2;
  await page.route("**/api/providers", (r) => {
    if (r.request().method() !== "GET") return r.continue();
    reads++;
    return r.fulfill({ json: unreadAnswers-- > 0 ? { ...real, keys_read: false, providers: [...real.providers, ghost] } : real });
  });
  await page.goto("/settings/providers");
  const panel = page.getByTestId("providers-panel");
  await expect(panel.getByTestId("providers-keys-unread")).toBeVisible();
  await expect(panel).toContainText("Unconfirmed provider");
  await shoot(page, "providers-05-keys-unread");
  // Read again without a click, until the keys are read: the unconfirmed provider goes, and so does the notice.
  await expect(panel.getByTestId("providers-keys-unread")).toHaveCount(0, { timeout: 15_000 });
  await expect(panel).not.toContainText("Unconfirmed provider");
  expect(reads).toBe(3);
  // And no more reads once they are.
  await page.evaluate(() => new Promise((r) => setTimeout(r, 4000)));
  expect(reads).toBe(3);
});

test("retry a refused provider listing after replacing its key", async ({ page, request }, info) => {
  const root = info.outputPath("listing-recovery");
  const config = join(root, "config", "endpoints");
  mkdirSync(config, { recursive: true });
  const value = join(root, "test-key");
  const helper = join(root, "read-test-key");
  writeFileSync(value, "refused-test-key");
  writeFileSync(helper, '#!/bin/sh\n[ "$1" = "listing-recovery" ] && cat "$KEEL_TEST_PROVIDER_KEY_FILE"\n', { mode: 0o755 });
  const target = await startFake();
  const other = await startFake();
  writeFileSync(join(config, "refused.toml"), `label = "Test provider"
base_url = "${target.url}/v1"
key_env = "KEEL_TEST_UNSET_KEY"
key_cred = "listing-recovery"
`);
  writeFileSync(join(config, "healthy.toml"), `label = "Healthy provider"
base_url = "${other.url}/v1"
key_env = "KEEL_TEST_HEALTHY_KEY"
key_cred = "unused-fallback"
`);
  try {
    const daemon = await ownDaemon(root, 0, { KEEL_CRED_GET: helper, KEEL_TEST_PROVIDER_KEY_FILE: value, KEEL_TEST_HEALTHY_KEY: FAKE_KEY });
    try {
      await request.post(`${daemon.url}/api/providers/refresh`, { data: {} });
      await page.goto(`${daemon.url}/?errors=1`);
      const errors = page.getByTestId("errors-panel");
      const failure = errors.getByTestId("error-row").filter({ hasText: "Test provider" });
      await failure.hover();
      await failure.getByTestId("failure-fix").click();
      await expect(errors).toHaveCount(0);
      const row = page.locator('[data-testid="provider-row"][data-provider="refused"]');
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
      await expect(row).toContainText("credential helper listing-recovery");
      await expect(row.getByTestId("provider-problem")).toContainText("HTTP 401");
      await expect(page.locator('[data-provider="healthy"]').getByTestId("provider-models-toggle")).toHaveText("2 models");
      await expect(page.locator('[data-provider="healthy"]')).toContainText("$KEEL_TEST_HEALTHY_KEY");
      await shoot(page, "providers-auth-error-destination");
      const healthyListings = other.listings.n;
      const retry = row.getByRole("button", { name: "Retry Test provider listing" });
      await retry.click();
      await expect(row.getByRole("status")).toHaveText("Listing still unavailable.");
      await shoot(page, "providers-06-retry-refused");
      writeFileSync(value, FAKE_KEY);
      await retry.click();
      await expect(row.getByRole("status")).toHaveText("Listing updated.");
      await expect(row.getByTestId("provider-models-toggle")).toHaveText("2 models");
      await expect(row.getByTestId("provider-problem")).toHaveCount(0);
      expect(other.listings.n).toBe(healthyListings);
      expect(target.listings.n).toBe(1);
      const history = async () => (await (await request.get(`${daemon.url}/api/errors`)).json()).errors.find((e: any) => e.context?.provider === "refused" && e.context?.at === "listing");
      const healed = await history();
      console.log(`After credential repair: models=2, error recovered=${!!healed?.recovered_ts}, error read=${!!healed?.read_ts}.`);
      expect(healed.recovered_ts).toBeGreaterThan(0);
      expect(healed.read_ts).toBeGreaterThan(0);
      await shoot(page, "providers-07-recovered");
      // One endpoint uses its keyring fallback, the other its variable. Editing a label keeps both sources.
      for (const [id, active, variable, entry] of [["refused", "cred", "KEEL_TEST_UNSET_KEY", "listing-recovery"], ["healthy", "env", "KEEL_TEST_HEALTHY_KEY", "unused-fallback"]] as const) {
        await page.locator(`[data-provider="${id}"]`).getByTestId("provider-edit").click();
        const form = page.getByTestId("provider-form");
        await expect(form.getByTestId(`provider-key-${active}`)).toHaveValue(active === "cred" ? entry : variable);
        await form.getByTestId("provider-label").fill(`Renamed ${id}`);
        if (id === "refused") await shoot(page, "providers-08-keyring-fallback");
        await form.getByTestId("provider-save").click();
        await expect(form).toHaveCount(0);
        const saved = await (await request.get(`${daemon.url}/api/providers/endpoints/${id}`)).json();
        expect(saved.config).toMatchObject({ key_env: variable, key_cred: entry, label: `Renamed ${id}` });
        expect(JSON.stringify(saved)).not.toContain(FAKE_KEY);
      }
      // The original failure still names the same provider after its label and credentials change.
      await page.getByTestId("errors-button").click();
      await expect(failure).toHaveCount(0);
      await errors.getByRole("tab", { name: /Recovered/ }).click();
      await expect(failure.getByTestId("error-recovered")).toBeVisible();
      await shoot(page, "providers-09-recovered-error");
      await failure.hover();
      await failure.getByTestId("failure-fix").click();
      await expect(errors).toHaveCount(0);
      await expect(row).toBeFocused();
      await expect(row).toContainText("Renamed refused");
      await expect(row.getByTestId("provider-problem")).toHaveCount(0);
      // The recorded failure can also outlive an endpoint.
      expect((await request.delete(`${daemon.url}/api/providers/endpoints/refused`)).ok()).toBe(true);
      await page.goto(`${daemon.url}/?errors=1`);
      await errors.getByRole("tab", { name: /Recovered/ }).click();
      await failure.hover();
      await failure.getByTestId("failure-fix").click();
      await expect(errors).toHaveCount(0);
      await expect(page.getByTestId("providers-panel")).toContainText("Provider “refused” is no longer configured.");
    } finally { daemon.proc.kill("SIGTERM"); await exited(daemon.proc); }
  } finally { target.server.close(); other.server.close(); }
});

test("background discovery respects a listing 401 until the key changes or the retry interval ends", async ({ page, request }, info) => {
  const root = info.outputPath("background-listing");
  const config = join(root, "config", "endpoints");
  mkdirSync(config, { recursive: true });
  const value = join(root, "fixture-key");
  const helper = join(root, "read-fixture-key");
  writeFileSync(value, "fixture-refused");
  writeFileSync(helper, '#!/bin/sh\n[ "$1" = "background-listing" ] && cat "$KEEL_TEST_KEY_FILE"\n', { mode: 0o755 });
  let attempts = 0;
  const target = await startFake(async (path) => { if (path === "/v1/models") attempts++; });
  const env = { KEEL_CRED_GET: helper, KEEL_TEST_KEY_FILE: value };
  writeFileSync(join(config, "lab.toml"), `label = "Lab"\nbase_url = "${target.url}/v1"\nkey_cred = "background-listing"\n`);
  let daemon: Awaited<ReturnType<typeof ownDaemon>> | undefined;
  const stop = async () => {
    if (daemon) { daemon.proc.kill("SIGTERM"); await exited(daemon.proc); daemon = undefined; }
  };
  const saved = () => JSON.parse(readFileSync(join(root, "model-listings.json"), "utf8"));
  // The full discovery pass persists every listing together. The scripted sibling's new
  // timestamp witnesses completion even when the refused endpoint receives no request.
  const start = async (previous: number) => {
    daemon = await ownDaemon(root, 0, env);
    await expect.poll(() => {
      try { return saved().scripted?.fetched ?? 0; } catch { return 0; }
    }).toBeGreaterThan(previous);
    return daemon.url;
  };
  try {
    await start(0);
    expect(attempts).toBe(1);
    expect(JSON.stringify(saved())).not.toContain("fixture-refused");
    await stop();
    let url = await start(saved().scripted.fetched);
    expect(attempts).toBe(1);
    await page.goto(`${url}/settings/providers`);
    const row = page.locator('[data-provider="lab"][data-testid="provider-row"]');
    await expect(row.getByTestId("provider-problem")).toContainText("HTTP 401");
    await shoot(page, "providers-background-refused");
    await row.getByRole("button", { name: "Retry Lab listing" }).click();
    await expect(row.getByRole("status")).toHaveText("Listing still unavailable.");
    expect(attempts).toBe(2);
    expect((await request.get(`${url}/api/models?refresh`)).ok()).toBe(true);
    expect(attempts).toBe(3);
    await stop();
    const file = join(root, "provider-problems.json");
    const problems = JSON.parse(readFileSync(file, "utf8"));
    problems.lab.until = Date.now() - 1;
    writeFileSync(file, JSON.stringify(problems));
    await start(saved().scripted.fetched);
    expect(attempts).toBe(4);
    await stop();
    writeFileSync(value, FAKE_KEY);
    url = await start(saved().scripted.fetched);
    expect(attempts).toBe(5);
    await page.goto(`${url}/settings/providers`);
    await expect(row.getByTestId("provider-models-toggle")).toHaveText("2 models");
    await expect(row.getByTestId("provider-problem")).toHaveCount(0);
    const errors = (await (await request.get(`${url}/api/errors`)).json()).errors;
    expect(errors.find((e: any) => e.context?.provider === "lab")?.recovered_ts).toBeGreaterThan(0);
    await shoot(page, "providers-background-recovered");
  } finally { await stop(); target.server.close(); }
});

test("edits made during a provider save survive its listing result", async ({ page, request }, info) => {
  const root = info.outputPath("pending-save");
  mkdirSync(root, { recursive: true });
  const helper = join(root, "read-test-key");
  writeFileSync(helper, '#!/bin/sh\ncase "$1" in lab-first|lab-final) echo "$KEEL_TEST_VALID_KEY";; lab-denied) echo denied;; esac\n', { mode: 0o755 });
  const daemon = await ownDaemon(root, 0, { KEEL_CRED_GET: helper, KEEL_TEST_VALID_KEY: FAKE_KEY });
  const endpoint = `${daemon.url}/api/providers/endpoints/lab-pending`;
  let listings = 0;
  let release = () => {};
  let gate: Promise<void> | undefined;
  const fake = await startFake(async path => {
    if (path === "/v1/models") { listings++; await gate; }
  });
  try {
    await page.goto(`${daemon.url}/settings/providers`);
    await page.getByTestId("providers-add").click();
    const dialog = page.getByTestId("add-provider");
    await dialog.locator('[data-start="blank"]').click();
    await dialog.getByTestId("provider-label").fill("Lab pending");
    await dialog.getByTestId("provider-base-url").fill(`${fake.url}/v1`);
    await dialog.getByRole("radio", { name: "Keyring" }).click();
    const entry = dialog.getByTestId("provider-key-cred");
    const save = dialog.getByTestId("provider-save");
    await entry.fill("lab-first");
    for (const [submitted, next] of [["lab-first", "lab-denied"], ["lab-denied", "lab-final"]] as const) {
      gate = new Promise(resolve => { release = resolve; });
      const before = listings;
      await save.click();
      await expect.poll(() => listings).toBeGreaterThan(before);
      if (submitted === "lab-first") {
        await dialog.getByTestId("provider-label").fill("Lab renamed");
        await expect(dialog.getByTestId("provider-id")).toHaveValue("lab-pending");
      }
      await entry.fill(next);
      const response = page.waitForResponse(res => res.url() === endpoint && res.request().method() === "PUT");
      release();
      const saved = await (await response).json();
      expect(saved.config.key_cred).toBe(submitted);
      expect(saved.listing.state === "failed").toBe(submitted === "lab-denied");
      await expect(save).toBeEnabled();
      await expect(entry).toHaveValue(next);
      await expect(dialog.getByRole("status")).toContainText("unsaved");
      await expect(dialog.getByRole("alert")).toHaveCount(0);
    }
    await shoot(page, "providers-pending-save-edits");
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect((await (await request.get(endpoint)).json()).config).toMatchObject({ key_cred: "lab-final", label: "Lab renamed" });
    expect(fake.requests).toEqual([]);
  } finally {
    release();
    await request.delete(endpoint);
    fake.server.close();
    daemon.proc.kill("SIGTERM");
    await exited(daemon.proc);
  }
});

for (const source of ["Variable", "Keyring"] as const) {
  test(`repair a refused ${source} credential in provider settings`, async ({ page, request }, info) => {
    const root = info.outputPath("credential-repair");
    mkdirSync(root, { recursive: true });
    const helper = join(root, "read-test-key");
    const stored = join(root, "helper-value");
    writeFileSync(stored, "refused-test-key", { mode: 0o600 });
    writeFileSync(helper, '#!/bin/sh\ncase "$1" in lab-repair-old) cat "$KEEL_TEST_HELPER_VALUE";; lab-repair-new) echo "$KEEL_TEST_VALID_KEY";; esac\n', { mode: 0o755 });
    const daemon = await ownDaemon(root, 0, {
      KEEL_TEST_REFUSED_KEY: "refused-test-key", KEEL_TEST_VALID_KEY: FAKE_KEY,
      KEEL_CRED_GET: helper, KEEL_TEST_HELPER_VALUE: stored,
    });
    const endpoint = `${daemon.url}/api/providers/endpoints/lab-repair`;
    const fake = await startFake();
    try {
      await page.goto(`${daemon.url}/settings/providers`);
      await page.getByTestId("providers-add").click();
      const dialog = page.getByTestId("add-provider");
      await dialog.locator('[data-start="blank"]').click();
      await dialog.getByTestId("provider-label").fill("Lab repair");
      await dialog.getByTestId("provider-base-url").fill(`${fake.url}/v1`);
      await dialog.getByRole("radio", { name: source }).click();
      const credential = dialog.getByTestId(source === "Variable" ? "provider-key-env" : "provider-key-cred");
      await credential.fill(source === "Variable" ? "KEEL_TEST_REFUSED_KEY" : "lab-repair-old");
      const saving = page.waitForResponse((res) => res.url() === endpoint && res.request().method() === "PUT");
      await dialog.getByTestId("provider-save").click();
      expect((await (await saving).json()).listing.state).toBe("failed");
      await expect(dialog.getByRole("alert")).toContainText("Settings saved");
      await expect(dialog.getByRole("alert")).toContainText("HTTP 401");
      await expect(dialog.getByTestId("provider-id")).toBeDisabled();
      await shoot(page, `providers-saved-refused-${source.toLowerCase()}`);

      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      const row = page.locator('[data-testid="provider-row"][data-provider="lab-repair"]');
      await row.getByRole("button", { name: "Update Lab repair credential" }).click();
      await expect(credential).toBeFocused();
      const listing = dialog.locator('[data-step="listing"]');
      await dialog.getByTestId("provider-models").fill("fallback-model");
      await dialog.getByTestId("provider-test-run").click();
      await expect(listing).toContainText(source === "Variable" ? "$KEEL_TEST_REFUSED_KEY" : "credential helper lab-repair-old");
      await expect(listing).toContainText("HTTP 401");
      await expect(listing).toHaveAttribute("data-ok", "false");
      if (source === "Keyring") {
        const secret = dialog.getByLabel("Temporary test key");
        await secret.fill("refused-temporary-test-key");
        await dialog.getByTestId("provider-test-run").click();
        await expect(listing).toContainText("key entered for this check");
        await expect(listing).toContainText("HTTP 401");
        await expect(listing).not.toContainText("lab-repair-old");
        await expect(listing).not.toContainText("refused-temporary-test-key");
        await shoot(page, "providers-refused-temporary-key");
        await secret.fill(FAKE_KEY);
        await dialog.getByTestId("provider-test-run").click();
        await expect(dialog.locator('[data-step="listing"]')).toContainText("2 chat models");
        await dialog.getByTestId("provider-base-url").fill(`${fake.url}/v1/unlisted/v1`);
        await dialog.getByTestId("provider-test-run").click();
        await expect(listing).toHaveAttribute("data-ok", "true");
        await expect(listing).toContainText("HTTP 404");
        await expect(dialog.getByTestId("provider-test-model")).toHaveAttribute("data-value", "fallback-model");
        await dialog.getByTestId("provider-base-url").fill(`${fake.url}/v1`);
        await dialog.getByTestId("provider-test-run").click();
        await expect(listing).toContainText("2 chat models");
        await expect(dialog.getByTestId("provider-save")).toBeDisabled();
        const existing = await (await request.get(endpoint)).json();
        expect(existing.key_store).toBe("credential helper");
        expect((await request.put(endpoint, { data: { config: existing.config, key: FAKE_KEY } })).status()).toBe(409);
        expect((await (await request.get(endpoint)).json()).config.key_cred).toBe("lab-repair-old");
        await shoot(page, "providers-temporary-test-key");
        await dialog.getByRole("button", { name: "Clear test key" }).click();
        await expect(credential).toBeFocused();
        await expect(secret).toHaveValue("");
        await expect(dialog.locator('[data-step="listing"]')).toHaveCount(0);
        writeFileSync(stored, FAKE_KEY);
        await dialog.getByTestId("provider-test-run").click();
        await expect(dialog.locator('[data-step="key"]')).toContainText("credential helper lab-repair-old");
        await expect(dialog.locator('[data-step="listing"]')).toContainText("2 chat models");
      }
      await credential.fill(source === "Variable" ? "KEEL_TEST_VALID_KEY" : "lab-repair-new");
      await dialog.getByTestId("provider-save").click();
      await expect(dialog).toHaveCount(0);
      await expect(row.getByTestId("provider-models-toggle")).toHaveText("2 models");
      await expect(row.getByTestId("provider-problem")).toHaveCount(0);
      const saved = await (await request.get(endpoint)).json();
      expect(saved.config).toMatchObject(source === "Variable" ? { key_env: "KEEL_TEST_VALID_KEY" } : { key_cred: "lab-repair-new" });
      expect(JSON.stringify(saved)).not.toContain(FAKE_KEY);
      expect(fake.requests).toEqual([]);
    } finally {
      await request.delete(endpoint);
      fake.server.close();
      daemon.proc.kill("SIGTERM");
      await exited(daemon.proc);
    }
  });
}
