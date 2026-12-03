import { expect, test } from "./isolate.ts";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { HAIKU, endsAre, shoot } from "./shots.ts";

// A 2x2 PNG, sent as is: the bytes the model gets must be these.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM4YaOh0XOHAUIBACUCBXmhkn0oAAAAAElFTkSuQmCC";

// Feature: the session draft. Text and an image put in from outside land in
// the message box once; the image survives a reload and a session switch; a
// capture without a session goes to the one the owner is typing in; the sent
// message carries the image byte for byte, and an image queued while a turn
// runs reaches the model with its prompt.
test("session draft", async ({ page, request }) => {
  const errorsBefore = (await (await request.get("/api/errors")).json()).errors.length;
  const prev = (await (await request.get("/api/permissions/settings")).json()).default_mode;
  await request.put("/api/permissions/settings", { data: { default_mode: "full-auto" } });
  const ws = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws", `draft-${Date.now()}`);
  mkdirSync(ws, { recursive: true });
  const mk = async (title: string) => (await (await request.post("/api/sessions", { data: { workspace: ws, model: HAIKU, title } })).json()).session.id as string;
  const a = await mk("Draft target");
  const b = await mk("Another session");

  await page.goto(`/s/${a}`);
  await expect(page.getByTestId("composer")).toBeVisible();

  // 1. Put in from outside while the page is open.
  const put = await request.post(`/api/sessions/${a}/draft`, { data: { text: "What is in this picture?", images: [{ name: "capture.png", mime: "image/png", data: PNG }], origin: "capture" } });
  expect(put.status()).toBe(200);
  await expect(page.getByTestId("composer")).toHaveValue("What is in this picture?");
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(1);
  await expect(page.getByText("Text added from capture.")).toBeVisible();
  await shoot(page, "draft-01-from-outside");
  // Taken once: the server draft keeps the image for the box, not the text.
  const d1 = await (await request.get(`/api/sessions/${a}/draft`)).json();
  expect(d1.text).toBeUndefined();
  expect(d1.attachments).toHaveLength(1);

  // 2. Typing makes this the target of a capture without a session.
  await page.getByTestId("composer").pressSequentially(" Short answer.");
  await expect.poll(async () => (await (await request.get("/api/draft/target")).json()).session_id).toBe(a);

  // 3. A reload and a switch to another session keep the image and the text.
  await page.reload();
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(1);
  await page.goto(`/s/${b}`);
  await expect(page.getByTestId("attachments")).toHaveCount(0);
  await page.goto(`/s/${a}`);
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(1);
  await expect(page.getByTestId("composer")).toHaveValue("What is in this picture? Short answer.");

  // 4. Send: the model gets the same bytes; the draft is empty after.
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("turn-end")).toHaveCount(1, { timeout: 120_000 });
  const ev = (await (await request.get(`/api/sessions/${a}`)).json()).events.find((e: any) => e.kind === "user");
  expect(ev.data.images?.[0]?.data).toBe(PNG);
  expect((await (await request.get(`/api/sessions/${a}/draft`)).json()).attachments).toHaveLength(0);

  // 5. Queue an image while a turn runs: it waits with its prompt and reaches the model.
  await page.getByTestId("composer").fill(HAIKU.startsWith("scripted:")
    ? 'script:calls [{"name":"Bash","input":{"command":"sleep 12"}}]'
    : "Run the Bash command `sleep 12` and then reply with the word slept.");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("tool-call").last()).toBeVisible({ timeout: 60_000 });
  await request.post(`/api/sessions/${a}/draft`, { data: { images: [{ name: "second.png", mime: "image/png", data: PNG }], origin: "capture" } });
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(1);
  const box = page.getByTestId("composer");
  await box.fill("And this one, in three words?");
  const queueKeys = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform) ? ["⌘", "⇧", "Enter"] : ["Ctrl", "Shift", "Enter"]);
  const queueLabel = queueKeys.join(" ");
  const posts: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith(`/api/sessions/${a}/messages`)) posts.push(r.postData() ?? ""); });
  // Tab queues nothing: it goes to the queue button, and the words, the image and the queue
  // stay as they were. The key that queues from the box is said, once.
  await box.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("queue-button")).toBeFocused();
  await expect(box).toHaveValue("And this one, in three words?");
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(1);
  await expect(page.getByTestId("queue-item")).toHaveCount(0);
  expect(posts).toHaveLength(0);
  await expect(page.getByTestId("composer-notice")).toHaveText(`${queueLabel} queues`);
  // (Its title is shown as a tip while the keyboard is on it.)
  expect(await page.getByTestId("queue-button").evaluate((el) => el.getAttribute("title") ?? el.getAttribute("data-tip"))).toBe(`Queue for after this turn (${queueLabel})`);
  await shoot(page, "draft-02a-tab-to-queue");
  // Enter on the button queues it, once.
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("queue-item")).toHaveCount(1);
  await expect(page.getByTestId("queue-images")).toHaveText("1 image");
  await expect(box).toHaveValue("");
  await expect(page.getByTestId("attachments")).toHaveCount(0);
  expect(posts).toHaveLength(1);
  await shoot(page, "draft-02-queued-image");
  // The key queues one more from the box, and its hint names it. Tab says nothing a second time.
  await expect(box).toHaveAttribute("placeholder", `Enter steers, ${queueLabel} queues`);
  await box.fill("And a second thing for after.");
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("queue-button")).toBeFocused();
  await expect(page.getByTestId("composer-notice")).toHaveCount(0);
  await page.keyboard.press("Shift+Tab");
  await box.focus();
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await expect(page.getByTestId("queue-item")).toHaveCount(2);
  expect(posts).toHaveLength(2);
  await page.keyboard.press("ControlOrMeta+/");
  const row = page.getByTestId("shortcuts").locator("div", { hasText: /^Queue for after the turn/ }).last();
  await expect(row.locator("kbd")).toHaveText(queueKeys);
  await shoot(page, "draft-02b-queue-key-in-sheet");
  await page.keyboard.press("Escape");
  await endsAre(page, 4, 180_000);
  const users = (await (await request.get(`/api/sessions/${a}`)).json()).events.filter((e: any) => e.kind === "user");
  expect(users.at(-2).data.images?.[0]?.data).toBe(PNG);
  expect(users.at(-1).data.text).toBe("And a second thing for after.");
  // No turn runs now. Alt Enter is the pane's key (it shows all panes, or one): the draft is not sent.
  await box.fill("Sent with the queue key, with nothing running.");
  const all = await page.getByTestId("bridge").getAttribute("data-focus");
  await page.keyboard.press("Alt+Enter");
  await expect(page.getByTestId("bridge")).not.toHaveAttribute("data-focus", all ?? "none");
  await expect(box).toHaveValue("Sent with the queue key, with nothing running.");
  expect(posts).toHaveLength(2);
  await page.keyboard.press("Alt+Enter");
  // The queue key sends when there is nothing to queue behind.
  await page.keyboard.press("ControlOrMeta+Shift+Enter");
  await expect(box).toHaveValue("");
  await endsAre(page, 5, 60_000);
  expect(posts).toHaveLength(3);
  expect(JSON.parse(posts[2]!).mode ?? "send").toBe("send");

  // Bad input is refused with a reason.
  expect((await request.post(`/api/sessions/${a}/draft`, { data: { images: [{ mime: "application/pdf", data: PNG }] } })).status()).toBe(400);
  expect((await request.post(`/api/sessions/nope/draft`, { data: { text: "x" } })).status()).toBe(404);

  // Deleting a session takes its unsent draft (text and files) with it.
  const gone = (await (await request.post("/api/sessions", { data: { model: HAIKU, title: "Draft then delete" } })).json()).session.id;
  await request.post(`/api/sessions/${gone}/draft`, { data: { text: "unsent words", images: [{ mime: "image/png", data: PNG }] } });
  expect((await request.delete(`/api/sessions/${gone}`)).ok()).toBe(true);
  const { state_dir } = await (await request.get("/api/daemon")).json();
  const db = new DatabaseSync(join(state_dir, "keel.db"), { readOnly: true });
  const left = db.prepare("SELECT (SELECT COUNT(*) FROM drafts WHERE session_id = ?) + (SELECT COUNT(*) FROM draft_files WHERE session_id = ?) AS n").get(gone, gone) as { n: number };
  db.close();
  expect(left.n).toBe(0);

  await request.put("/api/permissions/settings", { data: { default_mode: prev } });
  const errorsAfter = (await (await request.get("/api/errors")).json()).errors.length;
  expect(errorsAfter).toBe(errorsBefore);
});

test("a refused send stays separate from the next draft", async ({ page, request }) => {
  const mk = async (title: string) => (await (await request.post("/api/sessions", { data: { model: HAIKU, title } })).json()).session.id as string;
  const a = await mk("Draft recovery");
  const b = await mk("Other composer");
  const messages = `/api/sessions/${a}/messages`;
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const posts: { text: string; images: { data: string }[] }[] = [];
  await page.route(messages, async (r) => {
    posts.push(r.request().postDataJSON());
    if (posts.length > 1) return r.fallback();
    held.resolve();
    await release.promise;
    await r.fulfill({ status: 400, json: { error: "The daemon refused this message." } });
  });
  const attach = async (name: string) => {
    expect((await request.post(`/api/sessions/${a}/draft`, { data: { images: [{ name, mime: "image/png", data: PNG }], origin: "capture" } })).ok()).toBe(true);
    await expect(page.getByTestId("attachments").getByRole("img", { name })).toBeVisible();
  };
  const composer = page.getByTestId("composer");
  const saved = page.getByTestId("saved-draft");
  await page.goto(`/s/${a}`);
  await composer.fill("Review the first screenshot.");
  await attach("first.png");
  await composer.press("Enter");
  await held.promise;
  await composer.fill("A separate note for later.");
  await attach("next.png");

  // The response arrives with the original composer unmounted.
  const select = (id: string) => page.locator(`[data-testid="session-row"][data-session="${id}"]`).click();
  await select(b);
  await composer.fill("A draft in another session.");
  const refused = page.waitForResponse((r) => r.url().endsWith(messages) && r.status() === 400);
  release.resolve();
  await refused;
  await expect(saved).toHaveCount(0);
  await expect(composer).toHaveValue("A draft in another session.");
  // The session it was for says so on its row, while the other one is shown.
  const row = page.locator(`[data-testid="session-row"][data-session="${a}"]`);
  await expect(row).toHaveAttribute("data-watch", "need");
  await expect(row.getByTestId("row-why")).toHaveText("A message was not sent");
  await shoot(page, "draft-05-row-mark");
  await select(a);
  await expect(saved).toContainText("Review the first screenshot.");
  await expect(saved).toContainText("first.png");
  await expect(composer).toHaveValue("A separate note for later.");
  await expect(page.getByTestId("attachments").locator("img")).toHaveAttribute("alt", "next.png");
  await expect(saved).toContainText("The daemon refused this message.");
  await shoot(page, "draft-03-rejected-send");

  // A reload keeps the item with its own image; the box keeps only its own.
  await page.reload();
  await expect(saved).toContainText("Review the first screenshot.");
  await expect(saved).toContainText("first.png");
  await expect(composer).toHaveValue("A separate note for later.");
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(1);
  await expect(page.getByTestId("attachments").locator("img")).toHaveAttribute("alt", "next.png");

  // Two clicks before the page draws again: the second finds the item already sending.
  const retry = saved.getByRole("button", { name: "Retry send" });
  await expect(retry).toBeEnabled();
  await retry.evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
  await expect(saved).toHaveCount(0);
  await expect(row).not.toHaveAttribute("data-watch", "need");
  await expect(row.getByTestId("row-why")).toHaveCount(0);
  await expect(composer).toHaveValue("A separate note for later.");
  await expect(page.getByTestId("attachments").locator("img")).toHaveAttribute("alt", "next.png");
  expect(posts.map((p) => p.text)).toEqual(["Review the first screenshot.", "Review the first screenshot."]);
  expect(posts[1]?.images.map((i) => i.data)).toEqual([PNG]);
  await expect(page.getByTestId("turn-end")).toHaveCount(1);

  // Lose a response only after the real daemon has accepted the message: it
  // goes out again by itself under the same id, and the daemon takes it once.
  await page.route(messages, async (r) => {
    posts.push(r.request().postDataJSON());
    expect((await r.fetch()).status()).toBe(201);
    await r.abort("failed");
  }, { times: 1 });
  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await expect.poll(() => posts.length, { timeout: 15_000 }).toBe(4);
  await expect(saved).toHaveCount(0);
  expect((posts[3] as any).client_id).toBe((posts[2] as any).client_id);
  expect((posts[3] as any).client_id).toBeTruthy();
  await expect(row.getByTestId("unsent-mark")).toHaveCount(0);
  const texts = async () => (await (await request.get(`/api/sessions/${a}`)).json()).events.filter((e: any) => e.kind === "user").map((e: any) => e.data.text);
  expect(await texts()).toEqual(["Review the first screenshot.", "A separate note for later."]);

  // A fault that is not a refusal leaves delivery unconfirmed; sending it again is safe under its id.
  await page.route(messages, async (r) => {
    posts.push(r.request().postDataJSON());
    await r.fulfill({ status: 502, json: { error: "The proxy lost the daemon." } });
  }, { times: 1 });
  await composer.fill("Keep this one too.");
  await composer.press("Enter");
  await expect(saved).toContainText("Delivery unconfirmed");
  await expect(saved.getByTestId("saved-reason")).toHaveText("The proxy lost the daemon.");
  await expect(saved).toContainText("Sending it again is safe");
  await expect(saved.getByRole("button", { name: "Retry send" })).toHaveCount(1);
  await expect(row.getByTestId("row-why")).toHaveText("A message's delivery is unconfirmed");
  await shoot(page, "draft-04-unconfirmed-send");
  await composer.fill("In the box meanwhile.");
  await saved.getByRole("button", { name: "Restore draft" }).click();
  await expect(composer).toHaveValue("Keep this one too.");
  await expect(saved).toContainText("In the box meanwhile.");
  expect(posts).toHaveLength(5);
  expect(await texts()).toEqual(["Review the first screenshot.", "A separate note for later."]);

  // A deleted session takes what was kept for it.
  const kept = () => page.evaluate((k) => localStorage.getItem(k), `keel.sends.${a}`);
  expect(await kept()).toContain("In the box meanwhile.");
  await select(b);
  await request.delete(`/api/sessions/${a}`);
  await expect.poll(kept).toBeNull();
  await request.delete(`/api/sessions/${b}`);
});

// The New session box: a create the daemon refused is a certain non-send. Its
// words go back into the box with the daemon's reason; when the box holds a
// newer draft by then, it is kept beside it with the reason and a Retry. Only
// an answer lost after the session was made is "unconfirmed".
test("a refused create comes back to the New session box", async ({ page, request }) => {
  const gate: { hold?: Promise<void>; refuse: boolean; lose: boolean } = { refuse: true, lose: false };
  const made: string[] = [];
  await page.route("**/api/sessions", async (r) => {
    if (r.request().method() !== "POST") return r.fallback();
    const body = r.request().postDataJSON();
    await gate.hold;
    // The real daemon answers: a folder that is not there is its own 400.
    if (gate.refuse) return r.continue({ postData: JSON.stringify({ ...body, workspace: "/nonexistent/keel-e2e" }) });
    const res = await r.fetch({ postData: JSON.stringify({ ...body, model: HAIKU }) });
    made.push((await res.json()).session.id);
    if (gate.lose) return r.abort("failed");
    await r.fulfill({ response: res });
  });
  await page.goto("/");
  const box = page.getByTestId("new-composer");
  const composer = box.getByTestId("composer");
  const saved = box.getByTestId("saved-draft");

  // 1. The box is still empty when the refusal lands: the words come back.
  await composer.fill("Start in a folder that is gone.");
  await composer.press("Enter");
  await expect(box.getByTestId("composer-notice")).toContainText("not a directory: /nonexistent/keel-e2e");
  await expect(composer).toHaveValue("Start in a folder that is gone.");
  await expect(saved).toHaveCount(0);
  await shoot(page, "draft-06-new-refused");

  // 2. A newer draft is in the box by then: the refused one is kept beside it.
  const go = Promise.withResolvers<void>();
  gate.hold = go.promise;
  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await composer.fill("The next idea.");
  go.resolve();
  await expect(saved).toContainText("Not sent");
  await expect(saved).toContainText("Start in a folder that is gone.");
  await expect(saved.getByTestId("saved-reason")).toContainText("not a directory: /nonexistent/keel-e2e");
  await expect(saved).not.toContainText("may have");
  await expect(composer).toHaveValue("The next idea.");
  await shoot(page, "draft-07-new-refused-kept");

  // 3. An answer lost after the daemon made the session is the unconfirmed case, with its reason.
  gate.hold = undefined;
  gate.refuse = false;
  gate.lose = true;
  await composer.press("Enter");
  await expect(saved.filter({ hasText: "Delivery unconfirmed" })).toContainText("The next idea.");
  await expect(saved.filter({ hasText: "Delivery unconfirmed" }).getByTestId("saved-reason")).not.toBeEmpty();
  await expect(saved.filter({ hasText: "Delivery unconfirmed" }).getByRole("button", { name: "Retry send" })).toHaveCount(0);
  expect(made).toHaveLength(1);
  await saved.filter({ hasText: "Delivery unconfirmed" }).getByRole("button", { name: "Discard" }).click();
  await expect(saved).toHaveCount(1);

  // 4. Retry sends the kept one: the session opens with its words.
  gate.lose = false;
  await saved.getByRole("button", { name: "Retry send" }).click();
  await expect(page).toHaveURL(/\/s\//);
  expect(made).toHaveLength(2);
  const users = (await (await request.get(`/api/sessions/${made[1]}`)).json()).events.filter((e: any) => e.kind === "user");
  expect(users.map((e: any) => e.data.text)).toEqual(["Start in a folder that is gone."]);
  await page.goto("/");
  for (const id of made) await request.delete(`/api/sessions/${id}`);
});

// The first message has no session id yet. Its files stay with the draft,
// including a refused create set aside while its owner types another one.
test("New Session keeps mixed attachments with their draft through reload and retry", async ({ page, request, context }) => {
  const list = async () => (await (await request.get("/api/sessions")).json()).sessions.map((s: any) => s.id).sort();
  const before = await list();
  const uploaded: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/attachments") uploaded.push(r.url()); });
  await page.goto("/");
  const box = page.getByTestId("new-composer");
  const composer = box.getByTestId("composer");
  const chips = box.getByTestId("attachments").getByRole("button");
  await composer.fill("Review these together.");
  await box.getByTestId("attach-input").setInputFiles([
    { name: "first.png", mimeType: "image/png", buffer: Buffer.from(PNG, "base64") },
    { name: "brief.txt", mimeType: "text/plain", buffer: Buffer.from("First draft brief") },
    { name: "extra.txt", mimeType: "text/plain", buffer: Buffer.from("Take this one out") },
  ]);
  await expect(chips).toHaveCount(3);
  await page.reload();
  await expect(composer).toHaveValue("Review these together.");
  await expect(chips).toHaveCount(3);
  await expect(box.getByRole("img", { name: "first.png" })).toHaveJSProperty("naturalWidth", 2);
  const other = await context.newPage();
  await other.goto("/");
  await expect(other.getByRole("button", { name: "Remove extra.txt" })).toBeVisible();
  await box.getByRole("button", { name: "Remove extra.txt" }).click();
  await expect(other.getByRole("button", { name: "Remove extra.txt" })).toHaveCount(0);
  await other.close();
  await page.goto("/settings/elsewhere");
  await page.goto("/");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAccessibleName("Remove first.png");
  await expect(chips.nth(1)).toHaveAccessibleName("Remove brief.txt");
  expect(await list()).toEqual(before);
  await box.getByTestId("attachments").evaluate((el) => Promise.all(Array.from(el.children).flatMap((chip) => chip.getAnimations().map((a) => a.finished))).then(() => {}));
  await shoot(page, "draft-08-new-attachments");

  const release = Promise.withResolvers<void>();
  let refuse = true;
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await release.promise;
    return route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), model: HAIKU, ...(refuse && { workspace: "/nonexistent/keel-e2e" }) }) });
  });
  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await composer.fill("Next idea");
  release.resolve();
  const shelf = box.getByTestId("saved-draft");
  await expect(shelf).toContainText("Not sent");
  await page.reload();
  await expect(composer).toHaveValue("Next idea");
  await expect(shelf).toContainText("first.png, brief.txt");
  await expect(shelf.getByRole("button", { name: "Retry send" })).toBeEnabled();
  await expect(chips).toHaveCount(0);
  expect(await list()).toEqual(before);
  // Interrupt the local cleanup at the exact boundary after the create is
  // accepted. A fresh document must finish it without offering or sending
  // those attachments again. No daemon requests are intercepted for cleanup.
  await page.evaluate(() => {
    const transact = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transact.apply(this, args);
      if (this.name === "keel-new-draft-files" && args[1] === "readwrite") tx.abort();
      return tx;
    };
  });
  refuse = false;
  await shelf.getByRole("button", { name: "Retry send" }).click();
  await expect(page).toHaveURL(/\/s\//);
  const id = new URL(page.url()).pathname.split("/").pop()!;
  const data = (await (await request.get(`/api/sessions/${id}`)).json()).events.find((e: any) => e.kind === "user").data;
  expect(data.text).toBe("Review these together.");
  expect(data.images.map((b: any) => b.type === "attachment" ? b.name : b.data)).toEqual([PNG, "brief.txt"]);
  expect(uploaded).toHaveLength(2);
  await page.goto("/");
  await expect(composer).toHaveValue("Next idea");
  await expect(box.getByTestId("send")).toBeEnabled();
  await expect(chips).toHaveCount(0);
  await expect(shelf).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("keel.sends.new"))).toBeNull();
  await page.reload();
  await expect(box.getByTestId("send")).toBeEnabled();
  await expect(chips).toHaveCount(0);
  expect(await list()).toEqual([...before, id].sort());
  await request.delete(`/api/sessions/${id}`);
});

// A first message of images alone is still a message: a create that places
// the session (here or on a machine of the fleet) sends it like the plain one.
test("a placed create sends a first message of images alone", async ({ request }) => {
  const r = await request.post("/api/fleet/sessions", { data: { machine: "auto", model: HAIKU, title: "Image only", images: [{ type: "image", media_type: "image/png", data: PNG }] } });
  expect(r.status()).toBe(201);
  const { session } = await r.json();
  const users = (await (await request.get(`/api/sessions/${session.id}`)).json()).events.filter((e: any) => e.kind === "user");
  expect(users.map((e: any) => e.data.images?.[0]?.data)).toEqual([PNG]);
  await request.delete(`/api/sessions/${session.id}`);
});

// The page's "taken" names the write it took: a newer write that lands while
// that acknowledgment is on its way stays, and is added to the box once.
// A draft image removed elsewhere while it loads is not added as its error.
test("a draft write is taken once and a newer one stays", async ({ page, request }) => {
  const { session } = await (await request.post("/api/sessions", { data: { model: HAIKU, title: "Two writes" } })).json();
  const at = `/api/sessions/${session.id}/draft`;
  // Every acknowledgment is held until the test lets it go.
  const gates: (() => void)[] = [];
  await page.route(new RegExp(`${at}$`), async (r) => {
    if (r.request().method() === "POST" && JSON.parse(r.request().postData() ?? "{}").taken !== undefined) await new Promise<void>((go) => gates.push(go));
    await r.fallback();
  });
  await page.goto(`/s/${session.id}`);
  await expect(page.getByTestId("composer")).toBeVisible();
  await request.post(at, { data: { text: "first note", origin: "capture" } });
  await expect(page.getByTestId("composer")).toHaveValue("first note");
  await request.post(at, { data: { text: "second note", origin: "capture" } });
  await expect(page.getByTestId("composer")).toHaveValue("first note\nsecond note");
  await expect.poll(() => gates.length).toBe(2);
  // The first write's acknowledgment lands: the second write stays on the daemon.
  gates[0]!();
  await expect.poll(async () => (await (await request.get(at)).json()).text).toBe("second note");
  gates[1]!();
  await expect.poll(async () => (await (await request.get(at)).json()).text).toBeUndefined();
  await page.unroute(new RegExp(`${at}$`));
  await page.reload();
  await expect(page.getByTestId("composer")).toHaveValue("first note\nsecond note");

  // An image whose file is gone by the time the page reads it is not attached.
  await page.route(/\/draft\/files\//, (r) => r.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "no such file" }) }));
  await request.post(at, { data: { images: [{ name: "late.png", mime: "image/png", data: PNG }], origin: "capture" } });
  await page.waitForTimeout(500);
  await expect(page.getByTestId("attachments").locator("img")).toHaveCount(0);
  await page.unroute(/\/draft\/files\//);
  await request.delete(`/api/sessions/${session.id}`);
});
