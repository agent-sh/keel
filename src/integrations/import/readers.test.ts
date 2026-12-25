// What the readers take from a source file: the owner's words as written, a
// recorded short ending, damage they could not read, and a Rust Keel tree whose
// head is gone.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestText } from "./agy.ts";
import { ClaudeChain, claudeFound, readClaude } from "./claude.ts";
import { damageNotes, readLines } from "./files.ts";
import { readCodex } from "./codex.ts";
import { readKeel } from "./keel.ts";
import { toMessages } from "../../engine/turn.ts";
import type { StoredEvent } from "../../core/types.ts";

const dir = mkdtempSync(join(tmpdir(), "keel-import-"));

test("an Antigravity request keeps what it quotes; only outer metadata goes", () => {
  const meta = "<ADDITIONAL_METADATA>cursor</ADDITIONAL_METADATA>";
  expect(requestText(`<USER_REQUEST>Use \`</USER_REQUEST>\` as the closing tag, then run the tests.</USER_REQUEST>\n${meta}`)).toBe("Use `</USER_REQUEST>` as the closing tag, then run the tests.");
  expect(requestText(`<USER_REQUEST>See \`<USER_SETTINGS_CHANGE>x</USER_SETTINGS_CHANGE>\`</USER_REQUEST>${meta}`)).toBe("See `<USER_SETTINGS_CHANGE>x</USER_SETTINGS_CHANGE>`");
  expect(requestText(`${meta}\nplain ask\n<USER_SETTINGS_CHANGE>m</USER_SETTINGS_CHANGE>`)).toBe("plain ask");
});

test("a damaged record and a record still being written read differently", () => {
  const ok = ['{"a":1}', '{"b":2}'];
  const clean = damageNotes(readLines(ok.join("\n") + "\n"));
  const bad = readLines([ok[0], "{broken", ok[1]].join("\n") + "\n");
  const cut = damageNotes(readLines(ok.join("\n") + '\n{"c":'));
  expect(clean).toEqual([]);
  expect(bad.records).toHaveLength(2);
  expect(damageNotes(bad)[0]).toContain("line 2");
  expect(cut[0]).toContain("still being written");
});

test("a Claude Code reply recorded as stopped stays stopped", async () => {
  const p = join(dir, "s.jsonl");
  const base = { sessionId: "s", cwd: dir, isSidechain: false, timestamp: new Date().toISOString() };
  writeFileSync(p, [
    { ...base, type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "go" } },
    { ...base, type: "assistant", uuid: "a", parentUuid: "u", message: { id: "m", role: "assistant", content: [{ type: "text", text: "First check passed" }], stop_reason: "interrupted" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  expect((await readClaude(p)).events.find((e) => e.kind === "assistant")?.data.stop).toBe("interrupted");
});

test("a Claude Code import names the model of the latest reply, also past a long head, and the mode it ran in", async () => {
  const p = join(dir, "m.jsonl");
  const base = { sessionId: "m", cwd: dir, isSidechain: false, timestamp: new Date().toISOString() };
  const reply = (uuid: string, parent: string, model: string) => ({ ...base, type: "assistant", uuid, parentUuid: parent, message: { id: uuid, role: "assistant", model, content: [{ type: "text", text: "ok" }] } });
  const pad = "x".repeat(40 * 1024);
  const recs = [
    { ...base, type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "go " + pad } },
    { ...base, type: "attachment", uuid: "at", parentUuid: "u1", attachment: { text: pad } },
    reply("a1", "at", "claude-opus-5-5"),
    { ...base, type: "user", uuid: "u2", parentUuid: "a1", permissionMode: "bypassPermissions", message: { role: "user", content: "more " + pad } },
    reply("a2", "u2", "global.anthropic.claude-sonnet-5-5"),
    { ...base, type: "assistant", uuid: "n", parentUuid: "a2", message: { id: "n", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "notice" }] } },
  ];
  const write = (r: any[]) => writeFileSync(p, r.map((x) => JSON.stringify(x)).join("\n") + "\n");
  write(recs);
  expect(claudeFound(p, 0, 0)?.model).toBe("global.anthropic.claude-sonnet-5-5");
  expect((await readClaude(p)).found.model).toBe("global.anthropic.claude-sonnet-5-5");
  expect(claudeFound(p, 0, 0)?.perm_mode).toBe("full-auto"); // bypassPermissions
  for (const [permissionMode, mode] of [["auto", "auto"], ["acceptEdits", "auto-edits"]] as const) {
    write([...recs, { ...base, type: "user", uuid: "u3", parentUuid: "a2", permissionMode, message: { role: "user", content: "continue" } }]);
    expect(claudeFound(p, 0, 0)?.perm_mode).toBe(mode);
    expect((await readClaude(p)).found.perm_mode).toBe(mode);
  }
  write([...recs.slice(0, 3),
    { ...base, type: "user", uuid: "latest", parentUuid: "a1", permissionMode: "auto", message: { role: "user", content: "active branch" } },
    { ...recs[3], isSidechain: true },
    reply("active-reply", "latest", "global.anthropic.claude-sonnet-5-5"),
  ]);
  expect((await readClaude(p)).found.perm_mode).toBe("auto");
  // Only the first reply, beyond the head the listing samples: still named.
  write([...recs.slice(0, 3), { ...base, type: "user", uuid: "u3", parentUuid: "a1", message: { role: "user", content: "tail " + pad + pad } }]);
  expect(claudeFound(p, 0, 0)?.model).toBe("claude-opus-5-5");
  // A switch, then a tail of tool output longer than the sample: the later model, not the first.
  const out = (uuid: string, parent: string) => ({ ...base, type: "user", uuid, parentUuid: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: pad + pad }] } });
  write([...recs.slice(0, 5), out("o1", "a2"), out("o2", "o1"), out("o3", "o2")]);
  expect(claudeFound(p, 0, 0)?.model).toBe("global.anthropic.claude-sonnet-5-5");
});

test("a Rust Keel session whose head is gone is not read as all its branches", async () => {
  const p = join(dir, "keel.db");
  const db = new Database(p, { create: true });
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL, family TEXT, model TEXT NOT NULL, provider TEXT NOT NULL, head_event_id TEXT, parent_session_id TEXT, updated_ms INTEGER, archived INTEGER DEFAULT 0, scratch INTEGER DEFAULT 0);
    CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_id TEXT, seq INTEGER NOT NULL, ts_ms INTEGER NOT NULL, event_json TEXT NOT NULL);`);
  db.query("INSERT INTO sessions (id, title, cwd, model, provider, head_event_id, updated_ms) VALUES ('s', 't', ?, 'm', '\"p\"', ?, 1)").run(dir, "right");
  const ins = db.query("INSERT INTO events VALUES (?, 's', ?, ?, 1, ?)");
  for (const [id, parent, seq] of [["base", null, 1], ["left", "base", 2], ["right", "base", 3]] as const) ins.run(id, parent, seq, JSON.stringify({ type: "user_turn", text: id }));
  db.close();
  expect((await readKeel("s", p)).events.map((e) => e.data.text)).toEqual(["base", "right"]);
  new Database(p).run("UPDATE sessions SET head_event_id = 'gone'");
  await expect(readKeel("s", p)).rejects.toMatchObject({ status: 409 });
});

test("a Hermes call left without a result is closed as failed; its notices are not the owner's prompts", async () => {
  const p = join(dir, "state.db");
  const db = new Database(p, { create: true });
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, cwd TEXT, title TEXT, model TEXT, archived INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, parent_session_id TEXT, started_at REAL, ended_at REAL, last_activity_at REAL);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, reasoning TEXT, reasoning_details TEXT, codex_reasoning_items TEXT, display_kind TEXT, _compressed_summary INTEGER DEFAULT 0, active INTEGER DEFAULT 1, compacted INTEGER DEFAULT 0, timestamp REAL);`);
  db.query("INSERT INTO sessions (id, source, cwd, title, model, started_at) VALUES ('h', 'cli', ?, 't', 'm', 1)").run(dir);
  const m = db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, display_kind, timestamp) VALUES ('h', ?, ?, ?, ?, ?, 2)");
  m.run("user", "list the files", null, null, null);
  m.run("assistant", "", null, JSON.stringify([{ id: "c1", function: { name: "terminal", arguments: '{"command":"ls"}' } }, { id: "c2", function: { name: "terminal", arguments: '{"command":"pwd"}' } }]), null);
  m.run("tool", "a.txt", "c1", null, null);
  m.run("user", "background job finished", null, null, "process_complete");
  m.run("assistant", "Done.", null, null, null);
  db.close();
  const { hermesSessions, readHermes } = await import("./hermes.ts");
  const f = hermesSessions(p).find((x) => x.id === "h")!;
  expect(f.first_prompt).toBe("list the files");
  const r = await readHermes(f, p);
  const results = r.events.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results);
  expect(results.map((x: any) => [x.tool_use_id, !!x.is_error])).toEqual([["c1", false], ["c2", true]]);
  expect(r.events.filter((e) => e.kind === "user").map((e) => e.data.text)).toEqual(["list the files"]);
  expect(r.events.some((e) => e.kind === "note" && e.data.text === "background job finished")).toBe(true);
});

test("a Codex rollout keeps namespaced tools apart, its discovery, agent and declared-tool items as history, and media byte for byte", async () => {
  const call = (id: string, name: string, namespace?: string, custom = false) => custom
    ? [{ type: "custom_tool_call", call_id: id, name, namespace, input: "patch" }, { type: "custom_tool_call_output", call_id: id, output: "ok" }]
    : [{ type: "function_call", call_id: id, name, namespace, arguments: "{}" }, { type: "function_call_output", call_id: id, output: "ok" }];
  const fns = [{ type: "namespace", name: "mcp__alpha", description: "Alpha", tools: [{ type: "function", name: "lookup", description: "Finds", parameters: { type: "object", properties: { q: { type: "string" } } } }] }];
  const read = async (name: string, items: any[]) => {
    const p = join(dir, `rollout-${name}.jsonl`);
    const rec = (type: string, payload: any) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload });
    writeFileSync(p, [rec("session_meta", { id: name, cwd: dir }), rec("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] }), ...items.map((i) => rec("response_item", i))].join("\n") + "\n");
    const r = await readCodex(p);
    return { ...r, calls: r.events.flatMap((e) => (e.kind === "assistant" ? e.data.blocks : [])).filter((b: any) => b.type === "tool_use").map((b: any) => `${b.id}:${b.name}`), said: r.events.filter((e) => e.kind === "note").map((e) => e.data.text).join("\n") };
  };
  expect((await read("flat", [...call("a", "mcp__alpha__lookup"), ...call("b", "mcp__beta__lookup")])).calls).toEqual(["a:mcp__alpha__lookup", "b:mcp__beta__lookup"]);
  expect((await read("ns", [...call("a", "lookup", "mcp__alpha"), ...call("b", "lookup", "mcp__beta"), ...call("c", "mcp__alpha__x", "mcp__alpha")])).calls).toEqual(["a:mcp__alpha__lookup", "b:mcp__beta__lookup", "c:mcp__alpha__x"]);
  expect((await read("custom", [...call("a", "edit", "mcp__alpha", true), ...call("b", "edit", "mcp__beta", true)])).calls).toEqual(["a:mcp__alpha__edit", "b:mcp__beta__edit"]);
  const search = await read("search", [
    { type: "tool_search_call", call_id: "s", execution: "client", status: "completed", arguments: { query: "alpha lookup", limit: 1 } },
    { type: "tool_search_output", call_id: "s", execution: "client", status: "completed", tools: fns },
    ...call("a", "lookup", "mcp__alpha"),
  ]);
  expect(search.counts.skipped).toBe(0);
  expect(search.calls).toEqual(["a:mcp__alpha__lookup"]);
  expect(search.said).toContain('"alpha lookup"');
  expect(search.said).toContain('mcp__alpha__lookup: Finds {"type":"object"');
  const agent = await read("agent", [{ type: "agent_message", author: "child", recipient: "parent", content: [{ type: "input_text", text: "REPORT" }, { type: "encrypted_content", encrypted_content: "x" }] }]);
  expect(agent.events.filter((e) => e.kind === "user")).toHaveLength(1);
  expect(agent.said).toMatch(/from child to parent[^]*REPORT\n\[unavailable/);
  const declared = await read("declared", [{ type: "additional_tools", role: "developer", tools: fns }, { type: "web_search_call", status: "completed" }]);
  expect(declared.said).toContain("mcp__alpha__lookup");
  expect(declared.notes).toEqual(["1 skipped: items of a kind Keel does not import (web_search_call)."]);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQcGgAAAFkAOHHE8n2AAAAAElFTkSuQmCC";
  const image = { type: "input_image", image_url: `data:image/png;base64,${png}` };
  const pixel = { type: "image", media_type: "image/png", data: png };
  const prompt = await read("prompt-image", [{ type: "message", role: "user", content: [{ type: "input_text", text: "see" }, image, { type: "input_image", file_id: "file-1" }] }]);
  expect(prompt.events.find((e) => e.data.text === "see")?.data.images).toEqual([pixel]);
  expect(prompt.notes.join()).toContain("image file file-1");
  const viewed = await read("result-image", [
    { type: "function_call", call_id: "v", name: "view_image", arguments: "{}" },
    { type: "function_call_output", call_id: "v", output: [image, { type: "input_text", text: "viewed" }, { type: "input_audio", file_id: "aud-1" }, { type: "encrypted_content", encrypted_content: "x" }] },
  ]);
  expect(viewed.counts.media).toBe(1);
  expect(viewed.events.find((e) => e.kind === "tool_result")?.data.results).toEqual([{ type: "tool_result", tool_use_id: "v", content: [pixel, { type: "text", text: "viewed" }, { type: "text", text: "[unavailable: audio file aud-1]" }, { type: "text", text: "[unavailable: encrypted content]" }], is_error: undefined }]);
  // Imported definitions are history: notes carry them, and no result loads a tool (a tool_reference).
  for (const r of [search, declared]) expect(JSON.stringify(r.events)).not.toContain("tool_reference");
});

// The events of a copy as the store would hold them, for the wire's view of them.
const stored = (evs: { kind: string; data: any; ts: number }[]) => evs.map((e, i) => ({ ...e, id: `e${i}`, seq: i, session_id: "s", parent: i ? `e${i - 1}` : null }) as unknown as StoredEvent);
const wire = (evs: { kind: string; data: any; ts: number }[]) => JSON.stringify(toMessages(stored(evs)));

test("a compacted Claude Code conversation is copied whole, and the model reads from its last summary on", async () => {
  const p = join(dir, "compacted.jsonl");
  const base = { sessionId: "c", cwd: dir, isSidechain: false, timestamp: new Date().toISOString() };
  writeFileSync(p, [
    { ...base, type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "first question about apples" } },
    { ...base, type: "assistant", uuid: "a1", parentUuid: "u1", message: { id: "a1", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "apples answered" }] } },
    { ...base, type: "system", subtype: "compact_boundary", uuid: "b1", parentUuid: null, logicalParentUuid: "a1", content: "Conversation compacted", compactMetadata: { trigger: "manual", preTokens: 1000 } },
    { ...base, type: "user", uuid: "s1", parentUuid: "b1", isCompactSummary: true, message: { role: "user", content: "Summary: the owner asked about apples." } },
    { ...base, type: "user", uuid: "u2", parentUuid: "s1", message: { role: "user", content: "now pears" } },
    { ...base, type: "assistant", uuid: "a2", parentUuid: "u2", message: { id: "a2", role: "assistant", model: "global.anthropic.claude-sonnet-5-5", content: [{ type: "text", text: "pears answered" }] } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const r = await readClaude(p);
  expect(r.events.map((e) => e.kind)).toEqual(["user", "assistant", "compaction", "user", "assistant"]);
  expect(r.events[2]!.data).toMatchObject({ mode: "summary", summary: "Summary: the owner asked about apples.", trigger: "owner" });
  expect(r.found.model).toBe("global.anthropic.claude-sonnet-5-5");
  const sent = wire(r.events);
  expect(sent).toContain("Summary: the owner asked about apples.");
  expect(sent).not.toContain("apples answered");
  expect(sent).toContain("pears answered");
});

test("a compacted Codex rollout is copied whole; the model reads Codex's summary and kept messages", async () => {
  const p = join(dir, "rollout-compacted.jsonl");
  const t = Date.now();
  const line = (i: number, type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(t + i).toISOString(), type, payload });
  const msg = (role: string, text: string) => ({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
  writeFileSync(p, [
    line(0, "session_meta", { id: "cx", cwd: dir, source: "cli" }),
    line(1, "turn_context", { model: "gpt-6.1", cwd: dir }),
    line(2, "response_item", msg("user", "first ask about plums")),
    line(3, "response_item", msg("assistant", "plums answered")),
    line(4, "compacted", { message: "Summary of plums.", replacement_history: [msg("user", "first ask about plums"), msg("user", "Prefix. Summary of plums.")] }),
    line(5, "response_item", msg("user", "and figs")),
    line(6, "response_item", msg("assistant", "figs answered")),
  ].join("\n") + "\n");
  const r = await readCodex(p);
  expect(r.events.map((e) => e.kind)).toEqual(["user", "assistant", "compaction", "user", "assistant"]);
  expect(r.events[2]!.data).toMatchObject({ summary: "Summary of plums.", owner_messages: ["first ask about plums"] });
  const sent = wire(r.events);
  expect(sent).toContain("Summary of plums.");
  expect(sent).not.toContain("plums answered");
  expect(sent).toContain("figs answered");
});

test("an OpenCode session: calls with their results in place, a failed call, the compaction as a checkpoint", async () => {
  const { opencodeSession } = await import("../../../test/e2e/fixtures/import-stores.ts");
  const { opencodeSessions, readOpencode } = await import("./opencode.ts");
  const p = opencodeSession(join(dir, "opencode", "opencode.db"), dir, "ses_1", "Faros");
  const [f] = opencodeSessions(p);
  expect(f).toMatchObject({ harness: "opencode", id: "ses_1", cwd: dir, title: "Lantern Faros", first_prompt: "Which lantern do the notes name?", last_prompt: "Say it once more.", model: "scripted:stand-in" });
  const r = await readOpencode(f!, p);
  expect(r.events.map((e) => e.kind)).toEqual(["user", "assistant", "tool_result", "assistant", "compaction", "user", "assistant"]);
  expect(r.events[2]!.data.results).toEqual([
    { type: "tool_result", tool_use_id: "call_1", content: "the Faros lantern", is_error: undefined },
    { type: "tool_result", tool_use_id: "call_2", content: "no such file", is_error: true },
  ]);
  expect(r.counts).toMatchObject({ tool_calls: 2, thoughts_dropped: 1 });
  expect(wire(r.events)).not.toContain("the Faros lantern");
});

test("an OpenCode session whose reply keeps its items as rows of their own reads the same", async () => {
  const { opencodeSession } = await import("../../../test/e2e/fixtures/import-stores.ts");
  const { opencodeSessions, readOpencode } = await import("./opencode.ts");
  const inline = opencodeSession(join(dir, "oc-inline", "opencode.db"), dir, "ses_2", "Faros");
  const p = opencodeSession(join(dir, "oc-parts", "opencode.db"), dir, "ses_2", "Faros");
  // As OpenCode 2.3 writes with part rows on: the items in session_part by ordinal, the content empty.
  const db = new Database(p);
  db.exec("CREATE TABLE `session_part` (`message_id` text NOT NULL, `session_id` text NOT NULL, `ordinal` integer NOT NULL, `type` text NOT NULL, `call_id` text, `time_created` integer NOT NULL, `time_updated` integer NOT NULL, `data` text NOT NULL, PRIMARY KEY(`message_id`, `ordinal`))");
  for (const r of db.query<{ id: string; data: string }, []>("SELECT id, data FROM session_message WHERE type = 'assistant'").all()) {
    const m = JSON.parse(r.data);
    m.content.forEach((it: any, i: number) => { const { type, ...rest } = it; db.query("INSERT INTO session_part VALUES (?, 'ses_2', ?, ?, ?, 0, 0, ?)").run(r.id, i, type, it.id ?? null, JSON.stringify(rest)); });
    db.query("UPDATE session_message SET data = ? WHERE id = ?").run(JSON.stringify({ ...m, content: [] }), r.id);
  }
  db.close();
  const a = await readOpencode(opencodeSessions(inline)[0]!, inline), b = await readOpencode(opencodeSessions(p)[0]!, p);
  expect(b.counts).toMatchObject({ tool_calls: 2 });
  expect(b.events.map((e) => [e.kind, e.data])).toEqual(a.events.map((e) => [e.kind, e.data]));
});

// INT-M14: Gemini CLI's session log, applied as Gemini CLI loads it.
test("a Gemini CLI session: its folder from the project's marker, calls with their results, a rewind and a patch applied", async () => {
  const { geminiSession } = await import("../../../test/e2e/fixtures/import-stores.ts");
  const { geminiSessions, readGemini } = await import("./gemini.ts");
  const home = join(dir, "gemini");
  geminiSession(home, dir, "9e9e9e9e-0000-4000-8000-000000000001", "Hook Head");
  const [f] = geminiSessions(home);
  expect(f).toMatchObject({ harness: "gemini", id: "9e9e9e9e-0000-4000-8000-000000000001", cwd: dir, title: "Beacon Hook Head", first_prompt: "Which beacon do the notes name?", last_prompt: "Say it once more.", model: "gemini-3-pro", kind: "interactive" });
  const r = await readGemini(f!);
  expect(r.events.map((e) => e.kind)).toEqual(["user", "assistant", "tool_result", "user", "assistant"]);
  expect(r.events[2]!.data.results).toEqual([
    { type: "tool_result", tool_use_id: "read_file-1", content: "the Hook Head beacon", is_error: undefined },
    { type: "tool_result", tool_use_id: "run_shell_command-2", content: "no such file", is_error: true },
  ]);
  expect(r.counts).toMatchObject({ prompts: 2, tool_calls: 2, thoughts_dropped: 1, skipped: 1 });
  expect(wire(r.events)).not.toContain("A prompt taken back.");
});

// Review of round 3, P2-d: a log costs what it touches. A file of rewinds was quadratic (seconds on the loop).
test("a Gemini CLI log is applied in time linear in what it touches, and one past the bound is cut and says so", async () => {
  const { conversationOf, WORK_MAX } = await import("./gemini.ts");
  const N = 20_000;
  const recs: any[] = [{ sessionId: "s", projectHash: "h" }];
  for (let i = 0; i < N; i++) recs.push({ id: `m${i}`, type: "user", content: "x" });
  for (let i = 0; i < N; i++) { recs.push({ id: `r${i}`, type: "user", content: "y" }); recs.push({ $rewindTo: `r${i}` }); }
  recs.push({ $patch: { removeIds: ["m1"] } }, { $rewindTo: "m5" }, { $patch: { orderIds: ["m0", "m3"] } }, { id: "m2", type: "gemini", content: "replaced in place" });
  const t0 = performance.now();
  const c = conversationOf(recs);
  expect(performance.now() - t0).toBeLessThan(1000);
  // The rewinds took back each prompt they named; m1 removed; the rewind to m5 cut after m4; m0 and m3 moved last.
  expect(c.messages.map((m) => m.id)).toEqual(["m2", "m4", "m0", "m3"]);
  expect(c.messages[0]!.content).toBe("replaced in place");
  expect(c.cut).toBeUndefined();
  // Reordering a long list again and again passes the bound: the rest is not applied.
  const many: any[] = [{ sessionId: "s", projectHash: "h" }];
  for (let i = 0; i < 5000; i++) many.push({ id: `m${i}`, type: "user", content: "x" });
  const order = Array.from({ length: 5000 }, (_, k) => `m${4999 - k}`);
  for (let i = 0; i < Math.ceil(WORK_MAX / 10_000) + 10; i++) many.push({ $patch: { orderIds: order } });
  expect(conversationOf(many).cut).toBe(true);
});

// Review of round 3, P2-e: a listing every few seconds read every file again on the loop.
test("Gemini CLI files are read once until they change, and a listing reads no more than its time allows", async () => {
  const { geminiSession } = await import("../../../test/e2e/fixtures/import-stores.ts");
  const gemini = await import("./gemini.ts");
  const files = await import("./files.ts");
  const home = join(dir, "gemini-many");
  const paths = Array.from({ length: 30 }, (_, i) => geminiSession(home, dir, `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`, `Head ${i}`));
  // A budget spent at once: nothing is read now, and every file is pending.
  expect(gemini.geminiSessions(home, -1)).toEqual([]);
  expect(gemini.geminiPending).toBe(30);
  const first = gemini.geminiSessions(home);
  expect([first.length, gemini.geminiPending]).toEqual([30, 0]);
  // Read again: no file is opened. One that changed is.
  const opened: string[] = [];
  const { headTail } = files;
  const spy = (await import("bun:test")).spyOn(files, "headTail").mockImplementation((p: string, n: number) => (opened.push(p), headTail(p, n)));
  try {
    expect(gemini.geminiSessions(home).length).toBe(30);
    expect(opened).toEqual([]);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(paths[3]!, JSON.stringify({ id: "late", type: "user", content: [{ text: "One more question." }] }) + "\n");
    const again = gemini.geminiSessions(home);
    expect(opened).toEqual([paths[3]!]);
    expect(again.find((f) => f.path === paths[3])?.last_prompt).toBe("One more question.");
  } finally {
    spy.mockRestore();
  }
});

// A PNG of noise (it does not compress): w x h, grey.
const noisePng = (w: number, h: number): Buffer => {
  const { deflateSync } = require("node:zlib") as typeof import("node:zlib");
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const rows = Buffer.alloc((w + 1) * h);
  let x = 0x9e3779b9;
  for (let i = 0; i < rows.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; rows[i] = i % (w + 1) === 0 ? 0 : x & 0xff; }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
};

test("an OpenCode image is read once however many parts name it, fitted to what Keel stores, and a copy carries a bounded share of images", async () => {
  const { opencodeSessions, readOpencode } = await import("./opencode.ts");
  const { OWNER_MEDIA_BYTES } = await import("../../engine/compact.ts");
  const { imageSize } = await import("../../engine/images.ts");
  const { STORE } = await import("../../providers/image-limits.ts");
  const p = join(dir, "oc-images", "opencode.db");
  require("node:fs").mkdirSync(join(dir, "oc-images"), { recursive: true });
  const db = new Database(p, { create: true });
  db.exec("CREATE TABLE session_v2 (id text PRIMARY KEY, parent_id text, directory text NOT NULL, title text, model text, time_updated integer NOT NULL, time_archived integer)");
  db.exec("CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, data text NOT NULL)");
  db.exec("CREATE TABLE blob (hash text PRIMARY KEY, mime text NOT NULL, bytes integer NOT NULL, data blob NOT NULL)");
  const big = noisePng(2400, 2400), broken = Buffer.concat([big.subarray(0, 40), Buffer.alloc(200, 7)]);
  const hashOf = (b: Buffer) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
  for (const b of [big, broken]) db.query("INSERT INTO blob VALUES (?, 'image/png', ?, ?)").run(hashOf(b), b.length, b);
  const model = { providerID: "scripted", id: "stand-in" };
  const rows: [string, unknown][] = [["user", { text: "Look at the screens." }]];
  // Thirty calls, each returning the same large screenshot; then a prompt with an image that cannot be decoded.
  for (let i = 0; i < 30; i++) rows.push(["assistant", { model, finish: "tool-calls", content: [{ type: "tool", id: `c${i}`, name: "screenshot", state: { status: "completed", input: {}, content: [{ type: "text", text: `shot ${i}` }, { type: "file", uri: `media:${hashOf(big)}`, mime: "image/png", name: "screen.png" }] } }] }]);
  rows.push(["user", { text: "And this one?", files: [{ uri: `media:${hashOf(broken)}`, mime: "image/png", name: "broken.png" }] }]);
  rows.forEach(([type, data], i) => db.query("INSERT INTO session_message VALUES (?, 'ses_img', ?, ?, ?, ?)").run(`m${i}`, type, i, 1000 + i, JSON.stringify(data)));
  db.query("INSERT INTO session_v2 (id, directory, title, model, time_updated) VALUES ('ses_img', ?, 'Screens', ?, 2000)").run(dir, JSON.stringify(model));
  db.close();

  // Count the reads of the blob table's bytes.
  const query = Database.prototype.query;
  let reads = 0;
  Database.prototype.query = function (this: Database, sql: string) {
    const st = query.call(this, sql) as any;
    if (/SELECT data FROM blob/.test(sql) && !st.__counted) { const get = st.get.bind(st); st.get = (...a: any[]) => (reads++, get(...a)); st.__counted = true; }
    return st;
  } as any;
  let r;
  try { r = await readOpencode(opencodeSessions(p).find((f) => f.id === "ses_img")!, p); } finally { Database.prototype.query = query; }
  expect(reads).toBe(2); // one a hash

  const images = r.events.flatMap((e) => (e.kind === "tool_result" ? e.data.results.flatMap((x: any) => (Array.isArray(x.content) ? x.content : [])) : [])).filter((b: any) => b.type === "image");
  expect(images.length).toBeGreaterThan(0);
  expect(images.length).toBeLessThan(30);
  for (const im of images) {
    const s = imageSize(im.data)!;
    expect(Math.max(s.w, s.h)).toBeLessThanOrEqual(STORE.edge!);
    expect(im.data.length).toBeLessThanOrEqual(STORE.base64!);
  }
  expect(images.reduce((n: number, im: any) => n + im.data.length, 0)).toBeLessThanOrEqual(OWNER_MEDIA_BYTES);
  // The newest calls keep theirs; an older one says why it has none.
  const last = r.events.findLast((e) => e.kind === "tool_result")!.data.results[0].content;
  expect(last.map((b: any) => b.type)).toEqual(["text", "image"]);
  const first = r.events.find((e) => e.kind === "tool_result")!.data.results[0].content;
  expect(first[1]).toEqual({ type: "text", text: "[unavailable: an older image, past what one copy carries]" });
  // The image that cannot be decoded is named in the prompt, not carried.
  const prompt = r.events.findLast((e) => e.kind === "user")!.data;
  expect(prompt.images).toBeUndefined();
  expect(prompt.text).toContain("[unavailable: an image: its data is damaged or cut short]");
  expect(r.counts.media).toBe(images.length);
  expect(r.notes.join(" ")).toContain(`skipped: images past ${OWNER_MEDIA_BYTES / 1024 / 1024} MB of images in one copy`);
  expect(r.notes.join(" ")).toContain("1 skipped: images Keel could not fit to its image limits (its data is damaged or cut short)");
});

test("a Claude Code session is named by a prompt a person wrote, not by a notice before it; one with none is still listed", () => {
  const p = join(dir, "named.jsonl");
  const base = { sessionId: "named", cwd: dir, isSidechain: false, timestamp: new Date().toISOString() };
  const user = (uuid: string, parent: string | null, text: string, marks: object = {}) => ({ ...base, ...marks, type: "user", uuid, parentUuid: parent, message: { role: "user", content: text } });
  const notice = { origin: { kind: "task-notification" }, promptSource: "system", turnOrigin: "task_notification" };
  const write = (r: any[]) => writeFileSync(p, r.map((x) => JSON.stringify(x)).join("\n") + "\n");
  write([
    user("n1", null, "<task-notification>\n<task-id>b1</task-id>\n</task-notification>"),
    user("n2", "n1", "[harness] Your background command `make` exited with code 0."),
    user("n3", "n2", "Background work finished.", notice),
    user("u1", "n3", "Why did the build fail?", { origin: { kind: "human" }, promptSource: "typed", turnOrigin: "human" }),
    user("n4", "u1", "Another session sent a message", { origin: { kind: "peer" }, promptSource: "system", turnOrigin: "peer" }),
  ]);
  const found = claudeFound(p, 0, 0)!;
  expect(found.title).toBe("Why did the build fail?");
  expect(found.first_prompt).toBe("Why did the build fail?");
  expect(found.last_prompt).toBe("Why did the build fail?");
  write([user("n1", null, "Background work finished.", notice)]);
  expect(claudeFound(p, 0, 0)?.title).toBe("Background work finished.");
});

test("a Claude Code reply that made several calls keeps every result, read whole or followed as it grows", async () => {
  const base = { sessionId: "p", cwd: dir, isSidechain: false, timestamp: new Date().toISOString() };
  const said = (uuid: string, parentUuid: string, id: string, ...content: unknown[]) => ({ ...base, type: "assistant", uuid, parentUuid, message: { id, role: "assistant", content } });
  const call = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: id } });
  const result = (uuid: string, parentUuid: string, id: string, out = `OUT-${id}`) => ({ ...base, type: "user", uuid, parentUuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: out }] } });
  const u = { ...base, type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "look at both" } };
  const records = [
    u, said("a1", "u", "m1", call("t1")), said("a2", "a1", "m1", call("t2")), result("r1", "a1", "t1"), result("r2", "a2", "t2"),
    said("a3", "r2", "m2", { type: "text", text: "done" }),
  ];
  const read = async (rs: unknown[]) => { const p = join(dir, "parallel.jsonl"); writeFileSync(p, rs.map((r) => JSON.stringify(r)).join("\n") + "\n"); return (await readClaude(p)).events; };
  const results = (evs: { kind: string; data: any }[]) => evs.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results.map((r: any) => JSON.stringify([r.tool_use_id, r.content])));
  const whole = await read(records);
  expect(whole.map((e) => e.kind)).toEqual(["user", "assistant", "tool_result", "assistant"]);
  expect(whole[1]!.data.blocks.map((b: any) => b.id)).toEqual(["t1", "t2"]);
  expect(results(whole).join()).toMatch(/t1.*OUT-t1.*t2.*OUT-t2/);
  // The second result written first: the other call's record is not on the chain of the last one either.
  expect(results(await read([records[0], records[1], records[2], records[4], records[3]])).join()).toMatch(/OUT-t2.*OUT-t1/);
  // A turn the owner went back over (its reply asked again from the prompt) leaves nothing in the copy.
  const again = await read([...records, said("b1", "u", "m3", call("t3")), result("s1", "b1", "t3")]);
  expect(again.map((e) => e.kind)).toEqual(["user", "assistant", "tool_result"]);
  expect(results(again)).toHaveLength(1);

  // Followed: each cut of the file into two or three parts gives the records of the whole read, and none reads as a rewind.
  const ids = ["u", "a1", "a2", "r1", "r2", "a3"];
  for (let i = 1; i < records.length; i++) for (let j = i; j <= records.length; j++) {
    const c = new ClaudeChain();
    const got: string[] = [];
    for (const part of [records.slice(0, i), records.slice(i, j), records.slice(j)]) {
      c.push(part);
      const seg = c.advance();
      expect([i, j, Array.isArray(seg)]).toEqual([i, j, true]);
      got.push(...(seg as any[]).map((r) => r.uuid));
    }
    expect([i, j, got]).toEqual([i, j, ids]);
  }
  // A branch from before the reply is still a rewind.
  const c = new ClaudeChain();
  c.push(records);
  c.advance();
  c.push([said("b1", "u", "m3", { type: "text", text: "again" })]);
  expect(c.advance()).toBe("rewound");
});
