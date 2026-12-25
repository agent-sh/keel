// Where a capture sent without a session goes: the session the owner used last, not one whose box only holds a message.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { tempTree } from "../../../test/env.ts";
import { Bus } from "../../core/bus.ts";
import { Store } from "../../core/store.ts";
import { allHooks } from "../../engine/hooks.ts";
import { draftPresent, draftRoutes } from "./drafts.ts";

const store = new Store(join(tempTree("keel-drafts-"), "state"));
const bus = new Bus();
const before = new Set(allHooks());
const routes = draftRoutes({ store, bus } as any) as any;
for (const h of [...allHooks()]) if (!before.has(h)) allHooks().splice(allHooks().indexOf(h), 1);
afterAll(() => store.db.close());

const say = (id: string, body: object) => routes["/api/sessions/:id/presence"].POST(Object.assign(new Request("http://x", { method: "POST", body: JSON.stringify({ page: "p", ...body }) }), { params: { id } }));
const target = async () => (await routes["/api/draft/target"].GET().json()).session_id;

test("a message left in a session's box does not make it the target of a capture; a key typed there does", async () => {
  const [a, b] = ["A", "B"].map((title) => store.createSession({ workspace: "/", model: "m", title }).id) as [string, string];
  bus.emit({ t: "event", event: store.append(b, "user", { text: "go" }) });
  await Bun.sleep(5);
  await say(a, { draft: true });
  await say(a, { draft: true });
  expect(draftPresent(store, a)).toBe(true);
  expect(await target()).toBe(b);
  await say(a, { draft: false });
  expect(await target()).toBe(b);
  await say(a, { typed: true });
  expect(await target()).toBe(a);
});
