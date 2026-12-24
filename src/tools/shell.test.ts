import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeTools } from "./claude.ts";
import { geminiTools } from "./gemini.ts";
import { gptTools } from "./gpt.ts";
import { grokTools } from "./grok.ts";
import { startJob } from "./jobs.ts";
import { shellOutput } from "./shell.ts";
import { capResult, OUTPUT_CAP, savedAt } from "./spill.ts";

test("a missing workdir names the existing directory with the same path ending", async () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? ".", "workdir-home-"));
  const before = process.env.HOME;
  process.env.HOME = home;
  try {
    const cwd = join(home, "projects", "example");
    const oldRoot = join(home, ".local", "share", "engine");
    const tail = "engine-work/build/research";
    const right = join(home, ".cache", tail);
    const notADirectory = join(home, ".config", tail);
    for (const dir of [cwd, oldRoot, right, join(notADirectory, "..")]) mkdirSync(dir, { recursive: true });
    writeFileSync(notADirectory, "");
    const exec = gptTools.find((t) => t.name === "exec_command")!;
    const ctx = { sessionId: "gpt-moved-workdir", cwd, spillDir: join(home, "spill"), signal: new AbortController().signal, seen: new Map() };
    const miss = await exec.run({ cmd: "echo ran", workdir: join(oldRoot, tail) }, ctx);
    expect(miss.is_error).toBe(true);
    expect(String(miss.content).split("Did you mean one of these?\n")[1]?.split("\n")[0]).toBe(right);
    expect(miss.content).not.toContain(notADirectory);
  } finally {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
    rmSync(home, { recursive: true });
  }
});

// A spawn into a folder that is not there fails as ENOENT of the program
// (`posix_spawn 'systemd-run'`), which reads as a missing sandbox. The shell
// tools name the folder instead, as a result of the call and not a failure.
test("a command whose working directory is gone says so and runs nothing", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "shell-"));
  mkdirSync(join(root, "worktree"));
  const ctx = (id: string): any => ({ sessionId: id, cwd: root, spillDir: join(root, "spill", id), signal: new AbortController().signal, seen: new Map() });
  const gone = join(root, "worktre");

  const exec = gptTools.find((t) => t.name === "exec_command")!;
  const a = await exec.run({ cmd: "echo ran", workdir: gone }, ctx("gpt"));
  expect(a.is_error).toBe(true);
  expect(a.content).toContain(`Directory does not exist: ${gone}`);
  expect(a.content).toContain(join(root, "worktree"));   // the near name
  expect(a.content).toContain("Nothing ran");
  expect(a.content).not.toContain("posix_spawn");

  // A path copied from text where a secret was replaced: the placeholder is the reason.
  const mark = "[secret:" + "0a1b2c3d]";
  const p = await exec.run({ cmd: "echo ran", workdir: join(root, mark, "worktree") }, ctx("gpt"));
  expect(p.is_error).toBe(true);
  expect(p.content).toContain(`${mark} in this path is a secret's placeholder`);

  const shell = geminiTools.find((t) => t.name === "run_shell_command")!;
  const b = await shell.run({ command: "echo ran", dir_path: gone }, ctx("gemini"));
  expect(b.is_error).toBe(true);
  expect(b.content).toContain(`Directory does not exist: ${join(realpathSync(root), "worktre")}`);

  // A folder the shell moved into and that was removed since: the call says
  // so and the shell is back in the session's folder for the next one.
  const bash = claudeTools.find((t) => t.name === "Bash")!;
  const c = ctx("claude");
  expect((await bash.run({ command: "cd worktree && pwd" }, c)).content).toContain(join(root, "worktree"));
  rmSync(join(root, "worktree"), { recursive: true });
  const d = await bash.run({ command: "pwd" }, c);
  expect(d.is_error).toBe(true);
  expect(d.content).toContain(`Directory does not exist: ${join(realpathSync(root), "worktree")}`);
  expect(d.content).toContain(`Shell cwd was reset to ${root}`);
  const e = await bash.run({ command: "pwd" }, c);
  expect(e.is_error).toBeFalsy();
  expect(e.content).toContain(root);

  // Any other caller of a job gets the folder named too.
  expect(() => startJob({ sessionId: "owner", command: "true", cwd: gone, logDir: join(root, "spill/owner/jobs") })).toThrow(gone);
});

// The trap that records where a command ended names a file under the state
// folder, which can hold any character: it is quoted for the trap's own words.
test("the shell's folder is tracked under a state folder of any name", async () => {
  const base = mkdtempSync(join(process.env.TMPDIR ?? ".", "shell-"));
  const root = join(base, `st ate'q"d$HOME`);
  mkdirSync(join(root, "work", "sub"), { recursive: true });
  const ctx: any = { sessionId: "odd", cwd: join(root, "work"), spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
  const bash = claudeTools.find((t) => t.name === "Bash")!;
  const a = await bash.run({ command: "cd sub && echo moved" }, ctx);
  expect(a.is_error).toBeFalsy();
  expect(a.content).not.toContain("trap");
  expect(a.content).not.toContain("invalid signal");
  const b = await bash.run({ command: "pwd" }, ctx);
  expect(b.content).toContain(join(root, "work", "sub"));
  rmSync(base, { recursive: true });
});

// A file the session printed whole or made with its own command is one it knows: Write replaces it at once.
test("Write replaces at once a file a Bash command printed whole or made", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "shell-"));
  const ctx: any = { sessionId: "seen", cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
  const bash = claudeTools.find((t) => t.name === "Bash")!, write = claudeTools.find((t) => t.name === "Write")!;
  writeFileSync(join(root, "read.txt"), "one\ntwo\n");
  await bash.run({ command: "cat read.txt" }, ctx);
  await bash.run({ command: "printf made > made.txt" }, ctx);
  for (const name of ["read.txt", "made.txt"]) {
    const w = await write.run({ file_path: join(root, name), content: "new\n" }, ctx);
    expect(w.is_error).toBeFalsy();
    expect(readFileSync(join(root, name), "utf8")).toBe("new\n");
  }
  writeFileSync(join(root, "unseen.txt"), "x\n");
  const w = await write.run({ file_path: join(root, "unseen.txt"), content: "new\n" }, ctx);
  expect(JSON.stringify(w.content)).toContain("was not read in this session");
});

// The owner's steer that waits on a command moves it behind the call (src/engine/reply-first.ts):
// the call returns at once and says why, and the command goes on.
test("a command moved for the owner's steer returns at once and says so", async () => {
  const { moveToBackground, stopJob, jobsOf } = await import("./jobs.ts");
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "steer-move-"));
  const ctx: any = { sessionId: "steer-move", cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
  const bash = claudeTools.find((t) => t.name === "Bash")!;
  const t0 = Date.now();
  const call = bash.run({ command: "sleep 30" }, ctx);
  let moved = false;
  for (let i = 0; i < 200 && !moved; i++) { await Bun.sleep(25); moved = moveToBackground("steer-move", {}, "steer"); }
  expect(moved).toBe(true);
  const r = await call;
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(String(r.content)).toStartWith("The owner wrote to you while the command ran, so it was moved to the background");
  for (const j of jobsOf("steer-move")) await stopJob(j, "test over");
  rmSync(root, { recursive: true, force: true });
});

// A call whose limit kills its command (the fleet's run_on kept here) has no background to move it to:
// neither the owner's Move nor a steer touches it, and it runs to its end with its output.
test("a command whose call's limit kills it is not moved", async () => {
  const { moveToBackground, commandInFront } = await import("./jobs.ts");
  const { runShell } = await import("./shell.ts");
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "kill-move-"));
  const ctx: any = { sessionId: "kill-move", cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
  const call = runShell(ctx, { command: "sleep 1; echo FINISHED", cwd: root, timeoutMs: 60_000, onTimeout: "kill" });
  let moved = false;
  for (let i = 0; i < 20; i++) { await Bun.sleep(25); moved ||= moveToBackground("kill-move", {}, "steer") || moveToBackground("kill-move"); }
  expect(moved).toBe(false);
  expect(commandInFront("kill-move")).toBeUndefined();
  const r: any = await call;
  expect(r.state).toBe("done");
  expect(r.exitCode).toBe(0);
  expect(r.output).toContain("FINISHED");
  rmSync(root, { recursive: true, force: true });
});

// A command put in front after an owner's steer has already waited its mark goes behind as it starts.
test("a command started while the owner's steer is due goes behind at once", async () => {
  const { steerWaiting, stopJob, jobsOf } = await import("./jobs.ts");
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "steer-due-"));
  const ctx: any = { sessionId: "steer-due", cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
  const bash = claudeTools.find((t) => t.name === "Bash")!;
  steerWaiting.set("steer-due", { at: Date.now() - 1, still: () => true });
  const t0 = Date.now();
  const r = await bash.run({ command: "sleep 30" }, ctx);
  steerWaiting.delete("steer-due");
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(String(r.content)).toStartWith("The owner wrote to you while the command ran, so it was moved to the background");
  for (const j of jobsOf("steer-due")) await stopJob(j, "test over");
  rmSync(root, { recursive: true, force: true });
});

const FAMILIES = [
  { tool: claudeTools.find((t) => t.name === "Bash")!, cap: 10_000 },
  { tool: geminiTools.find((t) => t.name === "run_shell_command")!, cap: 30_000 },
  { tool: grokTools.find((t) => t.name === "run_terminal_command")!, cap: 20_000 },
];
const LONG = [...Array.from({ length: 3000 }, (_, i) => `ok ${i} a passing test`), "FAIL the one in the middle", ...Array.from({ length: 3000 }, (_, i) => `ok ${3000 + i} a passing test`)].join("\n");

// The model of a failed command searches the log instead of running it again: the result names it, and its lines.
test("a failed command's cut output names its log, whole on disk", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "cut-fail-"));
  writeFileSync(join(root, "out.txt"), LONG);
  for (const { tool, cap } of FAMILIES) {
    const ctx: any = { sessionId: `cut-${tool.name}`, cwd: root, spillDir: join(root, "spill dir"), signal: new AbortController().signal, seen: new Map(), inline: { cap: 10_000, head: 0.25 } };
    // A long command (a script in a heredoc) counts to the result's size: the engine must not cut it again.
    const r = await tool.run({ command: `cat out.txt; : '${"x".repeat(9000)}'; exit 1` }, ctx);
    const text = String(r.content);
    expect(r.is_error, tool.name).toBe(true);
    expect(text, tool.name).toMatch(/\n\n\[\.\.\. \d+ chars cut; full output \(6001 lines\) saved to [^\n]+\.log; search it before running the command again \.\.\.\]\n\n/);
    expect(text.length, tool.name).toBeLessThan(cap + 1000);
    expect(await capResult(text, OUTPUT_CAP, join(root, "again"), tool.name)).toBe(text);
    expect(readFileSync(savedAt(text)!, "utf8")).toBe(LONG);
  }
  // Output that fits stays as it was.
  const short = await FAMILIES[0]!.tool.run({ command: "echo no; exit 3" }, { sessionId: "cut-short", cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() } as any);
  expect(short.content).toBe("Exit code 3\nno");
  rmSync(root, { recursive: true, force: true });
});

// Cut by the tool and again by the engine, the file named as the full output held the cut text.
test("a long success is cut once, and the file it names holds all of it", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "cut-ok-"));
  writeFileSync(join(root, "out.txt"), LONG);
  for (const { tool, cap } of FAMILIES.slice(1)) {
    const ctx: any = { sessionId: `ok-${tool.name}`, cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
    const sized = { cap: 10_000, head: 0.25 };
    const r = await tool.run({ command: "cat out.txt" }, { ...ctx, inline: sized });
    const held = await capResult(String(r.content), OUTPUT_CAP, ctx.spillDir, tool.name, sized) as string;
    expect(held.length, tool.name).toBeLessThan(11_000);
    expect(readFileSync(savedAt(held)!, "utf8"), tool.name).toContain(LONG);
    // On another machine the engine sizes nothing: the tool cuts, and names its log.
    const far = String((await tool.run({ command: "cat out.txt" }, ctx)).content);
    expect(far.length, tool.name).toBeLessThan(cap + 1000);
    expect(readFileSync(savedAt(far)!, "utf8")).toBe(LONG);
    expect(far).not.toContain("search it before");
  }
  rmSync(root, { recursive: true, force: true });
});

test("a cut names what it can count, and no log that is not there", async () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? ".", "cut-count-"));
  const ctx: any = { sessionId: "cut-count", cwd: root, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() };
  // Past what one read takes, only the log's ends are here: bytes, not the lines of the ends.
  const big = String((await FAMILIES[0]!.tool.run({ command: "head -c 2000000 /dev/zero | tr '\\0' 'a'; exit 1" }, ctx)).content);
  expect(big).toContain("[... 1990500 bytes cut; full output (2000000 bytes) saved to ");
  // The wait for a slot is the harness's line, not one of the log's.
  const log = join(root, "b1.log"), said = "[Waited 5s for a heavy-command slot (1 ahead when it asked); the command's own time starts after that.]\n";
  writeFileSync(log, LONG);
  const run: any = { state: "done", output: said + LONG, lead: said.length, exitCode: 1, job: { log, taken: LONG.length, readOff: LONG.length } };
  expect(shellOutput(ctx, run, 10_000, true)).toStartWith(`${said}ok 0 `);
  expect(shellOutput(ctx, run, 10_000, true)).toContain("full output (6001 lines) saved to ");
  rmSync(log);
  expect(shellOutput(ctx, run, 10_000, true)).toMatch(/\n\n\[\.\.\. \d+ characters cut \.\.\.\]\n\n/);
  rmSync(root, { recursive: true, force: true });
});

test("a session moved to another folder runs its next command there", async () => {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "shell-moved-")));
  const a = join(root, "repo"), b = join(root, "worktree");
  for (const d of [join(a, "sub"), b]) mkdirSync(d, { recursive: true });
  const bash = claudeTools.find((t) => t.name === "Bash")!;
  const run = async (cwd: string, command: string) => String((await bash.run({ command }, { sessionId: "moved", cwd, spillDir: join(root, "spill"), signal: new AbortController().signal, seen: new Map() } as any)).content);
  for (const first of ["cd sub", "cd /"]) {
    await run(a, first);
    expect(await run(b, "pwd")).toBe(b);
  }
  // Moved to a folder that holds the one its shell was in.
  await run(a, "cd sub");
  expect(await run(root, "pwd")).toBe(root);
  rmSync(root, { recursive: true, force: true });
});
