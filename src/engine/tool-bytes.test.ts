import { expect, test } from "bun:test";
import type { Message, ToolResultBlock } from "../core/types.ts";
import type { ProviderRequest, ToolSpec } from "../providers/types.ts";
import { anthropicBody } from "../providers/wires/anthropic.ts";
import { chatBody } from "../providers/wires/chat.ts";
import { geminiBody } from "../providers/wires/gemini.ts";
import { responsesBody } from "../providers/wires/responses.ts";
import { newlyLoadedBytes, toolsBytes } from "./tool-bytes.ts";

test("the prefix estimate counts only declarations the wire puts in the prompt", () => {
  const ctx = { origin: "test:fixture", sessionKey: "test", efforts: [] };
  const tool: ToolSpec = { name: "read", description: "Lire un fichier 日本語", input_schema: { type: "object", properties: {} } };
  const deferred = { ...tool, name: "mcp__notes__get", defer: true };
  const search: ToolSpec = { ...tool, name: "tool_search", search: true };
  const count = (decls?: unknown[]) => decls?.length ? Buffer.byteLength(JSON.stringify(decls)) : 0;
  for (const tools of [[], [deferred], [tool, deferred], [search, tool, deferred]]) {
    const req: ProviderRequest = { model: "fixture", system: "", messages: [], tools, cache: false, signal: new AbortController().signal };
    expect(toolsBytes(tools, { wire: "anthropic_messages" })).toBe(count(anthropicBody(req, ctx).tools?.filter((t: { defer_loading?: boolean }) => !t.defer_loading)));
    expect(toolsBytes(tools, { wire: "chat_completions" })).toBe(count(chatBody(req, ctx).tools));
    expect(toolsBytes(tools, { wire: "gemini_generate_content" })).toBe(count(geminiBody(req, ctx).tools));
    for (const dialect of ["openai", "codex", "xai", "compat"] as const) {
      expect(toolsBytes(tools, { wire: "openai_responses", responsesDialect: dialect })).toBe(count(responsesBody(req, ctx, dialect).tools));
    }
  }
});

test("Responses preflight counts the namespace on each new search output and skips ordinary tool results", () => {
  const schema = { type: "object", properties: { note: { type: "string", description: "日本語" } } };
  const search: ToolSpec = { name: "tool_search", description: "Find tools.", input_schema: schema, search: true };
  const deferred: ToolSpec = { name: "mcp__notes__read", namespace: "mcp__notes", description: "Read a note.", input_schema: schema, defer: true };
  const tools = [search, deferred];
  const references = [{ type: "tool_reference" as const, tool_name: deferred.name }];
  const output = (id: string): ToolResultBlock => ({ type: "tool_result", tool_use_id: id, content: references });
  const first = output("first"), second = output("second");
  const step = (name: string, result: ToolResultBlock): Message[] => [
    { role: "assistant", content: [{ type: "tool_use", id: result.tool_use_id, name, input: {} }] },
    { role: "user", content: [result] },
  ];
  const messages = [...step(search.name, first), ...step(search.name, second), ...step("other", output("third"))];
  const route = { wire: "openai_responses" as const };
  const req: ProviderRequest = { model: "fixture", system: "", messages, tools, signal: new AbortController().signal };
  const body = responsesBody(req, { origin: "test:fixture", sessionKey: "test", efforts: [] }, "openai");
  const outputs = body.input.filter((b: { type: string }) => b.type === "tool_search_output");
  expect(outputs).toHaveLength(2);
  expect(outputs[0].tools[0].type).toBe("namespace");
  const bytes = Buffer.byteLength(JSON.stringify(outputs[0].tools)) - Buffer.byteLength(JSON.stringify(references));
  expect(newlyLoadedBytes(tools, route, messages, () => new Set())).toBe(2 * bytes);
  expect(newlyLoadedBytes(tools, route, messages, () => new Set([first]))).toBe(bytes);
  expect(newlyLoadedBytes(tools, route, structuredClone(messages), () => new Set([first, second]))).toBe(0);
  expect(newlyLoadedBytes([deferred], route, messages, () => new Set())).toBe(0);
});
