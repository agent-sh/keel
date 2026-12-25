import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A wait on the runner's output matches its last line: every way the script ends prints it.
const script = join(import.meta.dir, "remote-verify.sh");

function run(args: string[], path = process.env.PATH ?? "") {
  // (The clone's own keel.verifyHost is set to nothing: a committed tree would otherwise start a real run there.)
  const env: Record<string, string> = { PATH: path, HOME: process.env.HOME ?? tmpdir(), TMPDIR: tmpdir(), GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "keel.verifyhost", GIT_CONFIG_VALUE_0: "" };
  const p = Bun.spawnSync(["bash", script, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const out = p.stdout.toString().trimEnd().split("\n");
  return { code: p.exitCode, last: out.at(-1) ?? "", err: p.stderr.toString() };
}

test("a refusal ends with the outcome line", () => {
  expect(run([])).toMatchObject({ code: 2, last: "remote-verify: Summary: not run: refused (the reason is above) (exit 2)" });
  expect(run(["--host", "x", "--wait", "soon"])).toMatchObject({ code: 2, last: "remote-verify: Summary: not run: refused (the reason is above) (exit 2)" });
});

test("--only takes the names of stages; e2e goes with --e2e", () => {
  const bin = mkdtempSync(join(tmpdir(), "rv-only-"));
  try {
    writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexit 255\n");
    chmodSync(join(bin, "ssh"), 0o755);
    const said = (args: string[]) => run(["--host", "x", ...args, "HEAD"], `${bin}:${process.env.PATH}`).err.split("\n")[0];
    for (const only of ["typechek", "unit,tests", ",", "browser"]) expect(said(["--only", only])).toContain("--only takes stages separated by commas");
    expect(said(["--only", "e2e"])).toContain("--only e2e goes with --e2e");
    // Taken: the run goes on to the host.
    for (const args of [["--only", "typecheck,unit,ui,scripts,cli,qt,install"], ["--only", "e2e", "--e2e"], []]) expect(said(args)).toContain("could not reach x");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a host that cannot be reached ends with the outcome line", () => {
  const bin = mkdtempSync(join(tmpdir(), "rv-ssh-"));
  try {
    writeFileSync(join(bin, "ssh"), "#!/bin/sh\nexit 255\n");
    chmodSync(join(bin, "ssh"), 0o755);
    const r = run(["--host", "nowhere", "HEAD"], `${bin}:${process.env.PATH}`);
    expect(r).toMatchObject({ code: 2, last: "remote-verify: Summary: not run: refused (the reason is above) (exit 2)" });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("help is not a run", () => {
  const h = run(["--help"]);
  expect(h.code).toBe(0);
  expect(h.last.startsWith("remote-verify: Summary:")).toBe(false);
});

// The far side's place, run here with a home of its own: the one place other runs take is held.
test("a landing queue's run takes the place kept for it while every other place is held; another run gives up", async () => {
  const home = mkdtempSync(join(tmpdir(), "rv-place-"));
  const locks = join(home, "v", "locks");
  // Holds place-1 until its standard input closes.
  const held = Bun.spawn(["bash", "-c", `mkdir -p '${locks}' && exec 9> '${locks}/place-1' && flock -n 9 && echo held && read -r _`], { stdin: "pipe", stdout: "pipe" });
  try {
    const reader = held.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
    const far = (land: string) => {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir(), KEEL_VERIFY_MAX_RUNS: "1", KEEL_VERIFY_MAX_LOAD: "0", KEEL_VERIFY_LAND: land };
      const p = Bun.spawnSync(["bash", script, "__remote", "v", "r1", "0".repeat(40), "0", "", "0"], { env, stdout: "pipe", stderr: "pipe" });
      return { code: p.exitCode, out: p.stdout.toString() };
    };
    // Another run: no place, not started.
    const other = far("0");
    expect(other.code).toBe(3);
    expect(other.out).toContain("no free place on this host");
    // The landing's run: its own place, and a load over the line does not refuse it (it goes on to the checkout,
    // which fails here: there is no repository).
    const landing = far("1");
    expect(landing.out).toContain("could not check out");
    expect(landing.out).not.toContain("not started");
    expect(existsSync(join(locks, "place-land"))).toBe(true);
  } finally {
    held.stdin.end();
    held.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

// The kept place taken by another landing: this one falls back to a common place and is still not refused for load.
test("a landing whose kept place is taken goes to a common place and is not refused for the host's load", async () => {
  const home = mkdtempSync(join(tmpdir(), "rv-place-"));
  const locks = join(home, "v", "locks");
  const held = Bun.spawn(["bash", "-c", `mkdir -p '${locks}' && exec 9> '${locks}/place-land' && flock -n 9 && echo held && read -r _`], { stdin: "pipe", stdout: "pipe" });
  try {
    const reader = held.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir(), KEEL_VERIFY_MAX_RUNS: "1", KEEL_VERIFY_MAX_LOAD: "0", KEEL_VERIFY_LAND: "1" };
    const p = Bun.spawnSync(["bash", script, "__remote", "v", "r1", "0".repeat(40), "0", "", "0"], { env, stdout: "pipe", stderr: "pipe" });
    const out = p.stdout.toString();
    expect(out).not.toContain("not started");
    expect(out).toContain("could not check out");
    expect(existsSync(join(locks, "place-1"))).toBe(true);
  } finally {
    held.stdin.end();
    held.kill();
    rmSync(home, { recursive: true, force: true });
  }
});

// The host's part in a home of its own, on a commit with no files, with a stand-in for bun: `bun` is its script's body.
function onHost(bun: string, only = "") {
  const home = mkdtempSync(join(tmpdir(), "rv-host-"));
  try {
    const sh = (cmd: string) => {
      const p = Bun.spawnSync(["bash", "-c", cmd], { cwd: home, env: { PATH: `${home}/bin:${process.env.PATH}`, HOME: home, TMPDIR: tmpdir(), KEEL_VERIFY_MAX_LOAD: "100000" }, stdout: "pipe", stderr: "pipe" });
      return { code: p.exitCode, out: p.stdout.toString() };
    };
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "bun"), `#!/bin/bash\n${bun}\n`);
    chmodSync(join(home, "bin", "bun"), 0o755);
    const sha = sh("git init -q --bare v/repo.git && cd v/repo.git && git -c user.name=t -c user.email=t@example.invalid commit-tree -m t $(git mktree < /dev/null)").out.trim();
    return sh(`bash '${script}' __remote v r1 ${sha} 0 '${only}' 0`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("a stage that fails with no line of a failed test shows its log's end, and the other stages run", () => {
  const crash = onHost('[ "$*" != "test --timeout 20000" ] || { echo "Segmentation fault"; exit 139; }');
  expect(crash.out).toContain("unit: FAILED (exit 139)");
  expect(crash.out).toContain("    Segmentation fault");
  expect(crash.out).toContain("cli: ok");
  expect(crash.out).toMatch(/^unit +139 /m);
  expect(crash.code).toBe(1);
  const install = onHost('[ "$1" != install ] || { echo "error: lockfile had changes"; exit 1; }');
  expect(install.out).toContain("    error: lockfile had changes");
  expect(install.out).toContain("the packages could not be installed: nothing else was run");
  expect(install.out).toMatch(/^install +1 /m);
}, 30_000);

// A clone with a copy of the script, and a stand-in ssh: it runs what it is given in a home of its own, and prints the run's command.
test("a commit that changes the Qt engine runs its stage, however many other files it changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "rv-qt-"));
  try {
    const env = { PATH: `${dir}/bin:${process.env.PATH}`, HOME: join(dir, "home"), TMPDIR: tmpdir(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
    const sh = (cmd: string) => Bun.spawnSync(["bash", "-c", cmd], { cwd: join(dir, "repo"), env, stdout: "pipe", stderr: "pipe" }).stdout.toString();
    for (const d of ["bin", "home", "repo/scripts", "repo/desktop/qt", "repo/more"]) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, "bin", "ssh"), '#!/bin/bash\ncmd="${@: -1}"\ncase "$cmd" in *__remote*) echo "$cmd" ;; *) cd "$HOME" && exec bash -c "$cmd" ;; esac\n');
    chmodSync(join(dir, "bin", "ssh"), 0o755);
    copyFileSync(script, join(dir, "repo/scripts/remote-verify.sh"));
    const qt = (change: () => void) => {
      change();
      sh("git add -A && git commit -qm change");
      return /KEEL_VERIFY_QT=(\d)/.exec(sh(`bash scripts/remote-verify.sh --host x --out '${dir}/out' HEAD`))?.[1];
    };
    sh("git init -q && git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD");
    // More names than a pipe holds.
    expect(qt(() => { for (let i = 0; i < 1500; i++) writeFileSync(join(dir, "repo/more", `${"n".repeat(100)}${i}`), ""); })).toBe("0");
    expect(qt(() => writeFileSync(join(dir, "repo/desktop/qt/main.cpp"), ""))).toBe("1");
    sh("git update-ref refs/remotes/origin/main HEAD");
    expect(qt(() => writeFileSync(join(dir, "repo/desktop/other.txt"), ""))).toBe("0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
