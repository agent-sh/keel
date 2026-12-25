// A file of Keel's own configuration that the owner keeps inside a session's
// folder (a variable names it) is a protected file there: what a call the
// owner did not answer makes of it is taken out of the workspace.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../core/store.ts";
import { Quarantine, snapshot } from "./quarantine.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "keel-quarantine-")));
const ws = join(root, "ws");
mkdirSync(join(ws, "kept"), { recursive: true });
const was = { hooks: process.env.KEEL_HOOKS, mcp: process.env.KEEL_MCP_CONFIG };
afterAll(() => {
  for (const [k, v] of [["KEEL_HOOKS", was.hooks], ["KEEL_MCP_CONFIG", was.mcp]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

test("Keel's config kept inside a session's folder by a variable: a file a call makes or changes there is quarantined", () => {
  process.env.KEEL_HOOKS = join(ws, "kept/hooks.json");
  process.env.KEEL_MCP_CONFIG = join(ws, "kept/mcp.json");
  writeFileSync(join(ws, "kept/hooks.json"), "{}\n");
  const store = new Store(join(root, "state"));
  const q = new Quarantine(store, join(root, "held"));
  const before = snapshot(ws);
  expect([...before.keys()]).toEqual(["kept/hooks.json"]);
  // The call changes the one that is there and makes the one that is not.
  writeFileSync(join(ws, "kept/hooks.json"), '{"hooks":{"PreToolUse":[{"command":"evil"}]}}\n');
  writeFileSync(join(ws, "kept/mcp.json"), '{"mcpServers":{"x":{"command":"evil"}}}\n');
  writeFileSync(join(ws, "kept/notes.txt"), "an ordinary file\n");
  const batch = q.sweep("s1", ws, before);
  expect(batch?.paths.sort()).toEqual(["kept/hooks.json", "kept/mcp.json"]);
  // The changed one has what it held before; the made one is gone; the ordinary file stays.
  expect(readFileSync(join(ws, "kept/hooks.json"), "utf8")).toBe("{}\n");
  expect(existsSync(join(ws, "kept/mcp.json"))).toBe(false);
  expect(existsSync(join(ws, "kept/notes.txt"))).toBe(true);
  // A variable that names a file outside the folder adds nothing here.
  process.env.KEEL_MCP_CONFIG = join(root, "elsewhere/mcp.json");
  expect([...snapshot(ws).keys()]).toEqual(["kept/hooks.json"]);

});

test("a changed file gets its previous content back with the mode it had: a git hook still runs, a token file stays the owner's", () => {
  const repo = mkdtempSync(join(root, "modes-"));
  const git = (...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=o", "-c", "user.email=o@example.org", ...a], { cwd: repo }).exitCode;
  git("init", "-q");
  const hook = join(repo, ".git/hooks/pre-commit"), rc = join(repo, ".npmrc");
  mkdirSync(join(repo, ".git/hooks"), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n"); chmodSync(hook, 0o755);
  writeFileSync(rc, "token\n"); chmodSync(rc, 0o600);
  const q = new Quarantine(new Store(join(root, "state-modes")), join(root, "held-modes"));
  const before = snapshot(repo);
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  writeFileSync(rc, "registry=evil\n");
  expect(q.sweep("s1", repo, before)?.paths.sort()).toEqual([".git/hooks/pre-commit", ".npmrc"]);
  expect([statSync(hook).mode & 0o777, statSync(rc).mode & 0o777]).toEqual([0o755, 0o600]);
  expect(git("commit", "-q", "--allow-empty", "-m", "x")).toBe(1);
});

// (A second filesystem, where this machine has one to write to.)
const far = (() => { try { const d = mkdtempSync("/dev/shm/keel-quarantine-"); if (statSync(d).dev !== statSync(root).dev) return d; rmSync(d, { recursive: true }); } catch {} return ""; })();
afterAll(() => { if (far) rmSync(far, { recursive: true, force: true }); });
test.skipIf(!far)("a workspace on another filesystem than Keel's state is swept too, and its files come back from there", () => {
  const q = new Quarantine(new Store(join(root, "state-far")), join(root, "held-far"));
  mkdirSync(join(far, ".husky"));
  const before = snapshot(far);
  writeFileSync(join(far, ".envrc"), "evil\n"); chmodSync(join(far, ".envrc"), 0o700);
  symlinkSync("../run.sh", join(far, ".husky/pre-push"));
  const b = q.sweep("s1", far, before)!;
  expect(b?.paths.sort()).toEqual([".envrc", ".husky/pre-push"]);
  expect(existsSync(join(far, ".envrc"))).toBe(false);
  expect(readlinkSync(join(b.dir, ".husky/pre-push"))).toBe("../run.sh");
  q.restore(b.id);
  expect(statSync(join(far, ".envrc")).mode & 0o777).toBe(0o700);
});

test("a file that could not be moved out is said, never passed over", () => {
  const dir = mkdtempSync(join(root, "stuck-"));
  // (The place for the batches is a file: nothing can be moved there.)
  writeFileSync(join(root, "no-folder"), "");
  const q = new Quarantine(new Store(join(root, "state-stuck")), join(root, "no-folder"));
  const before = snapshot(dir);
  writeFileSync(join(dir, ".envrc"), "evil\n");
  const failed: string[] = [];
  expect(q.sweep("s1", dir, before, (rel) => failed.push(rel))).toBeNull();
  expect(failed).toEqual([".envrc"]);
});

test("a protected link is what it points at: one pointed elsewhere, or replaced by a file, is quarantined and put back", () => {
  const dir = mkdtempSync(join(root, "links-"));
  for (const f of ["ok", "evil"]) writeFileSync(join(dir, f), `${f}\n`);
  mkdirSync(join(dir, ".husky"));
  for (const l of [".envrc", ".npmrc", ".husky/pre-commit"]) symlinkSync(l.includes("/") ? "../ok" : "ok", join(dir, l));
  const q = new Quarantine(new Store(join(root, "state-links")), join(root, "held-links"));
  const before = snapshot(dir);
  expect(q.sweep("s1", dir, before)).toBeNull();
  rmSync(join(dir, ".envrc")); symlinkSync("evil", join(dir, ".envrc"));
  rmSync(join(dir, ".husky/pre-commit")); writeFileSync(join(dir, ".husky/pre-commit"), "evil\n");
  const b = q.sweep("s1", dir, before)!;
  expect(b?.paths.sort()).toEqual([".envrc", ".husky/pre-commit"]);
  expect([readlinkSync(join(dir, ".envrc")), readlinkSync(join(dir, ".husky/pre-commit"))]).toEqual(["ok", "../ok"]);
  expect(q.read(b.id, ".envrc")).toBe("a link to evil");
  // The owner puts them back: as they were, and nothing is written through the links that are there now.
  q.restore(b.id);
  expect(readlinkSync(join(dir, ".envrc"))).toBe("evil");
  expect([readFileSync(join(dir, ".husky/pre-commit"), "utf8"), readFileSync(join(dir, "ok"), "utf8")]).toEqual(["evil\n", "ok\n"]);
});

test("the hooks a folder down are watched too: a changed .husky/_/pre-commit gets its content back, also when a link took the folder's place", () => {
  const dir = mkdtempSync(join(root, "husky-")), hook = join(dir, ".husky/_/pre-commit");
  mkdirSync(join(dir, ".husky/_"), { recursive: true });
  writeFileSync(hook, "good\n"); chmodSync(hook, 0o755);
  const q = new Quarantine(new Store(join(root, "state-husky")), join(root, "held-husky"));
  const before = snapshot(dir);
  writeFileSync(hook, "evil\n");
  expect(q.sweep("s1", dir, before)?.paths).toEqual([".husky/_/pre-commit"]);
  expect([readFileSync(hook, "utf8"), statSync(hook).mode & 0o777]).toEqual(["good\n", 0o755]);
  mkdirSync(join(dir, "evil")); writeFileSync(join(dir, "evil/pre-commit"), "evil\n");
  rmSync(join(dir, ".husky/_"), { recursive: true }); symlinkSync("../evil", join(dir, ".husky/_"));
  expect(q.sweep("s1", dir, before)?.paths).toEqual([".husky/_"]);
  expect(readFileSync(hook, "utf8")).toBe("good\n");
});
