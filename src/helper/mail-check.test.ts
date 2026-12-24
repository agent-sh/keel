// The helper's mail check and its mail tools, over a source that is not a real account.
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { allHooks } from "../engine/hooks.ts";
import { Helper } from "./helper.ts";
import { GoogleSource, type MailMsg, type MailSource } from "./mail.ts";
import { helperTool } from "./tools.ts";

const hooksAtStart = allHooks().length;
const helpers: Helper[] = [];
afterEach(() => { for (const h of helpers.splice(0)) h.stop(); });
afterAll(() => { allHooks().length = hooksAtStart; });

const msg = (id: string): MailMsg => ({ id, thread_id: id, from: "Dana <dana@example.com>", subject: `Mail ${id}`, date: "", snippet: "", labels: ["INBOX"] });
async function rig(over: Partial<MailSource> = {}) {
  const store = new Store(tempTree("keel-mail-check-"));
  const inbox: MailMsg[] = [];
  const source = { id: "t", label: "Mail", available: () => true, account: () => undefined, can: { modify: true, send: true, calendar: true }, search: async () => [...inbox], ...over } as unknown as MailSource;
  const start = (read: () => Promise<{ text: string }>) => {
    const h = new Helper({ store, bus: new Bus(), engine: { read }, providers: { defaultModel: async () => "scripted:stand-in" }, workspace: "/", errors: { capture() {}, onCapture: () => () => {} } } as any, source);
    helpers.push(h);
    return h;
  };
  const first = start(async () => ({ text: "" }));
  first.configure({ mail_every_min: 0 });
  await first.setOn(true);
  return { inbox, start, first };
}

test("mail whose triage a restart cut is triaged and told by the next daemon, once", async () => {
  const { inbox, start, first } = await rig();
  await first.checkMail(); // the baseline
  inbox.push(msg("m1"));
  let asked!: () => void;
  const asking = new Promise<void>((r) => { asked = r; });
  void start(() => { asked(); return new Promise(() => {}); }).checkMail(); // never answered: the daemon ends here
  await asking;
  const next = start(async () => ({ text: "m1 later a question" }));
  expect(await next.checkMail()).toEqual({ new: 1, important: 0 });
  expect(await next.checkMail()).toEqual({ new: 0, important: 0 });
  expect(next.events(50).filter((e) => e.kind === "mail").map((e) => e.title)).toEqual(["Dana: Mail m1"]);
});

test("the card of a mail shows the whole body that is sent", () => {
  const body = `${"word ".repeat(1000)}THE END`;
  expect(helperTool("mail__send")!.confirm!.shown({ to: "dana@example.com", subject: "s", body })).toEndWith(body);
});

test("a mail is sent as the account the sign-in file holds now", async () => {
  const path = join(tempTree("mail-token-"), "token.json");
  const signIn = (who: string) => writeFileSync(path, JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: who, account: who }));
  const sent: string[] = [];
  let made = 0;
  const net = spyOn(globalThis, "fetch").mockImplementation((async (url: unknown, init: any) => {
    if (String(url).includes("/token")) { made++; return Response.json({ access_token: `at-${init.body.get("refresh_token")}`, expires_in: 3600 }); }
    sent.push(new Headers(init.headers).get("authorization")!);
    return Response.json({ id: "x" });
  }) as any);
  try {
    const src = new GoogleSource(path);
    const send = () => src.send({ to: "dana@example.com", subject: "s", body: "b" });
    signIn("old");
    await send();
    await send();
    expect(made).toBe(1);
    signIn("new");
    await send();
    expect(sent).toEqual(["Bearer at-old", "Bearer at-old", "Bearer at-new"]);
    rmSync(path);
    await expect(send()).rejects.toThrow("no Google sign-in");
  } finally { net.mockRestore(); }
});
