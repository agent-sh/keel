// run_code's program as a process: what a program that went on in the background writes to its job's log
// while it runs, and when its end is known. (Its calls, the gate and the wake are the command line e2e's.)
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { running, stopJob } from "./jobs.ts";
import { runProgram } from "./codemode.ts";
import type { ToolContext } from "./types.ts";

const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? ".", "codemode-")));
const ctx = (): ToolContext => {
  const dir = mkdtempSync(join(root, "c-"));
  mkdirSync(join(dir, "spill"), { recursive: true });
  return { sessionId: "s-code", cwd: dir, signal: new AbortController().signal, spillDir: join(dir, "spill"), callId: "call-1", seen: new Map() } as ToolContext;
};
const rec = { start() {}, end() {} };
const until = async (what: string, f: () => boolean, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (f()) return;
  throw new Error(`timed out: ${what}`);
};

test("a program respects a changed result, a failure, and the spill limit in UTF-8 bytes", async () => {
  const c = ctx();
  c.callTool = async (name, _input, id, _signal, program) => {
    program!.capture("visible preview", name === "Oversize" ? "界".repeat(350_000) : "original rows");
    return { type: "tool_result", tool_use_id: id, content: name === "Changed" ? "hook replacement" : "visible preview", is_error: name === "Failed" };
  };
  const o = await runProgram(`
    const calls = await Promise.allSettled([tools.Changed({}), tools.Failed({}), tools.Oversize({})]);
    return calls.map(c => c.status === "fulfilled" ? c.value : c.reason.name + ": " + c.reason.message).join("\\n");
  `, c, rec);
  expect(o.returned).toBe("hook replacement\nToolError: visible preview\nvisible preview");
});

test("structured calls distinguish empty, missing, changed, failed and oversized results", async () => {
  const c = ctx();
  const names: string[] = [];
  c.callTool = async (name, _input, id, _signal, program) => {
    names.push(name);
    expect(program!.format).toBe("structured");
    if (name !== "Missing") program!.capture("visible", name === "Large" ? JSON.stringify("界".repeat(350_000)) : name === "MissingField" ? undefined : "null");
    return { type: "tool_result", tool_use_id: id, content: name === "Changed" ? "hook replacement" : name === "Failed" ? "permission denied" : "visible", is_error: name === "Failed" };
  };
  const o = await runProgram(`
    const read = name => tools.call(name, {}, {result:"structured"});
    const all = await Promise.allSettled(["Empty", "Missing", "Changed", "Failed", "Large"].map(read)
      .concat(tools.call("Unused", {}, {result:"xml"}), tools.MissingField({}, {result:"structured", pointer:"/reading"}),
        tools.Unused({}, {pointer:"/reading"}), tools.Unused({}, {result:"structured", pointer:"reading"}),
        tools.Unused({}, {result:"structured", pointer:"/bad~escape"})));
    return JSON.stringify(all.map(r => r.status === "fulfilled" ? r.value : r.reason.name + ": " + r.reason.message));
  `, c, rec);
  expect(JSON.parse(o.returned)).toEqual([
    null, expect.stringMatching(/^ToolError: .*no accessible structured/), expect.stringMatching(/^ToolError: .*changed/),
    "ToolError: permission denied", expect.stringMatching(/^ToolError: .*exceeds 1 MiB/), expect.stringMatching(/^ToolError: result must be/),
    expect.stringMatching(/^ToolError: No accessible value/), ...Array(3).fill(expect.stringMatching(/^ToolError: pointer requires/)),
  ]);
  expect(names).toEqual(["Empty", "Missing", "Changed", "Failed", "Large", "MissingField"]);
});

test("a program that went on in the background writes what it prints to the job's log as it prints", async () => {
  const o = await runProgram(`
    console.log("first");
    await Bun.sleep(1200);
    console.log("second");
    await Bun.sleep(1500);
    console.log("third", ".".repeat(1 << 20));
    return "RETURNED";
  `, ctx(), rec, 400);
  const job = o.moved!;
  expect(o.printed).toContain("first");
  const log = () => readFileSync(job.log, "utf8");
  // Live: the second line is in the log while the program still runs, and nothing the call returned is written again.
  await until("the second line in the log", () => log().includes("second"));
  expect(running(job)).toBe(true);
  expect(log()).not.toContain("first");
  expect(log()).not.toContain("third");
  await job.exited;
  // The end adds only what had not been written: each line once, in order.
  const text = log();
  expect(text.match(/second/g)).toHaveLength(1);
  expect(text.indexOf("second")).toBeLessThan(text.indexOf("third"));
  expect(text.match(/RETURNED/g)).toHaveLength(1);
  expect(text).toContain("more bytes of printed output were not kept");
  expect(text).not.toContain("first");
  // The completion carries the return and short excerpts, including where the capture reached its limit.
  expect(job.result).toContain("second");
  expect(job.result).toContain("RETURNED");
  expect(job.result).toContain("more bytes of printed output were not kept");
  expect(job.result!.length).toBeLessThan(2200);
}, 20_000);

test("a program that has exited is ended even when a child it left holds its output open", async () => {
  const started = Date.now();
  const o = await runProgram(`Bun.spawn(["sleep", "10"], { stdout: "inherit", stderr: "inherit" }); console.log("left a child"); return "done";`, ctx(), rec);
  expect(o.finished).toBe(true);
  expect(o.printed).toContain("left a child");
  expect(Date.now() - started).toBeLessThan(5000);
}, 20_000);

// What the daemon does on its loop for a program's call (storing it, sending its result back) is a timed
// section: a stall it makes is named by it, not "outside anything it times".
test("storing a program's call and sending its result are timed sections a stall names", async () => {
  const { StallMonitor } = await import("../admin/stall.ts");
  // (Named as what held the loop, or as the section it was in when the process was not on a processor for most of it.)
  const stalls: { during?: { label: string }; within?: { label: string } }[] = [];
  const m = new StallMonitor({ report: (s) => void stalls.push(s), note: (s) => void stalls.push(s), turns: () => [], thresholdMs: 100 });
  m.start();
  m.stop();
  const c = { ...ctx(), callTool: async () => { m.tick(); return { type: "tool_result" as const, tool_use_id: "x", content: "fine" }; } } as ToolContext;
  let spun = false;
  const slow = { start() {}, end() { if (spun) return; spun = true; const until = performance.now() + 400; while (performance.now() < until) {} } };
  const o = await runProgram(`return await tools.Probe({});`, c, slow);
  expect(o.finished).toBe(true);
  m.tick();
  expect(stalls.map((s) => s.during?.label ?? s.within?.label)).toContain("run_code: storing a call's result (Probe)");
}, 20_000);
