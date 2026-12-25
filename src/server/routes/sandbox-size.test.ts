// The size of the sandboxes on disk, as the permissions page is told it: measured with the du of macOS too, and
// not known, with the reason in Errors, when du fails.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempTree } from "../../../test/env.ts";
import { gitViewsDir, setGitViews } from "../../core/git.ts";
import { sandboxRoot } from "../../safety/sandbox-scope.ts";
import { sandboxSizer } from "./permissions.ts";

const root = tempTree("keel-sandbox-size-"), was = dirname(gitViewsDir());
const spawn = Bun.spawn, platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => { Object.defineProperty(process, "platform", platform); });
afterAll(() => { (Bun as any).spawn = spawn; setGitViews(was); });

test("the sandboxes' size is measured with a du that has no -b, and is not known when du fails", async () => {
  writeFileSync(join(root, "du"), `#!/bin/sh\nfor a in "$@"; do case "$a" in --) break;; -*b*) echo "du: invalid option -- b" >&2; exit 64;; esac; done\nexec ${Bun.which("du")} "$@"\n`, { mode: 0o755 });
  (Bun as any).spawn = (cmd: string[], o: any) => spawn(cmd[0] === "du" ? [join(root, "du"), ...cmd.slice(1)] : cmd, o);
  setGitViews(join(root, "state"));
  const errors: string[] = [];
  const size = sandboxSizer((e) => errors.push((e as Error).message));
  expect(size.bytes).toBeNull();
  // No sandbox was made yet: nothing is held, and that is no failure.
  await size.measure();
  expect([size.bytes, errors]).toEqual([0, []]);
  mkdirSync(sandboxRoot(), { recursive: true });
  writeFileSync(join(sandboxRoot(), "layer"), "x".repeat(300_000));
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  await size.measure();
  expect(size.bytes).toBeGreaterThanOrEqual(300_000);
  expect(errors).toEqual([]);
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  await size.measure();
  expect(size.bytes).toBeNull();
  expect(errors).toEqual([expect.stringContaining("du: invalid option -- b")]);
});
