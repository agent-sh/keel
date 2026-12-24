// The MCP sign-in, asked in a process of its own (routes.child.ts).
import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempTree } from "../../../test/env.ts";

const root = tempTree("keel-routes-child-");
const answers = async (name: string) => {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "routes.child.ts"), name, join(root, name)], { stdout: "pipe", stderr: "inherit", env: { ...process.env, KEEL_CONFIG_DIR: join(root, "config") } });
  return JSON.parse((await new Response(p.stdout).text()).trim().split("\n").at(-1)!);
};

test("a sign-in begun in a conversation that failed gives a new page at the next press", async () => {
  // Pressed twice while it is open: one page. A page that was refused, by the callback or a pasted redirect, is not given again.
  expect(await answers("sign-in")).toEqual([["1", "1"], "1", ["2", "2"], "3", "again"]);
}, 30_000);
