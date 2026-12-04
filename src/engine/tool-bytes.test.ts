import { expect, test } from "bun:test";
import type { ProviderRequest, ToolSpec } from "../providers/types.ts";
import { anthropicBody } from "../providers/wires/anthropic.ts";
import { chatBody } from "../providers/wires/chat.ts";
import { geminiBody } from "../providers/wires/gemini.ts";
import { responsesBody } from "../providers/wires/responses.ts";
import { toolsBytes } from "./tool-bytes.ts";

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
