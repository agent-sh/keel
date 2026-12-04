import { expect, test } from "bun:test";
import { readProcs } from "./proc-read.ts";
import { darwinProcess } from "../tools/darwin-jobs.ts";

const live = process.platform === "linux";

// The sampler's reads of /proc, as the read thread runs them.
test.skipIf(!live)("a child is found with its command line, and its environment is read once", async () => {
  const kid = Bun.spawn(["sleep", "30"], { env: { ...process.env, KEEL_SESSION: "s-test" } });
  try {
    // The child can be seen between the new command line and the new name of its exec (the
    // name then is still its parent's): read until the name is the program's own, as a pass
    // of the sampler would a moment later.
    let first = readProcs({ self: process.pid, jobs: [], seen: [] });
    for (let i = 0; i < 200 && first.procs.find((p) => p.pid === kid.pid)?.name !== "sleep"; i++) {
      await Bun.sleep(5);
      first = readProcs({ self: process.pid, jobs: [], seen: [] });
    }
    const one = first.procs.find((p) => p.pid === kid.pid);
    expect(one?.cmdline.split("\0").filter(Boolean)).toEqual(["sleep", "30"]);
    expect(one?.ppid).toBe(process.pid);
    expect(one?.env?.session).toBe("s-test");
    // Seen under the same name: nothing of its environment is read again.
    const again = readProcs({ self: process.pid, jobs: [], seen: [[kid.pid, one!.name]] });
    expect(again.procs.find((p) => p.pid === kid.pid)?.env).toBeUndefined();
    // Seen under another name (it ran another program): read again.
    const renamed = readProcs({ self: process.pid, jobs: [], seen: [[kid.pid, "bash"]] });
    expect(renamed.procs.find((p) => p.pid === kid.pid)?.env?.session).toBe("s-test");
  } finally {
    kid.kill();
    await kid.exited;
  }
});

test.skipIf(!live && process.platform !== "darwin")("a job with no cgroup is found by its leader, and its children are its own", async () => {
  const kid = Bun.spawn(["bash", "-c", 'sleep 30 & child=$!; trap \'kill "$child" 2>/dev/null\' EXIT; wait']);
  try {
    let got = readProcs({ self: process.pid, jobs: [{ id: "j1", pid: kid.pid }], seen: [] });
    for (let i = 0; i < 50 && !got.jobOf.some(([pid]) => pid !== kid.pid); i++) {
      await Bun.sleep(20);
      got = readProcs({ self: process.pid, jobs: [{ id: "j1", pid: kid.pid }], seen: [] });
    }
    expect(got.jobOf.every(([, id]) => id === "j1")).toBe(true);
    expect(got.jobOf.length).toBeGreaterThanOrEqual(2);
    expect(got.cgroups).toEqual([null]);
    expect(got.pids).toContain(kid.pid);
  } finally {
    kid.kill();
    await kid.exited;
  }
});

test.skipIf(process.platform !== "darwin")("Mac resource samples attribute a server and its children only to their recorded start", async () => {
  const kid = Bun.spawn(["sh", "-c", '"$@" & child=$!; trap \'kill "$child" 2>/dev/null\' TERM EXIT; wait', "launcher",
    process.execPath, "-e", 'console.log("ready"); setTimeout(() => {}, 30_000)'], { stdout: "pipe" });
  try {
    await kid.stdout.getReader().read();
    const owner = { pid: kid.pid, born: darwinProcess(kid.pid)!.start, session: "s1", lsp: "typescript" };
    const ask = { self: process.pid, jobs: [], seen: [], servers: [owner] };
    const sampled = readProcs(ask);
    const family = sampled.procs.filter(p => p.pid === kid.pid || p.ppid === kid.pid);
    expect(family).toHaveLength(2);
    for (const p of family) {
      expect(p.env).toEqual({ session: "s1", lsp: "typescript" });
      expect(p.rss).toBeGreaterThan(0);
      expect(p.threads).toBeGreaterThan(0);
      expect(Math.floor(p.start)).toBeLessThanOrEqual(Date.now());
    }
    const stale = readProcs({ ...ask, servers: [{ ...owner, born: "old" }], jobs: [{ pid: kid.pid, id: "old-job", born: "old" }] });
    expect(stale.jobOf).toEqual([]);
    expect(stale.procs.filter(p => p.env?.session)).toEqual([]);
  } finally {
    kid.kill();
    await kid.exited;
  }
});
