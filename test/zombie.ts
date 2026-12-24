// A process that ended and that nobody reaps, for the tests of what Keel makes of one.
import { pidState } from "../src/core/pid.ts";

// A process that has ended and stays as a zombie: its parent (a sleep) never reads its end.
// The shell prints the child's pid before the child has run, and a loaded machine may not run it for
// seconds: the zombie is handed over once it is one, however long that takes. A shell that read the
// child's end itself before it became the sleep leaves no zombie (the pid is gone): it is made again.
export async function zombie(withinMs = 60_000) {
  const end = Date.now() + withinMs;
  for (;;) {
    const parent = Bun.spawn(["sh", "-c", "true & echo $!; exec sleep 60"], { stdout: "pipe", stderr: "ignore" });
    const pid = Number(new TextDecoder().decode((await parent.stdout.getReader().read()).value).trim());
    let state = pidState(pid);
    while (state !== "ended" && state !== "gone" && Date.now() < end) { await Bun.sleep(25); state = pidState(pid); }
    if (state === "ended") return { pid, parent };
    parent.kill("SIGKILL");
    if (Date.now() >= end) throw new Error(`no zombie within ${withinMs} ms: the child was ${state}`);
  }
}
