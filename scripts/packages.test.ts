// What a checkout's node_modules becomes (scripts/packages.ts), and who runs it: the scripts that install for work
// in a worktree, the landing queue's first check, and the after step's build. Offline: the packages are folders, and
// the ones with a version are written by hand.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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

// The after step of a landing, whole, on a scratch repository: the build, git's remote and what the install needs are
// stand-ins, the daemon a server that names the commit it runs.
test("the after step builds with the landed lockfile's packages, and keeps the binaries of the newest installs only", async () => {
  const main = checkout("2.0.0", {
    "scripts/build.ts": `import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
      const out = process.argv[2]!, page = out + ".page";
      writeFileSync(out, '#!/bin/sh\\necho "keel $(cat "$(dirname "$0")/commit") built with depx ' + require("depx") + '"\\n'); chmodSync(out, 0o755);
      mkdirSync(page); writeFileSync(page + "/manifest.json", '{"api":"a"}');
      Bun.spawnSync(["tar", "-czf", out + "-ui.tar.gz", "-C", page, "manifest.json"]);`,
    "scripts/install-kind.ts": `console.log(JSON.stringify({ kind: "none", why: "nothing to install" }));`,
    ".gitignore": "node_modules\n",
  });
  cpSync(join(TOP, ".keel/land-install.sh"), join(main, ".keel/land-install.sh"));
  const g = (...a: string[]) => run(main, ["git", "-c", "user.name=t", "-c", "user.email=t@t", ...a]).said.trim();
  g("init", "-q", "-b", "main"); g("add", "-A"); g("commit", "-qm", "landed");
  g("remote", "add", "origin", "https://github.com/agent-sh/keel.git");
  const sha = g("rev-parse", "HEAD");
  // The owner has not installed since the landing.
  put(main, { "node_modules/depx/package.json": pkg("depx", "1.0.0"), "node_modules/depx/i.js": 'module.exports = "1.0.0";' });
  const bin = put(join(root, "bin"), { git: `#!/bin/sh\n[ "$1" != ls-remote ] || { printf '%s\\trefs/heads/main\\n' ${sha}; exit 0; }\nexec ${Bun.which("git")} "$@"\n` });
  chmodSync(join(bin, "git"), 0o755);
  // Earlier installs, oldest first: finished ones, the one the daemon runs, one that still waits.
  const land = join(root, "land"), ran = "b".repeat(40), files = ["keel", "keel-ui.tar.gz", "previous-keel", "receipt.json"];
  const old = [[ran, "verified"], ["1".repeat(40), "waiting"], ["2".repeat(40), "verified"], ["3".repeat(40), "failed"], ["4".repeat(40), "verified"], ["5".repeat(40), "verified"]] as const;
  old.forEach(([c, status], i) => { put(join(land, c), { status: `${status}\n`, ...Object.fromEntries(files.map((f) => [f, "x"])) }); utimesSync(join(land, c, "status"), 1000 + i, 1000 + i); });
  const daemon = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ pid: 1, build: { revision: ran } }) });
  try {
    const p = Bun.spawn(["bash", ".keel/land-install.sh"], {
      cwd: main, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, KEEL_LANDED: sha, KEEL_LANDED_PUSHED: "origin", KEEL_LANDED_BASE: "main", KEEL_LAND_REPO: main, KEEL_LAND_DIR: land, KEEL_LAND_DAEMON: `http://127.0.0.1:${daemon.port}` },
    });
    const [said, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect({ code, err }).toEqual({ code: 0, err: expect.not.stringContaining("land-install:") });
    expect(said).toContain("keel-land-installed: none");
  } finally { daemon.stop(true); }
  expect(run(land, [join(land, sha, "keel")]).said).toContain("built with depx 2.0.0");
  expect(depx(main)).toBe("1.0.0");
  const has = (c: string) => readdirSync(join(land, c)).filter((f) => files.includes(f)).length;
  // Three newest finished ones, the running one and the waiting one whole; the older one keeps its receipt.
  expect(old.map(([c]) => has(c))).toEqual([4, 4, 1, 4, 4, 4]);
  expect(existsSync(join(land, "2".repeat(40), "status"))).toBe(true);
}, 30_000);
