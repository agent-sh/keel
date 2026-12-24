import { expect, spyOn, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { Bus } from "../core/bus.ts";
import { Store } from "../core/store.ts";
import type { MachineRow } from "./db.ts";
import { Fleet } from "./fleet.ts";
import { handsBundle, parseProbe, SshLink } from "./sshlink.ts";

const dir = tempTree("sshlink-");
ownEnv({ KEEL_SSH: "/bin/false", KEEL_REMOTE_DIR: "hands cache", XDG_RUNTIME_DIR: dir });

test("Hands install logs at info and prunes only unused bundles", async () => {
  const home = join(dir, "remote home");
  const base = join(home, "hands cache");
  const { hash } = await handsBundle();
  const run = join(base, `run-${hash}`);
  const helper = join(base, `hands-${hash}.js`);
  const runtime = join(base, `bun-${Bun.version}-linux-x64`, "bun");
  const active = join(base, "hands-111111111111.js");
  const activeRun = join(base, "run-111111111111");
  const stale = join(base, "hands-222222222222.js");
  const newer = join(base, "hands-666666666666.js");
  const kept = ["hands-custom.js", "hands-333333333333.js.part", "spill"];
  mkdirSync(run, { recursive: true });
  mkdirSync(activeRun);
  writeFileSync(join(activeRun, "hands.pid"), "2");
  mkdirSync(dirname(runtime), { recursive: true });
  writeFileSync(runtime, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  for (const f of [active, stale, ...kept.map((n) => join(base, n))]) {
    writeFileSync(f, "keep");
    utimesSync(f, 1, 1);
  }
  writeFileSync(newer, "keep");
  const tomorrow = new Date(Date.now() + 86_400_000);
  utimesSync(newer, tomorrow, tomorrow);
  symlinkSync(active, join(base, "hands-444444444444.js"));
  mkdirSync(join(base, "hands-555555555555.js"));
  writeFileSync(join(run, "hands.pid"), "1");
  // Leave a socket inode, not a running daemon. Relative binding works even
  // when the absolute scratch directory is too long for a Unix socket.
  const socket = Bun.spawnSync([process.execPath, "-e", `Bun.listen({ unix: "hands.sock", socket: { data() {} } }); process.exit(0)`], { cwd: run });
  expect(socket.exitCode).toBe(0);

  const store = new Store(join(dir, "state"));
  const fleet = new Fleet(store, new Bus(), { capture: (_: string, e: unknown) => { throw e; } } as any);
  const link = fleet.sshLink({ id: "stand-in", ssh_host: "stand-in" } as MachineRow);
  link.probe = parseProbe(`home=${home}\nos=Linux\narch=x86_64`);
  link.master = async () => "stand-in";
  // Run exactly what would go over SSH, with a stand-in process table.
  let canScan = "yes";
  link.run = async (script, opts) => {
    const ps = `ps() {
      if [ "$1" = -p ]; then printf '%s\\n' "$CURRENT"
      elif [ "$CAN_SCAN" = yes ] && [ "$1" = -Aww ]; then printf '%s\\n' "$ACTIVE"
      else return 1; fi
    }\n`;
    const p = Bun.spawnSync(["/bin/sh", "-c", ps + script], {
      env: { PATH: "/usr/bin:/bin", HOME: home, CAN_SCAN: canScan, ACTIVE: `bun ${active} --dir ${activeRun}`, CURRENT: `bun ${helper}` },
      stdin: opts?.stdin, stdout: "pipe", stderr: "pipe", timeout: 3000,
    });
    return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const info = spyOn(console, "info").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    // The fake SSH program stops at forwarding, after the install command ran.
    await expect(link.fetch("/ping")).rejects.toThrow("the forward to the helper failed");
    expect({
      files: readdirSync(base).sort(),
      installedInfo: info.mock.calls.flat().filter((v) => String(v).startsWith("keel fleet: installed")),
      installedErrors: error.mock.calls.flat().filter((v) => String(v).startsWith("keel fleet: installed")),
    }).toEqual({
      files: [basename(dirname(runtime)), basename(helper), basename(active), basename(newer), basename(run), basename(activeRun),
        "hands-444444444444.js", "hands-555555555555.js", ...kept].sort(),
      installedInfo: [`keel fleet: installed on stand-in: ${helper}`],
      installedErrors: [],
    });
    expect(readdirSync(run).sort()).toEqual(["hands.pid", "hands.sock"]);
    expect(readFileSync(join(activeRun, "hands.pid"), "utf8")).toBe("2");

    writeFileSync(stale, "cannot tell whether this is active");
    utimesSync(stale, 1, 1);
    canScan = "no";
    await expect(link.fetch("/ping")).rejects.toThrow("the forward to the helper failed");
    expect(readFileSync(stale, "utf8")).toBe("cannot tell whether this is active");
  } finally {
    info.mockRestore();
    error.mockRestore();
    store.db.close();
  }
});

test("a master connection that a signal ended is opened again, though its control socket is still there", async () => {
  const at = tempTree("sshmaster-");
  const ssh = join(at, "ssh"), starts = join(at, "starts");
  // Stands in for `ssh -N -M -S <control socket> ...`.
  writeFileSync(ssh, `#!/bin/sh\necho $$ >> '${starts}'\ntouch "$4"\nexec sleep 60\n`, { mode: 0o755 });
  process.env.KEEL_SSH = ssh;
  const link = new SshLink("m1", async () => ["box"], join(at, "ctl"));
  const pids = () => readFileSync(starts, "utf8").trim().split("\n").map(Number);
  try {
    await link.master();
    await link.master();
    expect(pids()).toHaveLength(1);
    const { proc } = link as unknown as { proc: Bun.Subprocess };
    proc.kill("SIGKILL");
    await proc.exited;
    expect(await link.master()).toBe("box");
    expect(pids()).toHaveLength(2);
  } finally {
    link.close();
    process.env.KEEL_SSH = "/bin/false";
  }
});

test("callers that find no master open one between them, and none is left or opened again after a close", async () => {
  const at = tempTree("sshone-");
  const ssh = join(at, "ssh"), starts = join(at, "starts"), go = join(at, "go");
  // Stands in for ssh: a master opens its control socket once `go` is there; a command over it ends at once.
  writeFileSync(ssh, `#!/bin/sh\n[ "$1" = -N ] || exit 0\necho $$ >> '${starts}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done\ntouch "$4"\nexec sleep 60\n`, { mode: 0o755 });
  process.env.KEEL_SSH = ssh;
  const pids = () => { try { return readFileSync(starts, "utf8").trim().split("\n").map(Number); } catch { return []; } };
  const runs = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10); };
  const link = new SshLink("m1", async () => ["box"], join(at, "ctl"));
  const early = new SshLink("m2", async () => ["box", "box2"], join(at, "ctl"));
  try {
    // Closed while its master is being opened: that process ends, and the next route is not tried.
    const opening = early.master().catch((e) => e);
    await until(() => pids().length > 0);
    early.close();
    expect(String(await opening)).toContain("was closed");
    expect(pids()).toHaveLength(1);

    writeFileSync(go, "");
    const said = await Promise.all([link.run("true"), link.run("true"), link.run("true")]);
    expect(said.map((r) => r.code)).toEqual([0, 0, 0]);
    expect(pids()).toHaveLength(2);
    link.close();
    await until(() => !pids().some(runs));
    expect(pids().filter(runs)).toEqual([]);
    await expect(link.run("true")).rejects.toThrow("was closed");
    expect(pids()).toHaveLength(2);
  } finally {
    link.close();
    early.close();
    process.env.KEEL_SSH = "/bin/false";
  }
});

// A machine that is a folder on this disk: `ssh` runs each command here, and a forward is a link to the helper's socket.
async function helperRig() {
  const at = tempTree("sshh-");
  const home = join(at, "home"), root = join(at, "work"), ssh = join(at, "ssh");
  process.env.KEEL_REMOTE_DIR = "r";
  const runtime = join(home, "r", `bun-${Bun.version}-${process.platform}-${process.arch === "arm64" ? "aarch64" : "x64"}`, "bun");
  for (const d of [root, dirname(runtime)]) mkdirSync(d, { recursive: true });
  symlinkSync(process.execPath, runtime);
  writeFileSync(ssh, `#!/bin/sh
for last; do :; done
case "$*" in
  "-N -M "*) touch "$4"; exec sleep 60;;
  *" -O forward "*) ln -sf "\${6#*:}" "\${6%%:*}";;
  *" -O "*) ;;
  *) HOME='${home}' SHELL=/bin/sh exec /bin/sh -c "$last";;
esac
`, { mode: 0o755 });
  process.env.KEEL_SSH = ssh;
  const link = new SshLink("m1", async () => ["box"], join(at, "ctl"));
  const { hash } = await handsBundle();
  const pid = () => Number(readFileSync(join(home, "r", `run-${hash}`, "hands.pid"), "utf8"));
  const lines = () => { try { return readFileSync(join(root, "ran"), "utf8").trim().split("\n").length; } catch { return 0; } };
  return {
    link, pid, lines,
    call: async (id: string, command: string, headers?: Record<string, string>) => (await link.fetch("/api/fleet/hands", {
      method: "POST", headers, timeout: 30_000, retryMs: 30_000,
      body: JSON.stringify({ session: "s1", call: id, detach: true, tool: "Bash", input: { command }, cwd: root, root }),
    })).json() as Promise<{ content: string; is_error?: boolean }>,
    until: async (done: () => boolean) => { for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(10); },
    close() { try { process.kill(pid(), "SIGKILL"); } catch {} link.close(); process.env.KEEL_SSH = "/bin/false"; process.env.KEEL_REMOTE_DIR = "hands cache"; },
  };
}

test("a call whose helper ended while it ran is told as lost, never run a second time", async () => {
  const rig = await helperRig();
  try {
    const out = rig.call("c1", "echo once >> ran; sleep 2; echo done");
    await rig.until(() => rig.lines() > 0);
    const first = rig.pid();
    process.kill(first, "SIGKILL");
    const said = await out;
    expect(rig.pid()).not.toBe(first);
    expect(said.is_error).toBe(true);
    expect(said.content).toContain("Error [RESULT_LOST]");
    expect(rig.lines()).toBe(1);
    // The next call runs on the new helper.
    expect((await rig.call("c2", "echo twice >> ran; echo fine")).content).toContain("fine");
    expect(rig.lines()).toBe(2);
  } finally { rig.close(); }
}, 40_000);

test("a call the link dropped goes on: it reattaches to its run, and one that never arrived runs", async () => {
  const rig = await helperRig();
  try {
    const out = rig.call("c1", "echo once >> ran; sleep 1; echo done");
    await rig.until(() => rig.lines() > 0);
    // The helper stays; the request to it fails once on the way.
    const real = globalThis.fetch;
    const cut = spyOn(globalThis, "fetch").mockImplementationOnce((async () => { throw new Error("the connection was cut"); }) as any);
    expect((await rig.call("c2", "echo twice >> ran; echo arrived")).content).toContain("arrived");
    cut.mockRestore();
    expect(globalThis.fetch).toBe(real);
    expect((await out).content).toContain("done");
    const { run } = (await (await rig.link.fetch("/ping")).json()) as { run: string };
    expect(run).toBeString();
    // Asked again, as after a drop, and answered by the run it had.
    expect((await rig.call("c1", "echo again >> ran", { "x-keel-sent-to": run })).content).toContain("done");
    expect(rig.lines()).toBe(2);
  } finally { rig.close(); }
}, 40_000);

test("a helper that ended by itself in a long quiet is started again before a call is sent", async () => {
  const rig = await helperRig();
  try {
    expect((await rig.call("c1", "echo one")).content).toContain("one");
    process.kill(rig.pid(), "SIGKILL");
    (rig.link as unknown as { heard: number }).heard -= 2 * 3600_000;
    expect((await rig.call("c2", "echo two")).content).toContain("two");
  } finally { rig.close(); }
}, 40_000);
