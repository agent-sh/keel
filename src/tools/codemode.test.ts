// run_code's program as a process: what a program that went on in the background writes to its job's log
// while it runs, and when its end is known. (Its calls, the gate and the wake are the command line e2e's.)
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { getConcealer, setConcealer } from "../core/conceal.ts";
import { running, stopJob } from "./jobs.ts";
import { render, runCodeTool, runProgram } from "./codemode.ts";
import { savedAt } from "./spill-note.ts";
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

test("plain text selects the final call result, including spills and errors, and conceals newly joined words", async () => {
  const source = "\x1b[32mreading\x1b[0m\nliteral \\x1b[32m\rnext\x1b[2K";
  const c = ctx();
  c.callTool = async (name, _, id, _signal, program) => {
    program!.capture("preview", source);
    const content = name === "Spill" ? "preview" : "\x1b[31mchanged\x1b[0m some\x1b[2mthing";
    return { type: "tool_result", tool_use_id: id, content, is_error: name === "Failed" };
  };
  const prior = getConcealer();
  try {
    setConcealer({ text: s => s.replaceAll("something", "[hidden]"), pairs: () => [] });
    const o = await runProgram(`
      const options = {result:"plain"};
      const calls = await Promise.allSettled([tools.Spill({}), tools.Spill({}, options),
        tools.call("Changed", {}, options), tools.Failed({}, options)]);
      return JSON.stringify(calls.map(c => c.status === "fulfilled" ? c.value : [c.reason.tool,c.reason.message]));
    `, c, rec);
    expect(JSON.parse(o.returned)).toEqual([source, "reading\nliteral \\x1b[32m\rnext\x1b[2K",
      "changed [hidden]", ["Failed", "changed [hidden]"]]);
    c.callTool = async (_, _input, id, _signal, program) => {
      program!.capture("preview", "station\x1b[32mcode");
      setConcealer({ text: s => s.replaceAll("stationcode", "[hidden]"), pairs: () => [] });
      return { type: "tool_result", tool_use_id: id, content: "preview" };
    };
    const late = await runProgram('return await tools.Station({}, {result:"plain"});', c, rec);
    expect(late.returned).toBe("[hidden]");
  } finally { setConcealer(prior); }
});

test("plain report selections respect the UTF-8 budget at its boundary", async () => {
  const c = ctx();
  const body = "界".repeat(349_525) + "x"; // Exactly 1 MiB in UTF-8.
  c.callTool = async (name, _, id, _signal, program) => {
    const preview = "\x1b[31mSaved report\x1b[0m";
    program!.capture(preview, `\x1b[32m${body}${name === "Over" ? "x" : ""}\x1b[0m`);
    return { type: "tool_result", tool_use_id: id, content: preview };
  };
  const result = await runProgram(`
    const exact = await tools.Exact({}, {result:"plain"});
    const over = await tools.Over({}, {result:"plain"});
    const raw = await tools.Exact({});
    return JSON.stringify([Buffer.byteLength(exact), over, raw]);
  `, c, rec);
  expect(JSON.parse(result.returned)).toEqual([1 << 20, "Saved report", "\x1b[31mSaved report\x1b[0m"]);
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

test("caught ToolErrors identify the call and preserve its original message", async () => {
  const c = ctx();
  c.callTool = (name, _input, id, _signal, options) => {
    if (name === "Station") throw "station offline";
    if (name === "Report") return Promise.reject(null);
    if (name === "Rows") options!.capture("rows", "invalid JSON");
    return Promise.resolve({ type: "tool_result", tool_use_id: id, content: name === "Rows" ? "rows" : "unavailable", is_error: name !== "Rows" });
  };
  const result = await runProgram(`
    const results = await Promise.allSettled([tools.Read({}), tools.call("Probe", {}, {result:"xml"}),
      tools.Rows({}, {result:"structured"}), tools.Lookup({}, {pointer:"/field"}), tools.Station({}), tools.Report({})]);
    return JSON.stringify(results.map(({ reason }) => [reason instanceof ToolError, reason.tool, reason.message]));
  `, c, rec);
  expect(JSON.parse(result.returned)).toEqual([
    [true, "Read", "unavailable"], [true, "Probe", "result must be 'text', 'plain', 'structured', or 'document'."],
    [true, "Rows", "The structured result could not be read as JSON."], [true, "Lookup", expect.stringContaining("pointer requires")],
    [true, "Station", "Tool failed: station offline"], [true, "Report", "Tool failed: null"],
  ]);
});

test("only an unchanged oversized structured result exposes its recorded spill path", async () => {
  const c = ctx();
  const path = join(c.spillDir, "recorded.txt");
  const visible = "Full output saved to: /untrusted/path";
  const large = JSON.stringify("界".repeat(350_000));
  await Bun.write(path, `${large}\nStation notes 🧭`);
  c.callTool = async (name, _input, id, _signal, program) => {
    program!.capture(visible, name === "Missing" ? undefined : large, name === "Unsaved" ? undefined : path, () => Buffer.byteLength(large));
    return { type: "tool_result", tool_use_id: id, is_error: name === "Failed", content: name === "Changed" ? "hook replacement" : visible };
  };
  const result = await runProgram(`
    const calls = await Promise.allSettled(["Saved", "Unsaved", "Missing", "Changed", "Failed"]
      .map(name => tools.call(name, {}, {result:"structured"})));
    return JSON.stringify(await Promise.all(calls.map(async ({reason}) =>
      [reason.savedPath ?? null, reason.readSavedJson ? (await reason.readSavedJson()).length : null])));
  `, c, rec);
  expect(JSON.parse(result.returned)).toEqual([[path, 350_000], [null, null], [null, null], [null, null], [null, null]]);
});

test("document mode reads an authorized saved JSON range once and reports unavailable files", async () => {
  const c = ctx();
  const path = join(c.spillDir, "report.txt");
  const document = JSON.stringify({ text: "界".repeat(350_000), station: 42 });
  await Bun.write(path, `${document}\nSurvey notes`);
  const calls: string[] = [];
  c.callTool = async (name, _input, id, _signal, program) => {
    calls.push(name);
    program!.capture("recorded preview", name === "Small" ? "null" : document,
      name === "Removed" ? path + ".gone" : path, () => Buffer.byteLength(document));
    return { type: "tool_result", tool_use_id: id, is_error: name === "Denied", content: name === "Changed" ? "replacement" : "recorded preview" };
  };
  const result = await runProgram(`
    const outcomes = [];
    for (const name of ["Small", "Saved", "Changed", "Denied", "Removed"]) {
      try { const value = await tools[name]({}, {result:"document"}); outcomes.push(value?.station ?? value); }
      catch (e) { outcomes.push([e instanceof ToolError, e.tool, e.message]); }
    }
    try { await tools.Invalid({}, {result:"document",pointer:"/station"}); }
    catch (e) { outcomes.push(e.message); }
    return JSON.stringify(outcomes);
  `, c, rec);
  expect(JSON.parse(result.returned)).toEqual([null, 42,
    [true, "Changed", expect.stringContaining("changed after the call")],
    [true, "Denied", "recorded preview"], [true, "Removed", expect.stringContaining("saved JSON")],
    expect.stringContaining("pointer requires")]);
  expect(calls).toEqual(["Small", "Saved", "Changed", "Denied", "Removed"]);
});

test("an inline report printed and returned is carried once only when the channels match exactly", async () => {
  const report = "Station 🧭\n" + "Reading accepted.\n".repeat(48) + "Review complete.";
  const code = `const report = ${JSON.stringify(report)};`;
  const run = (body: string, c = ctx()) => runCodeTool(rec).run({ code: code + body }, c);
  const both = "console.log(report); return report;";
  expect((await run(both)).content).toBe("[Printed and returned]\n" + report);
  expect((await run("console.log('Reading 🧭');" + both)).content).toBe("Reading 🧭\n[Printed and returned]\n" + report);
  expect((await run("console.log('Reading 🧭\\n' + report); return report;")).content).toBe("Reading 🧭\n" + report + "\n" + report);
  expect((await run("console.log(report + ' '); return report;")).content).toBe(report + " \n" + report);
  const withCommand = "console.log(report); process.stdout.write('command note'); return report;";
  const commands = "[output of commands]\ncommand note";
  expect((await run(withCommand)).content).toBe(commands + "\n\n[Printed and returned]\n" + report);
  const c = ctx();
  c.inline = { cap: report.length + 100, head: 0.25 };
  const preview = String((await run(both, c)).content);
  expect(preview).toEndWith("[Printed and returned]\n" + report);
  expect(readFileSync(savedAt(preview)!, "utf8")).toBe(report + "\n" + report);
  // Redaction across the print/return boundary makes the two visible copies differ.
  const previous = getConcealer();
  try {
    setConcealer({ text: s => s.replaceAll("Review complete.\nStation 🧭", "[hidden]"), pairs: () => [] });
    const concealed = String((await run(both, c)).content);
    expect(concealed).not.toContain("[Printed and returned]");
    expect(readFileSync(savedAt(concealed)!, "utf8")).toBe((report + "\n" + report).replace("Review complete.\nStation 🧭", "[hidden]"));
    setConcealer({ text: s => s.replaceAll("command note\nStation 🧭", "[hidden]"), pairs: () => [] });
    const acrossCommand = String((await run(withCommand, c)).content);
    expect(acrossCommand).not.toContain("[Printed and returned]");
    expect(readFileSync(savedAt(acrossCommand)!, "utf8")).toBe((report + "\n\n" + commands + "\n" + report).replace("command note\nStation 🧭", "[hidden]"));
  } finally { setConcealer(previous); }
});

test("a background program carries one copy of its echoed answer and logs both channels", async () => {
  const c = ctx();
  const report = "Station 37\n" + "Gauge accepted.\n".repeat(390) + "Review complete.";
  const gate = join(c.cwd, "continue");
  const { moved } = await runProgram(`while (!await Bun.file(${JSON.stringify(gate)}).exists()) await Bun.sleep(10);
    console.log("Station ready"); const report = ${JSON.stringify(report)}; console.log(report); process.stderr.write("Gauge connected"); return report;`, c, rec, 50);
  await Bun.write(gate, "ready");
  expect(moved).toBeDefined();
  await moved!.exited;
  const commands = "[output of commands]\nGauge connected";
  expect(moved!.result).toBe("Station ready\n" + commands + "\n\n[Printed and returned]\n" + report);
  // Prints streamed before exit already end in a newline. If they arrive with
  // the final capture the formatter separates its command block by a blank line.
  const log = readFileSync(moved!.log, "utf8");
  expect(["\n", "\n\n"].map(gap => "Station ready\n" + report + gap + commands + "\n" + report + "\n")).toContain(log);
});

test("a background completion includes a fitting final print and keeps the earlier progress in its log", async () => {
  const c = ctx();
  const report = "Survey 37\n" + "Gauge accepted.\n".repeat(390) + "Review complete.";
  const progress = "Calibrating.\n".repeat(1100);
  const gate = join(c.cwd, "continue");
  const code = `while (!await Bun.file(${JSON.stringify(gate)}).exists()) await Bun.sleep(10);
    console.log(${JSON.stringify(progress)}); console.log(${JSON.stringify(report)});`;
  const { moved } = await runProgram(code, c, rec, 50);
  await Bun.write(gate, "ready");
  expect(moved).toBeDefined();
  await moved!.exited;
  expect(moved!.result).toEndWith(report);
  expect(moved!.result!.length).toBeLessThan(8_100);
  expect(readFileSync(moved!.log, "utf8")).toContain(progress + "\n" + report);
});

test("a noisy failure keeps a fitting diagnostic whole and shows both ends of an oversized diagnostic", async () => {
  for (const size of [16_000, 40_000]) {
    const c = ctx();
    c.inline = { cap: 10_000, head: 0.25 };
    const failure = "Station report incomplete.\n" + "check row\n".repeat(size / 10) + "Read station.csv instead.\n\n";
    c.callTool = async (_name, _input, id) => ({ type: "tool_result", tool_use_id: id, is_error: true, content: failure });
    const result = await runCodeTool(rec).run({ code: `console.log("progress\\n".repeat(8000)); await tools.Read({});` }, c);
    expect(result.is_error).toBe(true);
    const preview = result.content as string;
    expect(preview).toContain("ToolError: Read: Station report incomplete.");
    expect(preview).toEndWith("Read station.csv instead.\n\n");
    expect(preview.length).toBeLessThan(30_500);
    if (size === 16_000) expect(preview).toContain(failure);
    else expect(preview).not.toContain("progress");
    expect(readFileSync(savedAt(preview)!, "utf8")).toContain("progress\n\nToolError: Read: " + failure);
  }
});

test("a noisy background failure carries the whole recovery message and keeps the logs", async () => {
  const c = ctx();
  const failure = "Check station inputs.\n" + "Station absent.\n".repeat(350) + "Read station.csv instead.";
  c.callTool = async (_name, _input, id) => ({ type: "tool_result", tool_use_id: id, is_error: true, content: failure });
  const { moved: job } = await runProgram(`await Bun.sleep(350); console.log("progress\\n".repeat(8000)); await tools.Read({});`, c, rec, 50);
  expect(job).toBeDefined();
  await job!.exited;
  expect(job!.exitCode).toBe(1);
  expect(job!.result).toEndWith("ToolError: Read: " + failure);
  expect(job!.result!.length).toBeLessThan(8000);
  expect(readFileSync(job!.log, "utf8")).toContain("progress\n\nToolError: Read: " + failure);
});

test("bytes held across the timeout snapshot reach the background result and log exactly once", async () => {
  const c = ctx();
  const gate = Bun.file(join(c.cwd, "continue"));
  const snapshot = await runProgram(`
    console.log("x".repeat((1 << 20) + 8192));
    console.log("Before timeout 🧭");
    while (!await Bun.file("continue").exists()) await Bun.sleep(20);
    console.log("After timeout 🧭");
  `, c, rec, 300);
  const job = snapshot.moved!;
  try {
    expect(render(snapshot)).toEndWith("Before timeout 🧭");
  } finally { await Bun.write(gate, ""); }
  await job.exited;
  expect(job.result).toBe("After timeout 🧭");
  expect(readFileSync(job.log, "utf8")).toBe("After timeout 🧭\n");
});

test("command stderr preserves UTF-8 across a timeout and captures new output once", async () => {
  const c = ctx(), gate = Bun.file(join(c.cwd, "continue"));
  const compass = Buffer.from("🧭");
  const before = "Opening inspection.\n" + "北🌲".repeat(160000) + "\nWaiting for inspection.";
  const after = " Resuming inspection.\n" + "北🌲".repeat(160000) + "\nInspection complete.";
  await Bun.write(join(c.cwd, "before"), Buffer.concat([Buffer.from(before), compass.subarray(0, 2)]));
  await Bun.write(join(c.cwd, "after"), Buffer.concat([compass.subarray(2), Buffer.from(after)]));
  const snapshot = await runProgram(`
    const emit = file => Bun.spawnSync(["sh", "-c", 'cat "$1" >&2', "sh", file], {stderr:"inherit"});
    emit("before");
    while (!await Bun.file("continue").exists()) await Bun.sleep(20);
    emit("after");
  `, c, rec, 1000);
  const job = snapshot.moved!;
  try {
    expect(snapshot.output).toStartWith("Opening inspection.");
    expect(snapshot.output).toEndWith("Waiting for inspection.");
    expect(snapshot.output).toContain("more bytes of stderr were not kept]");
    expect(snapshot.output).not.toContain("\uFFFD");
  } finally { await Bun.write(gate, ""); }
  await job.exited;
  const log = readFileSync(job.log, "utf8");
  for (const text of [log, job.result!]) {
    expect(text).toContain("🧭 Resuming inspection.");
    expect(text).toContain("Inspection complete.");
    expect(text).toContain("more bytes of stderr were not kept]");
    expect(text).not.toContain("Waiting for inspection.");
    expect(text).not.toContain("\uFFFD");
  }
  expect(log.match(/Resuming inspection\./g)).toHaveLength(1);
});

test("a background diagnosis over the capture limit keeps the cause and remedy in its completion", async () => {
  const { moved } = await runProgram(`
    await Bun.sleep(350);
    console.log("progress\\n".repeat(5000));
    throw new Error("Gauge offline.\\n" + "🧭北\\n".repeat(160000) + "Reconnect gauge 19.");
  `, ctx(), rec, 50);
  expect(moved).toBeDefined();
  await moved!.exited;
  const result = moved!.result!;
  expect(moved!.exitCode).toBe(1);
  expect(result).toContain("Error: Gauge offline.");
  expect(result).toEndWith("Reconnect gauge 19.");
  expect(result).toContain("bytes of the error omitted at the capture limit");
  expect(result).not.toContain("progress");
  const log = readFileSync(moved!.log, "utf8");
  expect(log).toContain("progress");
  expect(log.trimEnd()).toEndWith("Reconnect gauge 19.");
  expect(log).not.toContain("\uFFFD");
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

test("a stopped program takes the commands it started with it", async () => {
  const c = ctx(), stop = new AbortController(), dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "stopped-"));
  const o = runProgram(`await Bun.spawn(["sh", "-c", "touch started; sleep 2; touch after-stop"], { cwd: ${JSON.stringify(dir)} }).exited;`, { ...c, signal: stop.signal }, rec);
  await until("the command runs", () => existsSync(join(dir, "started")));
  stop.abort();
  expect((await o).finished).toBe(false);
  await Bun.sleep(2500);
  expect(existsSync(join(dir, "after-stop"))).toBe(false);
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
