import { expect, test } from "bun:test";
import { ownEnv } from "../../test/env.ts";
import { AcpConnection } from "./rpc.ts";

ownEnv({ ACP_TEST_API_KEY: "fake-key", ACP_TEST_PLAIN: "plain" });

// The agent says its environment on stderr and ends; the request it was asked fails with that.
async function seen(pass?: string[]): Promise<string> {
  const c = new AcpConnection(["sh", "-c", 'read l; printf "key=%s plain=%s" "$ACP_TEST_API_KEY" "$ACP_TEST_PLAIN" >&2; exit 3'], { cwd: "/", pass });
  return (await c.request("initialize", {}).catch((e: Error) => e.message));
}

test("an ACP agent whose entry sets no env_vars gets the whole environment, a provider-shaped key included", async () => {
  expect(await seen()).toContain("key=fake-key plain=plain");
});

test("an entry that sets env_vars gets the environment without secrets, plus only the names it lists", async () => {
  expect(await seen([])).toContain("key= plain=plain");
  expect(await seen(["ACP_TEST_API_KEY"])).toContain("key=fake-key plain=plain");
});

test("an agent that ignores the signal to end is killed soon after its connection is closed", async () => {
  const c = new AcpConnection([process.execPath, "-e", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log(JSON.stringify({ method: "up" }));`], { cwd: "/" });
  await new Promise<void>((r) => { c.onNotification = () => r(); });
  c.close();
  expect(await Promise.race([c.exited.then(() => "ended"), Bun.sleep(8000).then(() => "still running")])).toBe("ended");
}, 15_000);
