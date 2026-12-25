// The wire readers against the frozen provider-plugin v1 fixtures (copied from
// agent-sh/keel docs/provider-plugin-v1/fixtures): each stream is fed in
// 7-byte pieces, as the conformance check's fake vendor writes it, and must give
// the step `expected.json` states. Plus the cross-family projection rules.
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Message, StoredEvent } from "../../core/types.ts";
import { toMessages } from "../../engine/turn.ts";
import { project } from "../project.ts";
import { runEvents } from "../drive.ts";
import { priceOf } from "../pricing.ts";
import { reportedUsage } from "../reported.ts";
import { JsonArrayDecoder, SseDecoder } from "../sse.ts";
import type { ProviderRequest } from "../types.ts";
import { anthropicWire, toWire } from "./anthropic.ts";
import { chatWire } from "./chat.ts";
import type { WireCodec } from "./common.ts";
import { geminiBody, geminiWire } from "./gemini.ts";
import { responsesBody, responsesWire } from "./responses.ts";

const DIR = join(import.meta.dir, "../../../test/fixtures/plugin-v1");
const expected = (await Bun.file(join(DIR, "expected.json")).json()).fixtures as Record<string, any>;
const req = { model: "m", system: "s", messages: [], tools: [], signal: new AbortController().signal } as ProviderRequest;
const ctx = { origin: "p:m", sessionKey: "k", efforts: [] };

const codecs: Record<string, (file: string) => WireCodec> = {
  anthropic_messages: () => anthropicWire,
  openai_responses: () => responsesWire("openai"),
  chat_completions: () => chatWire({}),
  gemini_generate_content: (f) => geminiWire({ responseEnvelope: f.includes("envelope") ? "response" : undefined }),
};

for (const [file, want] of Object.entries(expected)) {
  if (want.framing === "json") continue;
  test(`reads ${file}`, async () => {
    const bytes = new Uint8Array(await Bun.file(join(DIR, file)).arrayBuffer());
    const dec = want.framing === "sse" ? new SseDecoder() : new JsonArrayDecoder();
    const parser = codecs[want.wire]!(file).parser(req, ctx, () => {});
    for (let i = 0; i < bytes.length; i += 7) for (const ev of dec.push(bytes.slice(i, i + 7))) parser.event(ev);
    for (const ev of dec.finish()) parser.event(ev);
    expect(parser.finished).toBe(true);
    const r = parser.result();
    const text = r.blocks.filter((b) => b.type === "text").map((b: any) => b.text).join("");
    const thought = r.blocks.filter((b) => b.type === "thinking").map((b: any) => b.thinking).join("");
    expect(text).toBe(want.text);
    expect(thought).toBe(want.thought ?? "");
    const calls = r.blocks.filter((b) => b.type === "tool_use") as any[];
    expect(calls.map((c) => ({ id: c.id, name: c.name, arguments: c.input }))).toEqual(want.tool_calls.map((c: any) => ({ id: c.id, name: c.name, arguments: c.arguments })));
    for (const [k, c] of want.tool_calls.entries()) if (c.thought_signature) expect(calls[k].signature).toBe(c.thought_signature);
    expect(r.stop).toBe(want.stop_reason === "end_turn" ? "end_turn" : want.stop_reason);
    const u = want.usage;
    expect(r.usage.input + r.usage.cache_read + r.usage.cache_write).toBe(u.input_tokens);
    expect(r.usage.cache_read).toBe(u.cache_read_tokens);
    expect(r.usage.output).toBe(u.output_tokens);
    const th = r.blocks.find((b) => b.type === "thinking") as any;
    for (const rs of want.reasoning ?? []) {
      if (rs.kind === "thinking") expect(th.signature).toBe(rs.signature);
      if (rs.kind === "reasoning") expect(th.opaque.encrypted_content).toBe(rs.item.encrypted_content);
      if (rs.kind === "gemini_part") expect(th.opaque.some((p: any) => p.thoughtSignature === rs.part.thoughtSignature)).toBe(true);
    }
  });
}

// A session written by Claude, then GPT, sent to each wire: signed reasoning
// reaches only its writer, ids stay portable, every call keeps its result.
const history: Message[] = [
  { role: "user", content: [{ type: "text", text: "rename old()" }] },
  { role: "assistant", content: [
    { type: "thinking", thinking: "inspect", signature: "SIG-CLAUDE", origin: "bedrock:claude" },
    { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a" } },
  ] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "fn old() {}" }] },
  { role: "assistant", content: [
    { type: "thinking", thinking: "edit", opaque: { type: "reasoning", summary: [], encrypted_content: "ENC-GPT" }, origin: "chatgpt:gpt" },
    { type: "tool_use", id: "call|odd id", name: "shell", input: { command: "sed" }, origin: "chatgpt:gpt" },
  ] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call|odd id", content: "done" }, { type: "text", text: "now test" }] },
];

test("foreign reasoning is dropped and ids are portable on every wire", () => {
  const r = { ...req, messages: history };
  const claude = JSON.stringify(toWire(history, { origin: "bedrock:claude" }));
  expect(claude).toContain("SIG-CLAUDE");
  expect(claude).not.toContain("ENC-GPT");
  const gpt = JSON.stringify(responsesBody(r, { ...ctx, origin: "chatgpt:gpt" }, "codex"));
  expect(gpt).toContain("ENC-GPT");
  expect(gpt).not.toContain("SIG-CLAUDE");
  const gem = geminiBody(r, { ...ctx, origin: "gemini:g" }, { sentinel: true });
  const s = JSON.stringify(gem);
  expect(s).not.toContain("SIG-CLAUDE");
  expect(s).not.toContain("ENC-GPT");
  expect(s).toContain("skip_thought_signature_validator");
  expect(gem.contents.map((c: any) => c.role)).toEqual(["user", "model", "user", "model", "user"]);
  const ids = project(history, { origin: "x" }).flatMap((m) => m.content.map((b: any) => b.id ?? b.tool_use_id).filter(Boolean));
  expect(ids[0]).toBe("toolu_1");
  expect(ids[1]).toBe("toolu_1");
  expect(ids[2]).toMatch(/^call_odd_id_[a-z0-9]+$/);
  expect(ids[3]).toBe(ids[2]);
  // The same history projects to the same bytes: the cached prefix holds.
  expect(JSON.stringify(responsesBody(r, { ...ctx, origin: "chatgpt:gpt" }, "codex"))).toBe(gpt);
});

// Two calls whose ids clean to the same text stay two calls, each result
// naming its own tool, in either result order.
test("ids that clean alike stay distinct on the Gemini wire", () => {
  for (const order of [0, 1]) {
    const results = [
      { type: "tool_result", tool_use_id: "call.1", content: "A" },
      { type: "tool_result", tool_use_id: "call_1", content: "B" },
    ] as any[];
    if (order) results.reverse();
    const h: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [
        { type: "tool_use", id: "call.1", name: "read_alpha", input: {} },
        { type: "tool_use", id: "call_1", name: "read_beta", input: {} },
      ] },
      { role: "user", content: results },
    ];
    const gem = geminiBody({ ...req, messages: h }, { ...ctx, origin: "gemini:g" });
    const calls = gem.contents[1].parts.map((p: any) => p.functionCall);
    expect(new Set(calls.map((c: any) => c.id)).size).toBe(2);
    const byId = new Map(calls.map((c: any) => [c.id, c.name]));
    for (const p of gem.contents[2].parts) {
      const r = p.functionResponse;
      expect(r.name).toBe(byId.get(r.id));
      expect(r.name).toBe(r.response.output === "A" ? "read_alpha" : "read_beta");
    }
  }
});

// Chat Completions tool messages take text only: two parallel captures keep
// their tool replies paired first, then one user message carries both images,
// each once and named by its call.
test("tool screenshots reach a Chat Completions route once each, after the paired replies", () => {
  const img = (d: string) => ({ type: "image", media_type: "image/png", data: d }) as const;
  const h: Message[] = [
    { role: "user", content: [{ type: "text", text: "look" }, img("OWNER")] },
    { role: "assistant", content: [
      { type: "tool_use", id: "c1", name: "shot", input: {} },
      { type: "tool_use", id: "c2", name: "shot", input: {} },
    ] },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "capture complete" }, img("SHOT_A")] },
      { type: "tool_result", tool_use_id: "c2", content: [img("SHOT_B")] },
    ] },
  ];
  const body = chatWire({}).body({ ...req, messages: h }, ctx);
  const s = JSON.stringify(body);
  for (const d of ["OWNER", "SHOT_A", "SHOT_B"]) expect(s.split(d).length - 1).toBe(1);
  const roles = body.messages.map((m: any) => m.role);
  expect(roles).toEqual(["system", "user", "assistant", "tool", "tool", "user"]);
  expect(body.messages[3].content).toContain("capture complete");
  const last = body.messages[5].content;
  expect(last[0].text).toContain("c1");
  expect(last[1].image_url.url).toContain("SHOT_A");
  expect(last[2].text).toContain("c2");
  expect(last[3].image_url.url).toContain("SHOT_B");
});

test("Messages wire corrects mislabeled images when replaying stored tool results", () => {
  const samples = ([
    ["image/jpeg", "\x89PNG\r\n\x1a\n", "image/png"],
    ["image/jpeg", "\xff\xd8\xff", "image/jpeg"],
    ["image/png", "GIF89a", "image/gif"],
    ["image/png", "RIFF\x00\x00\x00\x00WEBP", "image/webp"],
    ["image/png", "unknown header", "image/png"],
  ] as const).map(([declared, header, expected]) => ({ declared, data: btoa(header + "synthetic payload"), expected }));
  const text = { type: "text", text: "capture complete" };
  const events: StoredEvent[] = ([
    { kind: "user", data: { text: "capture an image" } },
    { kind: "assistant", data: { blocks: [{ type: "tool_use", id: "c1", name: "capture", input: {} }] } },
    { kind: "tool_result", data: { results: [{
      type: "tool_result", tool_use_id: "c1", is_error: true,
      content: [text, ...samples.map(({ declared, data }) => ({ type: "image", media_type: declared, data }))],
    }] } },
  ] as const).map((e, i) => ({ ...e, id: String(i), parent: i ? String(i - 1) : null, session_id: "fixture", seq: i, ts: 0 }));
  const stored = JSON.stringify(events);
  const replay: StoredEvent[] = JSON.parse(stored);
  const body = JSON.parse(JSON.stringify(anthropicWire.body({ ...req, messages: toMessages(replay) }, { ...ctx, origin: "bedrock:m" })));
  expect(body.messages[2].content).toEqual([{
    type: "tool_result", tool_use_id: "c1", is_error: true, cache_control: { type: "ephemeral", ttl: "1h" },
    content: [text, ...samples.map(({ expected, data }) => ({ type: "image", source: { type: "base64", media_type: expected, data } }))],
  }]);
  expect(JSON.stringify(replay)).toBe(stored);
});

test("a call is priced per part; an unstated cache read rate is unknown, not free", () => {
  const u = { input: 1_000_000, output: 1_000_000, cache_read: 0, cache_write: 0 };
  expect(priceOf(u, { input: 1, output: 5 })).toBe(6);
  expect(priceOf({ ...u, cache_read: 10 }, { input: 1, output: 5 })).toBeUndefined();
  expect(priceOf({ ...u, cache_read: 1_000_000 }, { input: 1, output: 5, cache_read: 0.1 })).toBeCloseTo(6.1);
  expect(priceOf(u, undefined)).toBeUndefined();
});

// Anthropic-compatible servers (Z.ai) put the input count only in message_delta.
test("the Messages reader takes input counts sent at message_delta", () => {
  const p = anthropicWire.parser(req, ctx, () => {});
  const ev = (data: any) => p.event({ event: data.type, data: JSON.stringify(data) });
  ev({ type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } });
  ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } });
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 19, output_tokens: 3, cache_read_input_tokens: 4 } });
  ev({ type: "message_stop" });
  const u = p.result().usage;
  expect([u.input, u.cache_read, u.output]).toEqual([19, 4, 3]);
});

// A stream stopped after its start counted the prompt: the failure carries those counts, on every
// wire, so the ledger books what the stopped request was billed for (src/providers/reported.ts).
test("a stream that breaks after its start reports the usage it counted", async () => {
  const starts: [WireCodec, any, number][] = [
    [anthropicWire, { type: "message_start", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 50000, output_tokens: 1 } } }, 51000],
    [chatWire(), { choices: [], usage: { prompt_tokens: 51000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 50000 } } }, 51000],
  ];
  for (const [codec, start, prompt] of starts) {
    const stopped = Object.assign(new Error("stopped"), { name: "AbortError" });
    async function* events() { yield { event: start.type ?? "", data: JSON.stringify(start) }; throw stopped; }
    const e = await runEvents(codec, req, ctx, () => {}, events).catch((x) => x);
    expect(e).toBe(stopped);
    const u = reportedUsage(e)!;
    expect(u.input + u.cache_read).toBe(prompt);
    expect(u.cache_read).toBe(50000);
  }
  // A failure before the stream began reported nothing.
  async function* refused() { throw new Error("HTTP 429"); }
  expect(reportedUsage(await runEvents(anthropicWire, req, ctx, () => {}, refused).catch((x) => x))).toBeUndefined();
});

// Deferred tools: only the Anthropic wire with deferred tools in the request
// keeps tool_reference blocks; the tools breakpoint sits on the last eager tool.
test("deferred tools and tool_reference blocks on each wire", () => {
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ToolSearch", input: { query: "echo" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "tool_reference", tool_name: "mcp__echo__echo" }] }] },
  ];
  const tools = [
    { name: "Bash", description: "b", input_schema: { type: "object" } },
    { name: "mcp__echo__echo", description: "e", input_schema: { type: "object" }, defer: true },
  ];
  const body = anthropicWire.body({ ...req, messages: history, tools }, ctx);
  expect(body.tools.map((t: any) => [t.name, !!t.defer_loading, !!t.cache_control])).toEqual([["Bash", false, true], ["mcp__echo__echo", true, false]]);
  expect(body.messages[2].content[0].content).toEqual([{ type: "tool_reference", tool_name: "mcp__echo__echo" }]);
  // Without deferred tools (a route that refused them), the reference is a line of text.
  const eager = anthropicWire.body({ ...req, messages: history, tools: tools.slice(0, 1) }, ctx);
  expect(eager.messages[2].content[0].content).toEqual([{ type: "text", text: "Tool loaded: mcp__echo__echo" }]);
  const resp = responsesBody({ ...req, messages: history }, ctx, "openai");
  expect(resp.input.find((i: any) => i.type === "function_call_output").output).toEqual([{ type: "input_text", text: "Tool loaded: mcp__echo__echo" }]);
});

// The system prompt on the Messages wire: what every session shares, what the
// sessions of one folder share, each with a breakpoint, then the session's
// own text without one, so two sessions of a folder differ only in the last.
test("the session's own system text is a block of its own after the folder's cached one", () => {
  const shared = "Core.\n\n", folder = "Working directory: /w\nInstructions.\n";
  const of = (own: string, marks: { systemSplit?: number; systemOwn?: number }) => anthropicWire.body({ ...req, system: shared + folder + own, ...marks }, ctx).system as any[];
  const at = { systemSplit: shared.length, systemOwn: shared.length + folder.length };
  const a = of("\nArtifacts go in /a/1/.\n", at), b = of("\nArtifacts go in /a/2/.\n", at);
  expect(a.map((x) => [x.text, !!x.cache_control])).toEqual([[shared, true], [folder, true], ["\nArtifacts go in /a/1/.\n", false]]);
  expect(JSON.stringify(a.slice(0, 2))).toBe(JSON.stringify(b.slice(0, 2)));
  // A prompt kept from before the mark was recorded goes as it always did, and a session with no text of its own has no third block.
  expect(of("\nArtifacts go in /a/1/.\n", { systemSplit: shared.length }).map((x) => [x.text.length, !!x.cache_control])).toEqual([[shared.length, true], [folder.length + 24, true]]);
  expect(of("", at).map((x) => x.text)).toEqual([shared, folder]);
  expect(of("own", { systemOwn: (shared + folder).length }).map((x) => [x.text, !!x.cache_control])).toEqual([[shared + folder, true], ["own", false]]);
});

// A freeform tool goes as an OpenAI custom tool and its call round-trips as one.
test("freeform tools are Responses custom tools, except on xAI", () => {
  const tools = [{ name: "exec", description: "run js", input_schema: { type: "object" }, freeform: { syntax: "lark" as const, definition: "start: /.+/" } }];
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "exec", input: { input: "text(1)" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "Script completed" }] },
  ];
  const b = responsesBody({ ...req, messages: history, tools }, ctx, "codex");
  expect(b.tools).toEqual([{ type: "custom", name: "exec", description: "run js", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } }]);
  expect(b.input.slice(2)).toEqual([
    { type: "custom_tool_call", call_id: "c1", name: "exec", input: "text(1)" },
    { type: "custom_tool_call_output", call_id: "c1", output: "Script completed" },
  ]);
  expect(responsesBody({ ...req, messages: history, tools }, ctx, "xai").tools[0].type).toBe("function");
  const p = responsesWire("codex").parser(req, ctx, () => {});
  p.event({ data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "custom_tool_call", call_id: "c2", name: "exec", input: "text(2)" } }) } as any);
  p.event({ data: JSON.stringify({ type: "response.completed", response: { usage: {} } }) } as any);
  expect(p.result().blocks).toEqual([{ type: "tool_use", id: "c2", name: "exec", input: { input: "text(2)" }, origin: "p:m" }]);
});

// GPT's deferred tools on the Responses wire: only the client tool_search is
// declared; its call and answer replay as tool_search_call and a
// tool_search_output loading the named tools (an MCP server's as functions of
// its namespace), and a namespaced call comes back as the tool's own name.
test("deferred tools on the Responses wire: client tool_search, namespaces, round trip", () => {
  const tools = [
    { name: "exec_command", description: "run", input_schema: { type: "object" } },
    { name: "tool_search", description: "find tools", input_schema: { type: "object", properties: { query: { type: "string" } } }, search: true as const },
    { name: "mcp__echo__say", description: "say it", input_schema: { type: "object", properties: { text: { type: "string" } } }, defer: true, namespace: "mcp__echo" },
    { name: "request_secret", description: "ask for a secret", input_schema: { type: "object" }, defer: true },
    { name: "web__websearch", description: "search the web", input_schema: { type: "object" }, defer: true, namespace: "web" },
  ];
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "s1", name: "tool_search", input: { query: "echo" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "s1", content: [{ type: "tool_reference", tool_name: "mcp__echo__say" }, { type: "tool_reference", tool_name: "request_secret" }, { type: "tool_reference", tool_name: "web__websearch" }] }] },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "mcp__echo__say", input: { text: "hi" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "hi" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "w1", name: "web__websearch", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "w1", content: "results" }] },
  ];
  const b = responsesBody({ ...req, messages: history, tools }, ctx, "codex");
  expect(b.tools.map((t: any) => [t.type, t.name ?? null, t.execution ?? null])).toEqual([["function", "exec_command", null], ["tool_search", null, "client"]]);
  expect(b.input.slice(2)).toEqual([
    { type: "tool_search_call", call_id: "s1", execution: "client", status: "completed", arguments: { query: "echo" } },
    {
      type: "tool_search_output", call_id: "s1", execution: "client", status: "completed", tools: [
        { type: "namespace", name: "mcp__echo", description: "Tools in the mcp__echo namespace.", tools: [{ type: "function", name: "say", description: "say it", strict: false, defer_loading: true, parameters: tools[2]!.input_schema }] },
        { type: "function", name: "request_secret", description: "ask for a secret", strict: false, defer_loading: true, parameters: { type: "object" } },
        { type: "function", name: "web__websearch", description: "search the web", strict: false, defer_loading: true, parameters: { type: "object" } },
      ],
    },
    { type: "function_call", call_id: "c1", namespace: "mcp__echo", name: "say", arguments: '{"text":"hi"}' },
    { type: "function_call_output", call_id: "c1", output: "hi" },
    { type: "function_call", call_id: "w1", name: "web__websearch", arguments: "{}" },
    { type: "function_call_output", call_id: "w1", output: "results" },
  ]);
  const parse = (item: any) => {
    const p = responsesWire("codex").parser({ ...req, tools } as any, ctx, () => {});
    p.event({ data: JSON.stringify({ type: "response.output_item.done", output_index: 0, item }) } as any);
    p.event({ data: JSON.stringify({ type: "response.completed", response: { usage: {} } }) } as any);
    return p.result();
  };
  const searched = parse({ type: "tool_search_call", execution: "client", call_id: "s2", status: "completed", arguments: { query: "say", limit: 3 } });
  expect(searched.blocks).toMatchObject([{ type: "tool_use", id: "s2", name: "tool_search", input: { query: "say", limit: 3 } }]);
  expect(searched.stop).toBe("tool_use");
  expect(parse({ type: "function_call", call_id: "c2", namespace: "mcp__echo", name: "say", arguments: "{}" }).blocks).toMatchObject([{ type: "tool_use", name: "mcp__echo__say" }]);
  expect(parse({ type: "function_call", call_id: "c3", namespace: "request_secret", name: "request_secret", arguments: "{}" }).blocks).toMatchObject([{ type: "tool_use", name: "request_secret" }]);
  expect(parse({ type: "function_call", call_id: "c4", name: "web__websearch", arguments: "{}" }).blocks).toMatchObject([{ type: "tool_use", name: "web__websearch" }]);
  // Without a search tool (a route that refused it) nothing changes.
  expect(responsesBody({ ...req, messages: [], tools: tools.slice(0, 1) }, ctx, "codex").tools).toEqual([{ type: "function", name: "exec_command", description: "run", parameters: { type: "object" }, strict: false }]);
});

// A response the provider's policy check stopped (ChatGPT's cyber_policy) is
// the model declining with that category, not a failed request.
test("a policy response.failed on the Responses wire is a refusal with its category", () => {
  const p = responsesWire("codex").parser(req, ctx, () => {});
  p.event({ data: JSON.stringify({ type: "response.output_text.delta", output_index: 0, delta: "partial" }) } as any);
  p.event({ data: JSON.stringify({ type: "response.failed", response: { error: { code: "cyber_policy", message: "This content was flagged for possible cybersecurity risk." } } }) } as any);
  expect(p.finished).toBe(true);
  const r = p.result();
  expect(r.stop).toBe("refusal");
  expect(r.stop_details).toEqual({ category: "cyber_policy", explanation: "This content was flagged for possible cybersecurity risk." });
  for (const code of ["bio_policy", "misalignment_policy_violation"]) {
    const b = responsesWire("codex").parser(req, ctx, () => {});
    b.event({ data: JSON.stringify({ type: "response.failed", response: { error: { code, message: "flagged" } } }) } as any);
    expect(b.result().stop_details).toEqual({ category: code, explanation: "flagged" });
  }
  // A workspace hook's block is not the model declining.
  const h = responsesWire("codex").parser(req, ctx, () => {});
  expect(() => h.event({ data: JSON.stringify({ type: "response.failed", response: { error: { code: "inference_hook_denied", message: "blocked" } } }) } as any)).toThrow("inference_hook_denied");
  // Any other failure still fails the request.
  const q = responsesWire("codex").parser(req, ctx, () => {});
  expect(() => q.event({ data: JSON.stringify({ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } }) } as any)).toThrow("server_error: boom");
});

// A 429 inside a Gemini stream is read as one before it: a day's quota is spent, a minute's limit passes after the wait it states.
test("an in-stream Gemini 429 is a spent quota or a rate, with its wait", () => {
  const fail = (quotaId: string) => {
    const error = { code: 429, status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota. Please retry in 22.9s.", details: [{ violations: [{ quotaId }] }] };
    try { geminiWire().parser(req, ctx, () => {}).event({ data: JSON.stringify({ error }) } as any); } catch (e: any) { return [e.kind, e.retryAfterMs]; }
  };
  expect(fail("GenerateRequestsPerDayPerProjectPerModel")).toEqual(["quota", undefined]);
  expect(fail("GenerateRequestsPerMinutePerProjectPerModel")).toEqual(["rate", 22_900]);
});

test("an in-stream Gemini 503 is a model at capacity, and any other 5xx a server fault", () => {
  const kind = (code: number, status: string, message: string) => {
    try { geminiWire().parser(req, ctx, () => {}).event({ data: JSON.stringify({ error: { code, status, message } }) } as any); } catch (e: any) { return [e.kind, e.status]; }
  };
  expect(kind(503, "UNAVAILABLE", "The model is overloaded. Please try again later.")).toEqual(["overloaded", 503]);
  expect(kind(503, "UNAVAILABLE", "This model is currently experiencing high demand.")).toEqual(["overloaded", 503]);
  expect(kind(500, "INTERNAL", "boom")).toEqual(["server", 500]);
  expect(kind(400, "INVALID_ARGUMENT", "boom")).toEqual(["invalid", 400]);
});

test("a prompt Gemini blocks is a refusal with its reason, not a stream that broke off", async () => {
  const run = (promptFeedback: object) => runEvents(geminiWire(), req, ctx, () => {}, async function* () { yield { data: JSON.stringify({ promptFeedback, usageMetadata: { promptTokenCount: 7 } }) } as any; });
  const r = await run({ blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "not allowed" });
  expect([r.stop, r.stop_details, r.blocks, r.usage.input]).toEqual(["refusal", { category: "PROHIBITED_CONTENT", explanation: "not allowed" }, [], 7]);
  // Feedback that blocks nothing is no end.
  expect(await run({ safetyRatings: [] }).catch((e) => e.kind)).toBe("network");
});

// A failure inside a stream fails the request with its kind and what the stream had counted, whether it comes
// first or after text and half a tool call; nothing of the reply is returned.
test("a failure inside a chat or Responses stream is thrown, typed, with the usage it reported", async () => {
  const chat = (...chunks: unknown[]) => [...chunks.map((c) => JSON.stringify(c)), "[DONE]"];
  const half = { choices: [{ delta: { content: "half", tool_calls: [{ index: 0, id: "c1", function: { name: "Bash", arguments: '{"comm' } }] } }] };
  const usage = { prompt_tokens: 10, completion_tokens: 2 };
  const end = (finish_reason: string, more = {}) => ({ choices: [{ delta: {}, finish_reason }], ...more });
  const u = { input_tokens: 10, output_tokens: 2 };
  const cut = { type: "response.output_text.delta", output_index: 0, delta: "half" };
  const cases: [string, WireCodec, unknown, string[], string, number | undefined][] = [
    ["an error chunk", chatWire(), half, chat({ error: { code: 502, message: "boom" } }), "server", undefined],
    ["an error chunk with its usage", chatWire(), half, chat({ error: { code: "server_error", message: "boom" }, usage }), "server", 10],
    ["an error chunk after the usage", chatWire(), half, chat({ choices: [], usage }, { error: { code: "context_length_exceeded", message: "boom" } }), "context", 10],
    ["a refused request, as the provider test reads it", chatWire(), half, chat({ error: { code: 400, message: "tools are not supported" } }), "invalid", undefined],
    ["a finish that is an error", chatWire(), half, chat(end("error")), "server", undefined],
    ["the same with the usage beside it", chatWire(), half, chat(end("error", { usage })), "server", 10],
    ["the same with the usage after it", chatWire(), half, chat(end("network_error"), { choices: [], usage }), "network", 10],
    ["the same with no last event", chatWire(), half, chat(end("network_error")).slice(0, 1), "network", undefined],
    ["the same with the host's own error", chatWire(), half, chat({ choices: [{ delta: {}, finish_reason: "error", error: { code: 429, message: "boom" } }] }), "rate", undefined],
    ["a failed response", responsesWire("openai"), cut, chat({ type: "response.failed", response: { error: { code: "slow_down", message: "boom" }, usage: u } }), "rate", 10],
    ["a failed response that says nothing", responsesWire("openai"), cut, chat({ type: "response.failed", response: {} }), "server", undefined],
    ["an error event with a status", responsesWire("openai"), cut, chat({ type: "error", status: 503, error: { message: "boom" } }), "overloaded", undefined],
    ["an error event in words", responsesWire("openai"), cut, chat({ type: "error", error: "boom" }), "server", undefined],
    ["an overflow under a policy's code", responsesWire("openai"), cut, chat({ type: "response.failed", response: { error: { code: "invalid_prompt", message: "boom" }, error_type: "context_length_exceeded" } }), "context", undefined],
  ];
  const run = async (codec: WireCodec, data: string[]) => {
    const e: any = await runEvents(codec, req, ctx, () => {}, async function* () { for (const d of data) yield { data: d } as any; }).catch((x) => x);
    return [e.kind, reportedUsage(e)?.input];
  };
  const got: unknown[] = [], want: unknown[] = [];
  for (const [name, codec, before, data, kind, input] of cases) for (const first of [[], [JSON.stringify(before)]]) {
    got.push([name, first.length, ...await run(codec, [...first, ...data])]);
    want.push([name, first.length, kind, input]);
  }
  expect(got).toEqual(want);
});

// A stream that closes before its final event: the text it brought is the reply, and one that brought none is sent again.
test("a stream cut mid-message keeps its text, and one with nothing to keep is a dropped connection", async () => {
  const run = (codec: WireCodec, ...events: object[]) => runEvents(codec, req, ctx, () => {}, async function* () { for (const e of events) yield { data: JSON.stringify(e) } as any; });
  const text = (output_index: number, delta: string) => ({ type: "response.output_text.delta", output_index, delta });
  const done = { type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "output_text", text: "first" }] } };
  const r = await run(responsesWire("openai"), text(0, "fir"), text(0, "st"), done, text(1, "half an "), text(1, "ans"));
  expect([r.stop, r.blocks]).toEqual(["incomplete", [{ type: "text", text: "first" }, { type: "text", text: "half an ans" }]]);
  const nothing: [WireCodec, object[]][] = [
    [responsesWire("openai"), [{ type: "response.reasoning_summary_text.delta", output_index: 0, delta: "thinking" }]],
    [responsesWire("openai"), [{ type: "response.output_item.added", output_index: 0, item: { type: "function_call", name: "Bash" } }, { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"comm' }]],
    [anthropicWire, [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }]],
  ];
  for (const [codec, events] of nothing) expect(await run(codec, ...events).catch((e) => e)).toMatchObject({ kind: "network", retryable: true });
});

test("every other end of a chat stream is an answer, as before", async () => {
  const stop = async (finish_reason: string) => (await runEvents(chatWire(), req, ctx, () => {}, async function* () {
    yield { data: JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason }] }) } as any;
    yield { data: "[DONE]" } as any;
  })).stop;
  expect(await Promise.all(["stop", "length", "content_filter", "sensitive", "tool_calls", "eos"].map(stop))).toEqual(["end_turn", "max_tokens", "refusal", "refusal", "end_turn", "end_turn"]);
});

test("arguments that are not JSON come off every wire as one block, and go back as an empty input", () => {
  const read = (wire: WireCodec, events: any[]) => {
    const p = wire.parser(req, ctx, () => {});
    for (const e of events) p.event({ event: e.type, data: JSON.stringify(e) } as any);
    return p.result().blocks.find((b) => b.type === "tool_use") as any;
  };
  const wires = (args: string) => [
    read(anthropicWire, [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "Bash", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
      { type: "content_block_stop", index: 0 },
    ]),
    read(chatWire({}), [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "Bash", arguments: args } }] }, finish_reason: "tool_calls" }] }]),
    read(responsesWire("openai"), [{ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "c1", name: "Bash", arguments: args } }]),
  ];
  const raw = '{"command":"grep "x" a"}';
  for (const b of wires(raw)) expect(b).toMatchObject({ id: "c1", name: "Bash", input: {}, json: { raw, bad: "quote" } });
  for (const b of wires('{"command":"ls"}')) { expect(b.input).toEqual({ command: "ls" }); expect(b.json).toBeUndefined(); }
  for (const b of wires("null")) { expect(b.input).toEqual({}); expect(b.json).toBeUndefined(); }

  // The text beside the call reaches no provider; an input an older build stored is sent as it was.
  const sent = (input: any, json?: any) => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input, ...(json ? { json } : {}) }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "refused", is_error: true }] },
    ];
    const r = { ...req, messages };
    return [anthropicWire.body(r, ctx), chatWire({}).body(r, ctx), responsesBody(r, ctx, "openai"), geminiBody(r, ctx)].map((b) => JSON.stringify(b));
  };
  expect(sent({}, { raw, bad: "quote" })).toEqual(sent({}));
  for (const body of sent({ _raw: raw })) expect(body).toContain("_raw");
});

test("the chat wire sends one user message, not two, around a reply that held only thinking", () => {
  const user = (...content: any[]): Message => ({ role: "user", content });
  const text = (t: string) => ({ type: "text", text: t });
  const thought: Message = { role: "assistant", content: [{ type: "thinking", thinking: "hm", origin: "p:m" }] };
  const image = { type: "image", media_type: "image/png", data: "AAAA" };
  const call: Message = { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Read", input: {} }] };
  const url = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const sent = (messages: Message[], o = {}) => chatWire(o).body({ ...req, messages }, { origin: "p:m", sessionKey: "k", efforts: [] }).messages.slice(1);
  for (const o of [{}, { replayReasoning: true }]) expect(sent([user(text("do it")), thought, user(text("go on"))], o)).toEqual([{ role: "user", content: "do it\ngo on" }]);
  expect(sent([user(text("look"), image), thought, user(text("go on"))])).toEqual([{ role: "user", content: [text("look"), url, text("go on")] }]);
  expect(sent([user(text("do it")), thought, user(text("look"), image)])).toEqual([{ role: "user", content: [text("do it"), text("look"), url] }]);
  // After a tool result the user message stands alone.
  expect(sent([user(text("do it")), call, user({ type: "tool_result", tool_use_id: "c1", content: "ok" }), thought, user(text("go on"))]).map((m: any) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
});
