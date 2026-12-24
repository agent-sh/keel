// The helper's mail check and its mail tools, over a source that is not a real account.
import { afterAll, afterEach, expect, test } from "bun:test";
import { tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import { allHooks } from "../engine/hooks.ts";
import { Helper } from "./helper.ts";
import { type MailMsg, type MailSource } from "./mail.ts";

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
