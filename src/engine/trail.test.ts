// The artifact trail is made from the events alone: each file's last state,
// each command's exit code, branches and commits, the identifiers that recur;
// carried through compactions and held to its bound. The probe counts what a
// compaction kept by rule.
import { expect, test } from "bun:test";
import { anchorsOf, KEPT_LOW, keptTotals, probeOf, TRAIL_BYTES, trailOf, trailText, workOf } from "./trail.ts";

let seq = 0;
const ev = (kind: string, data: any) => ({ id: `e${++seq}`, session_id: "s", seq, ts: seq, kind, data }) as any;
const round = (name: string, input: any, content: string, is_error = false) => {
  const id = `c${++seq}`;
  return [ev("assistant", { blocks: [{ type: "tool_use", id, name, input }], stop: "tool_use" }), ev("tool_result", { results: [{ type: "tool_result", tool_use_id: id, content, is_error }] })];
};

const span = [
  ev("user", { text: "Fix the export in src/export.ts and keep MAX_ROWS as it is." }),
  ...round("Read", { file_path: "/w/src/export.ts" }, "1\tconst MAX_ROWS = 10;"),
  ...round("Write", { file_path: "/w/src/new.ts" }, "File created successfully at: /w/src/new.ts"),
  ...round("Edit", { file_path: "/w/src/export.ts" }, "The file /w/src/export.ts has been updated successfully."),
  ...round("Edit", { file_path: "/w/src/export.ts" }, "The file /w/src/export.ts has been updated successfully."),
  ...round("Edit", { file_path: "/w/src/broken.ts" }, "old_string not found", true),
  ...round("apply_patch", { input: "*** Begin Patch\n*** Add File: docs/notes.md\n+x\n*** Delete File: docs/old.md\n*** End Patch" }, "Done"),
  ...round("Bash", { command: "git checkout -b fix-export && rm /w/tmp/scratch.txt" }, "Switched to a new branch 'fix-export'"),
  ...round("Bash", { command: "bun test src/export.test.ts" }, "Exit code 1\n1 fail in src/export.test.ts (MAX_ROWS)", true),
  ...round("Bash", { command: "bun test src/export.test.ts" }, "3 pass"),
  ...round("Bash", { command: "git commit -am 'Fix the export'" }, "[fix-export 1a2b3c4d] Fix the export\n 2 files changed"),
  ...round("WebFetch", { url: "https://example.com" }, "MAX_ROWS"),
  ev("assistant", { blocks: [{ type: "text", text: "MAX_ROWS stays; src/export.ts is fixed in 1a2b3c4d." }], stop: "end_turn" }),
];

test("the trail holds each file's last state, the commands with their exit codes, branches and commits", () => {
  const t = trailOf(span);
  const f = Object.fromEntries(t.files.map((x) => [x.path, x]));
  expect(f["/w/src/new.ts"]).toEqual({ path: "/w/src/new.ts", created: true });
  expect(f["/w/src/export.ts"]).toEqual({ path: "/w/src/export.ts", reads: 1, edits: 2 });
  expect(f["/w/src/broken.ts"]).toBeUndefined(); // the edit failed
  expect(f["docs/notes.md"]!.created).toBe(true);
  expect(f["docs/old.md"]!.deleted).toBe(true);
  expect(f["/w/tmp/scratch.txt"]!.deleted).toBe(true);
  expect(t.commands).toEqual([
    { cmd: "git checkout -b fix-export && rm /w/tmp/scratch.txt", exit: 0, runs: 1 },
    { cmd: "bun test src/export.test.ts", exit: 0, runs: 2 },
    { cmd: "git commit -am 'Fix the export'", exit: 0, runs: 1 },
  ]);
  expect(t.branches).toEqual(["fix-export"]);
  expect(t.commits).toEqual([{ sha: "1a2b3c4d", branch: "fix-export", subject: "Fix the export" }]);
  expect(t.ids).toContain("MAX_ROWS");
  const text = trailText(t, "");
  expect(text).toContain("- /w/src/export.ts (edited 2 times)");
  expect(text).toContain("- docs/old.md (deleted)");
  expect(text).toContain("- bun test src/export.test.ts -> 0 (2 runs)");
  expect(text).toContain("- 1a2b3c4d Fix the export (fix-export)");
  // What the summary names already is not repeated.
  expect(text).toMatch(/nothing above names:.*MAX_ROWS/);
  expect(trailText(t, "MAX_ROWS")).not.toMatch(/nothing above names:.*MAX_ROWS/);
  // Carried through the next compaction: the earlier span's files stay, the new span's come first.
  const next = trailOf(round("Edit", { file_path: "/w/src/new.ts" }, "The file /w/src/new.ts has been updated successfully."), t);
  expect(next.files.find((x) => x.path === "/w/src/new.ts")).toEqual({ path: "/w/src/new.ts", created: true, edits: 1 });
  expect(next.files.at(-1)!.path).toBe("/w/src/new.ts");
  expect(trailText(next, "")).toMatch(/Files written \(newest first\):\n- \/w\/src\/new\.ts \(created, edited\)/);
});

test("the trail's text holds to its bound and counts what it left out", () => {
  const many = Array.from({ length: 400 }, (_, k) => round(k % 2 ? "Write" : "Bash", k % 2 ? { file_path: `/w/a/very/long/folder/name/file-${k}.ts` } : { command: `make target-${k} && echo ${"x".repeat(80)}` }, k % 2 ? "File created successfully" : "ok")).flat();
  const text = trailText(trailOf(many));
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(TRAIL_BYTES);
  expect(text).toMatch(/\(\d+ more entries past the trail's 5000-byte bound left out; the stored history keeps them\.\)/);
  // Both parts got room, newest first.
  expect(text).toContain("file-399.ts");
  expect(text).toContain("make target-398");
});

test("the probe counts the written files and recurring identifiers kept, and identifiers nothing supports", () => {
  const t = trailOf(span);
  const summary = "Fixed export.ts; MAX_ROWS kept. Next: PR #4512 and deadbeef99.";
  const text = trailText(t, summary);
  const p = probeOf(workOf(span, undefined, summary, ""), summary, "", text);
  expect(p.files).toBe(5); // new.ts, export.ts, notes.md, old.md, scratch.txt (the failed edit is not one)
  expect(p.files_summary).toBe(1); // export.ts, by its name
  expect(p.files_kept).toBe(5);
  expect(p.anchors).toBeGreaterThan(0);
  expect(p.anchors_kept).toBe(p.anchors);
  expect(p.anchors_summary).toBeLessThan(p.anchors);
  expect(p.unsupported_ids).toEqual(["#4512", "deadbeef99"]);
  expect(p.trail_bytes).toBe(Buffer.byteLength(text));
});

test("a range's compactions: median shares kept, and the sessions under the bar named", () => {
  const p = (files: number, files_kept: number, anchors: number, anchors_kept: number, unsupported = 0) => ({ files, files_kept, files_summary: 0, anchors, anchors_kept, anchors_summary: 0, ids: 0, unsupported, trail_bytes: 0 });
  const t = keptTotals([
    { session_id: "a", title: "Good", probe: p(10, 10, 100, 60) },
    { session_id: "a", title: "Good", probe: p(10, 9, 100, 40, 2) },
    { session_id: "b", title: "Thin", probe: p(20, 2, 200, 20) },
    { session_id: "c", probe: null }, // from before the probe
  ]);
  expect(t).toMatchObject({ measured: 3, threshold: KEPT_LOW, unsupported: 1, files_kept: 0.9, anchors_kept: 0.4, files_summary: 0, anchors_summary: 0 });
  expect(t.low).toEqual([{ session_id: "b", title: "Thin", compactions: 1, files_kept: 0.1, anchors_kept: 0.1 }]);
});

test("a batch's results are read in the order its calls were made, not the order they finished", () => {
  const calls = [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "make one" } }, { type: "tool_use", id: "b2", name: "Bash", input: { command: "make two" } }];
  const res = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "ok" });
  const a = trailOf([ev("assistant", { blocks: calls, stop: "tool_use" }), ev("tool_result", { results: [res("b2"), res("b1")] })]);
  const b = trailOf([ev("assistant", { blocks: calls, stop: "tool_use" }), ev("tool_result", { results: [res("b1"), res("b2")] })]);
  expect(a.commands.map((c) => c.cmd)).toEqual(["make one", "make two"]);
  expect(trailText(a)).toBe(trailText(b));
  // Results stored as two events, the later call's first.
  const c = trailOf([ev("assistant", { blocks: calls, stop: "tool_use" }), ev("tool_result", { results: [res("b2")] }), ev("tool_result", { results: [res("b1")] })]);
  expect(trailText(c)).toBe(trailText(b));
});

test("the trail follows moves, deleted folders, dropped branches, amends and hard resets", () => {
  const span = [
    ...round("Write", { file_path: "/w/a.ts" }, "File created successfully at: /w/a.ts"),
    ...round("Bash", { command: "mv /w/a.ts /w/b.ts" }, ""),
    ...round("Bash", { command: "git mv src/c.ts src/d.ts" }, ""),
    ...round("Bash", { command: "mv x.ts y.ts lib/" }, ""),
    ...round("Write", { file_path: "/w/build/out.js" }, "File created successfully at: /w/build/out.js"),
    ...round("Bash", { command: "rm -rf /w/build" }, ""),
    ...round("Bash", { command: "git checkout -b tmp" }, "Switched to a new branch 'tmp'"),
    ...round("Bash", { command: "git switch -c keep" }, "Switched to a new branch 'keep'"),
    ...round("Bash", { command: "git branch -D tmp" }, "Deleted branch tmp (was abc1234)."),
    ...round("Bash", { command: "git commit -m 'One'" }, "[keep 1111111a] One"),
    ...round("Bash", { command: "git commit -m 'Two'" }, "[keep 2222222b] Two"),
    ...round("Bash", { command: "git commit --amend -m 'Two again'" }, "[keep 3333333c] Two again"),
    ...round("Bash", { command: "git commit -m 'Three'" }, "[keep 4444444d] Three"),
    ...round("Bash", { command: "git reset --hard 3333333c" }, "HEAD is now at 3333333 Two again"),
  ];
  const t = trailOf(span);
  const f = Object.fromEntries(t.files.map((x) => [x.path, x]));
  expect(f["/w/a.ts"]).toMatchObject({ created: true, moved_to: "/w/b.ts" });
  expect(f["/w/b.ts"]).toMatchObject({ created: true });
  expect(f["src/c.ts"]!.moved_to).toBe("src/d.ts");
  expect(f["x.ts"]!.moved_to).toBe("lib/x.ts");
  expect(f["/w/build/out.js"]!.deleted).toBe(true);
  expect(t.branches).toEqual(["keep"]);
  expect(t.commits.map((c) => c.subject)).toEqual(["One", "Two again"]);
  // Carried on: a later span drops a branch, deletes a file and resets one commit back.
  const later = trailOf([
    ...round("Bash", { command: "git push origin --delete keep" }, ""),
    ...round("Bash", { command: "rm /w/b.ts" }, ""),
    ...round("Bash", { command: "git reset --hard HEAD~1" }, "HEAD is now at 1111111 One"),
  ], t);
  expect(later.branches).toEqual([]);
  expect(later.files.find((x) => x.path === "/w/b.ts")).toMatchObject({ created: true, deleted: true });
  expect(later.commits.map((c) => c.subject)).toEqual(["One"]);
});

test("a command killed or cut says it stopped, a long one is cut at a word, and placeholders and bare numbers are no identifiers", () => {
  const t = trailOf([
    ...round("Bash", { command: "make serve" }, "Command was killed at its 120s timeout\nlast line", true),
    ...round("Bash", { command: "bun test slow" }, "Interrupted by the user while this tool ran.", true),
    ...round("Bash", { command: "bun test never" }, "Interrupted by the user before this tool ran.", true),
    ...round("Bash", { command: `${"x".repeat(150)} [secret:1a2b3c4d] tail` }, "ok"),
  ]);
  expect(t.commands.map((c) => [c.cmd, c.stopped ?? false])).toEqual([
    ["make serve", true], ["bun test slow", true], [`${"x".repeat(150)} ...`, false],
  ]);
  expect(trailText(t)).toContain("- make serve -> stopped");
  expect([...anchorsOf("token [secret:1a2b3c4d] at 20261123 for deadbeef1 in MAX_ROWS")]).toEqual(["deadbeef1", "MAX_ROWS"]);
});

test("GPT command exits in the trail come from the shell header and the matching final poll", () => {
  const result = (status: string, output = "") => `Chunk ID: abc123\nWall time: 0.25 seconds\n${status}\nOutput:\n${output}`;
  const first = trailOf([
    ...round("exec_command", { cmd: "make docs" }, result("Process exited with code 0", "Exit code 91")),
    ...round("exec_command", { cmd: "make release" }, result("Process running with session ID 17", "Exit code 0")),
    ...round("exec_command", { cmd: "make lint" }, "Exit code: 3\nOutput:\nExit code 0"),
    ...round("exec_command", { cmd: "make check" }, "Chunk ID: 1\nProcess exited with code 12\nOutput:\nExit code 0"),
    ...round("write_stdin", { session_id: 17, chars: "" }, result("Process running with session ID 17", "Process exited with code 5")),
  ]);
  expect(first.commands.map(({ cmd, exit }) => [cmd, exit])).toEqual([["make docs", 0], ["make release", null], ["make lint", 3], ["make check", 12]]);
  expect(trailText(first)).not.toContain("session ID 17");
  const second = trailOf([
    ...round("write_stdin", { session_id: 18 }, result("Process exited with code 7")),
    ...round("write_stdin", { session_id: 17, chars: "y\n" }, "stdin is closed", true),
    ...round("write_stdin", { session_id: 17, chars: "" }, result("Process exited with code 23", "Exit code 0")),
    ...round("write_stdin", { session_id: 17 }, result("Process exited with code 99")),
  ], first);
  expect(second.commands).toEqual([
    { cmd: "make docs", exit: 0, runs: 1 }, { cmd: "make release", exit: 23, runs: 1 }, { cmd: "make lint", exit: 3, runs: 1 }, { cmd: "make check", exit: 12, runs: 1 },
  ]);
  expect(trailText(second)).toContain("- make release -> 23");
  expect(trailText(first)).toContain("- make release -> still running");
});

test("a late poll cannot replace the latest run of a repeated command or guess a legacy trail's terminal", () => {
  const first = trailOf([
    ...round("exec_command", { cmd: "make release" }, "Chunk ID: aa\nWall time: 1 second\nProcess running with session ID 11\nOutput:\n"),
    ...round("exec_command", { cmd: "make release" }, "Chunk ID: bb\nWall time: 1 second\nProcess running with session ID 22\nOutput:\n"),
    ...round("write_stdin", { session_id: 11 }, "Exit code: 4\nOutput:\n"),
  ]);
  expect(trailText(first)).toContain("- make release -> still running when last seen (2 runs)");
  const final = round("write_stdin", { session_id: 22 }, "Exit code: 31\nOutput:\n");
  expect(trailOf(final, first).commands).toEqual([{ cmd: "make release", exit: 31, runs: 2 }]);
  const legacy = { ...first, commands: [{ cmd: "make release", exit: null, runs: 2 }] };
  expect(trailOf(final, legacy).commands).toEqual(legacy.commands);
});

test("a long reply with no file extension does not keep rescanning the same text for paths", () => {
  const reply = `${"x".repeat(80_000)} ${"part/".repeat(10_000)}final`;
  expect([...anchorsOf(`${reply} './src/one.ts' or /src/two.ts or prefix//three/four.ts or #123/src/five.ts`)]).toEqual([
    "./src/one.ts", "src/two.ts", "three/four.ts", "#123", "src/five.ts",
  ]);
});

test("Grok file changes, foreground exits, and background task outcomes survive compaction", () => {
  const start = (cmd: string, task: string) => round("run_terminal_command", { command: cmd }, `Task ${task} is running. Output file: /log/${task}\nExit code 0`);
  const first = trailOf([
    ...round("write", { file_path: "index.ts" }, "File created successfully at: index.ts"),
    ...round("search_replace", { file_path: "new.ts", old_string: "" }, "Created /w/new.ts"),
    ...round("search_replace", { file_path: "index.ts" }, "The file index.ts has been updated successfully."),
    ...round("write", { file_path: "bad.ts" }, "File has not been read yet", true),
    ...round("run_terminal_command", { command: "make lint" }, "Exit code 19\nExit code 0", true),
    ...round("run_terminal_command", { command: "make killed" }, "Signal SIGTERM\nExit code 0", true),
    ...start("make build", "b1"), ...start("make docs", "b2"), ...start("make archive", "b3"),
  ]);
  expect(first.files).toEqual([{ path: "new.ts", created: true }, { path: "index.ts", created: true, edits: 1 }]);
  const before = trailText(first);
  expect(before).toContain("make lint -> 19");
  expect(before).toContain("make killed -> stopped");
  expect(before).toContain("make build -> still running");
  const second = trailOf([
    // Older single-task results: later lines may be anything the command printed.
    ...round("get_command_or_subagent_output", { task_ids: ["b1"] }, "Task b1: exit 27\nOutput file: /log/b1\n\nTask b2: exit 8\nOutput file: /log/b2"),
    ev("note", { jobs: ["b3"], task_ends: { b3: "unknown" }, text: "An earlier daemon did not record its exit." }),
  ], first);
  expect(trailText(second)).toContain("make build -> 27");
  expect(trailText(second)).toContain("make docs -> still running");
  expect(trailText(second)).toContain("make archive -> ended, exit code unknown");
  const list = round("get_command_or_subagent_output", {}, "Task b1: exit 27\nOutput file: /log/b1\n\nTask b2: signal SIGTERM\nOutput file: /log/b2");
  expect(trailText(trailOf(list, second))).toContain("make docs -> stopped");
  const wake = ev("user", { kind: "wake", parts: [{ kind: "harness", job: "b2", task_ends: { b2: 0 } }, { kind: "task" }] });
  expect(trailText(trailOf([wake], second))).toContain("make docs -> 0");
});
