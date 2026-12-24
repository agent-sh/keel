// The permission routes and the MCP sign-in, each asked in a process of its own (routes.child.ts).
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTree } from "../../../test/env.ts";

const root = tempTree("keel-routes-child-");
// A bubblewrap that starts: what is asked here is which change a device may make, not what a sandbox does.
const bin = join(root, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "bwrap"), "#!/bin/sh\nexit 0\n");
chmodSync(join(bin, "bwrap"), 0o755);
const answers = async (name: string) => {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "routes.child.ts"), name, join(root, name)], { stdout: "pipe", stderr: "inherit", env: { ...process.env, KEEL_CONFIG_DIR: join(root, "config"), PATH: `${bin}:${process.env.PATH}` } });
  return JSON.parse((await new Response(p.stdout).text()).trim().split("\n").at(-1)!);
};

test.skipIf(process.platform !== "linux")("a refused change of the permission settings changes none, and a remote device needs the passkey to loosen a session's sandbox or network", async () => {
  expect(await answers("permissions")).toEqual([
    { status: 400, same: true }, { status: "refused", same: true },
    200, { mode: "auto", sandbox: "read-only", policy: null },
    428, 400, 428, 428, { sandbox: "read-only", network: false }, 200,
  ]);
}, 30_000);

test("a sign-in begun in a conversation that failed gives a new page at the next press", async () => {
  // Pressed twice while it is open: one page. A page that was refused, by the callback or a pasted redirect, is not given again.
  expect(await answers("sign-in")).toEqual([["1", "1"], "1", ["2", "2"], "3", "again"]);
}, 30_000);

test("a server's prompt starts no turn in an archived session", async () => {
  // The status, the events stored and the prompts sent: as asked in an open session, archived while the server answers, archived before.
  expect(await answers("archived-prompt")).toEqual([[201, 1, 1], [409, 1, 1], [409, 1, 1]]);
}, 30_000);

test("the model is told how the owner's command on another machine ended after its link dropped, or that it could not be read", async () => {
  expect(await answers("far-command")).toEqual([[201, 0, ["exited with code 3"]], [201, 0, ["could not be read"]]]);
}, 30_000);
