// What a checkout's node_modules becomes (scripts/packages.ts), and who runs it: the scripts that install for work
// in a worktree, the landing queue's first check, and the after step's build. Offline: the packages are folders, and
// the ones with a version are written by hand.
import { afterAll, expect, test } from "bun:test";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { holds } from "./packages.ts";

const root = mkdtempSync(join(tmpdir(), "keel-packages-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const TOP = join(import.meta.dir, "..");
let n = 0;
const put = (dir: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), t); } return dir; };
const pkg = (name: string, version: string) => JSON.stringify({ name, version, main: "i.js" });
// A checkout with the script, whose lockfile names depx (a folder of the checkout) at `version`.
const checkout = (version: string, more: Record<string, string> = {}) => {
  const dir = put(join(root, `c${++n}`), {
    "package.json": JSON.stringify({ name: "c", dependencies: { depx: "file:./depx" } }),
    "bun.lock": JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "c", dependencies: { depx: "file:./depx" } } }, packages: { depx: ["depx@file:depx", {}] } }),
    "depx/package.json": pkg("depx", version), "depx/i.js": `module.exports = "${version}";`, ...more,
  });
  cpSync(join(TOP, "scripts/packages.ts"), join(dir, "scripts/packages.ts"));
  return dir;
};
const depx = (dir: string) => JSON.parse(readFileSync(join(dir, "node_modules/depx/package.json"), "utf8")).version;
const run = (cwd: string, argv: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(argv, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, said: p.stdout.toString() + p.stderr.toString() };
};
// The owner's checkout with depx 1.0.0 installed, and a worktree on 2.0.0 whose node_modules is a link to it.
const linked = (more: Record<string, string> = {}) => {
  const main = checkout("1.0.0"), lane = checkout("2.0.0", more);
  put(main, { "node_modules/depx/package.json": pkg("depx", "1.0.0") });
  symlinkSync(join(main, "node_modules"), join(lane, "node_modules"));
  return { main, lane };
};

test("packages are the lockfile's when each is there at its version, nothing else is, and package.json agrees", () => {
  const dir = put(join(root, "holds"), {
    "package.json": JSON.stringify({ name: "h", dependencies: { a: "^1", "@s/b": "^2" } }),
    "bun.lock": `{ "workspaces": { "": { "name": "h", "dependencies": { "a": "^1", "@s/b": "^2", }, }, },
      "packages": { "a": ["a@1.0.0", "", {}, "x"], "@s/b": ["@s/b@2.0.0", "", {}, "x"], "@s/b/a": ["a@3.0.0", "", {}, "x"], "mac": ["mac@1.0.0", "", { "os": "darwin" }, "x"], } }`,
    "node_modules/a/package.json": pkg("a", "1.0.0"), "node_modules/@s/b/package.json": pkg("@s/b", "2.0.0"), "node_modules/@s/b/node_modules/a/package.json": pkg("a", "3.0.0"),
  });
  const m = join(dir, "node_modules");
  expect(holds(m, dir)).toBe(true);
  put(m, { "@s/b/node_modules/a/package.json": pkg("a", "3.0.1") });
  expect(holds(m, dir)).toBe(false);
  put(m, { "@s/b/node_modules/a/package.json": pkg("a", "3.0.0"), "extra/package.json": pkg("extra", "1.0.0") });
  expect(holds(m, dir)).toBe(false);
  rmSync(join(m, "extra"), { recursive: true });
  expect(holds(m, dir)).toBe(true);
  put(dir, { "package.json": JSON.stringify({ name: "h", dependencies: { a: "^1", "@s/b": "^2", c: "^1" } }) });
  expect(holds(m, dir)).toBe(false);
});

test("a worktree linked to the owner's packages gets its own for another lockfile, and the owner's stay", () => {
  const { main, lane } = linked({ "scripts/dev-watch.ts": "", "scripts/scratch-env.ts": "" });
  cpSync(join(TOP, "scripts/dev.sh"), join(lane, "scripts/dev.sh"));
  const dev = (env: Record<string, string>) => run(lane, ["bash", "scripts/dev.sh", "28999"], { KEEL_DEV_DIR: join(root, "dev"), ...env });
  // Said to be there already (scripts/smoke.sh): nothing is installed.
  expect(dev({ KEEL_DEV_INSTALLED: "1" }).code).toBe(0);
  expect(lstatSync(join(lane, "node_modules")).isSymbolicLink()).toBe(true);
  expect(dev({ KEEL_DEV_INSTALLED: "" }).code).toBe(0);
  expect([depx(main), depx(lane), lstatSync(join(lane, "node_modules")).isSymbolicLink()]).toEqual(["1.0.0", "2.0.0", false]);
});

test("an install that fails leaves the link it found", () => {
  const { main, lane } = linked();
  rmSync(join(lane, "depx"), { recursive: true });
  expect(run(lane, ["bun", "scripts/packages.ts"]).code).not.toBe(0);
  expect([lstatSync(join(lane, "node_modules")).isSymbolicLink(), depx(main)]).toEqual([true, "1.0.0"]);
});

test("smoke.sh tells the daemon it starts that the packages are there", () => {
  expect(readFileSync(join(TOP, "scripts/smoke.sh"), "utf8")).toContain('KEEL_BIN="$bin" KEEL_DEV_INSTALLED=1');
});
