// A model's `match` pattern on the lines of a log or a monitor's output. A pattern that repeats something can take
// minutes on one ordinary line, and nothing in this process can stop an expression that runs (a worker that is
// terminated goes on to its end), so such a pattern runs in a process of its own, killed at a time limit. A pattern
// that repeats nothing takes a time in proportion to its line and runs here.
import { pumpLines } from "../core/proc.ts";

export const limit = { ms: 5000 }; // (a test sets it shorter, and puts it back)
const IDLE_MS = 30_000; // the process goes when nothing was matched for this long

export class SlowPattern extends Error {
  constructor(match: string) {
    super(`its pattern ${match.slice(0, 200)} took over ${limit.ms / 1000} s on a few lines and was stopped. Set it again with a simpler one: no repetition inside a repetition, or plain words such as "error|done".`);
  }
}

// No repetition and no group: nothing to go back and try again (the flag group is the one the wait puts around it).
const plain = (match: string) => !/[*+?{(]/.test(match.replace(/^\(\?[ims]+:/, ""));

const CHILD = `
let buf = [];
const dec = new TextDecoder();
for await (const c of Bun.stdin.stream()) {
  const t = dec.decode(c, { stream: true });
  buf.push(t);
  if (!t.endsWith("\\n")) continue;
  const { match, lines, first } = JSON.parse(buf.join(""));
  buf = [];
  const re = new RegExp(match), at = [];
  for (const l of lines) { at.push(l.search(re)); if (first && at.at(-1) >= 0) break; }
  const u = process.cpuUsage();
  process.stdout.write(JSON.stringify({ at, cpu: u.user + u.system }) + "\\n");
}`;

type Answer = { at: number[]; cpu: number };
type Child = { proc: Bun.Subprocess<"pipe", "pipe", "ignore">; cpu: number; answer?: (a: Answer) => void };
let child: Child | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let last: Promise<unknown> = Promise.resolve();

function start(): Child {
  // (The compiled binary runs as bun. None of the daemon's environment is its business.)
  const proc = Bun.spawn([process.execPath, "-e", CHILD], { cwd: "/", env: { BUN_BE_BUN: "1" }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  proc.unref();
  const c: Child = { proc, cpu: 0 };
  void pumpLines(proc.stdout, (l) => { const a = JSON.parse(l) as Answer; c.cpu = a.cpu; c.answer?.(a); }, "line match").catch(() => {});
  return c;
}

async function ask(match: string, lines: string[], first: boolean): Promise<number[]> {
  clearTimeout(idle);
  const c = (child ??= start());
  const timer = setTimeout(() => c.proc.kill("SIGKILL"), limit.ms);
  try {
    const answer = new Promise<Answer>((r) => (c.answer = r));
    c.proc.stdin.write(`${JSON.stringify({ match, lines, first })}\n`);
    void Promise.resolve(c.proc.stdin.flush()).catch(() => {}); // (its end is what says it failed)
    const got = await Promise.race([answer, c.proc.exited.then(() => undefined)]);
    if (got) return got.at;
    // Slow by its own processor time: on a machine too busy to run it, the time that passed says nothing of the pattern.
    const cpu = Number(c.proc.resourceUsage()?.cpuTime.total ?? 0) - c.cpu;
    throw cpu >= (limit.ms * 1000) / 2 ? new SlowPattern(match) : new Error("the process that matches its lines ended without an answer");
  } finally {
    clearTimeout(timer);
    if (c.proc.exitCode !== null || c.proc.signalCode !== null) child = undefined;
    else (idle = setTimeout(stop, IDLE_MS)).unref?.();
  }
}

// Where each line matches (-1: it does not), in order; with `first`, up to the first line that does. A list at once
// for a plain pattern, else a promise, one at a time for the whole daemon: it rejects with SlowPattern at the limit.
export function matchLines(match: string, lines: string[], o: { first?: boolean; signal?: AbortSignal } = {}): number[] | Promise<number[]> {
  if (plain(match)) {
    const re = new RegExp(match);
    if (!o.first) return lines.map((l) => l.search(re));
    const i = lines.findIndex((l) => re.test(l));
    return i < 0 ? [] : [...Array(i).fill(-1), lines[i]!.search(re)];
  }
  const run = last.then(async () => {
    for (let tries = 1; ; tries++) {
      o.signal?.throwIfAborted();
      try { return await ask(match, lines, !!o.first); } catch (e) { if (e instanceof SlowPattern || tries === 3) throw e; }
    }
  });
  last = run.catch(() => {});
  return run;
}

export function stop() {
  clearTimeout(idle);
  child?.proc.kill("SIGKILL");
  child = undefined;
}
