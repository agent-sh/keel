import type { Provider, ToolSpec } from "../providers/types.ts";
import type { Message, StoredEvent, ToolResultBlock, Usage } from "../core/types.ts";
import { anthropicTool, chatTool, geminiTool, geminiTools } from "../providers/wires/function-tools.ts";
import { responsesLoadedFunction, responsesLoadedTools, responsesToolDefinition, toolLookup } from "../providers/wires/responses.ts";
import { utf8Bytes } from "./compact.ts";
import { modelResults } from "./terminal-result.ts";

type Route = Pick<Provider, "wire" | "responsesDialect">;

export function defersTools(tools: ToolSpec[], { wire }: Route): boolean {
  if (wire === "openai_responses") return tools.some((t) => t.search);
  return wire === "anthropic_messages" || !wire;
}

// One definition's share in the inspector. A Responses search loads a function
// under its namespace, which can give it a different name from a top-level tool.
export function toolDefinition(t: ToolSpec, route: Route, loaded: boolean) {
  switch (route.wire) {
    case "anthropic_messages": return anthropicTool(t);
    case "chat_completions": return chatTool(t);
    case "gemini_generate_content": return geminiTool(t);
    case "openai_responses": return loaded ? responsesLoadedFunction(t) : responsesToolDefinition(t, route.responsesDialect ?? "openai");
    default: return [t.name, t.description, t.input_schema];
  }
}

// The top-level tools in the model's prompt. Anthropic cache breakpoints are
// request metadata. A search result's loaded definitions belong to the history.
export function toolsBytes(tools: ToolSpec[], route: Route): number {
  const eager = defersTools(tools, route) ? tools.filter((t) => !t.defer) : tools;
  if (!eager.length) return 0;
  const definitions = route.wire === "gemini_generate_content" ? geminiTools(eager) : eager.map((t) => toolDefinition(t, route, false));
  return utf8Bytes(JSON.stringify(definitions));
}

// Responses expands references in the output of a matched search call.
// Messages expands the tool_reference blocks inline in the conversation.
function searchResults(messages: readonly Message[], search?: string): ToolResultBlock[] {
  const results: ToolResultBlock[] = [];
  const calls = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant") {
      if (search) for (const b of m.content) if (b.type === "tool_use" && b.name === search) calls.add(b.id);
      continue;
    }
    for (const b of m.content) {
      if (b.type !== "tool_result" || typeof b.content === "string" || (search && !calls.has(b.tool_use_id))) continue;
      if (b.content.some((c) => c.type === "tool_reference")) results.push(b);
    }
  }
  return results;
}

export function measuredSearchResults(events: readonly StoredEvent[], base: Message[], usage: Usage | undefined, search?: string): Set<ToolResultBlock> {
  const prior = new Set<ToolResultBlock>();
  if (!usage) return prior;
  const at = events.findLastIndex((e) => e.kind === "assistant" && e.data.usage === usage);
  if (at < 0) return prior;
  // The projected history has dropped orphaned and cleared references. Its
  // real results share the stored block objects, including after an import.
  for (const result of searchResults(base, search)) prior.add(result);
  for (let i = at + 1; i < events.length; i++) {
    const event = events[i]!;
    if (event.kind === "tool_result") for (const r of modelResults(event.data)) prior.delete(r);
  }
  return prior;
}

// A measured input already includes the definitions loaded up to that reply.
// Size only additional definitions actually present in the fitted catalog.
// Look up the measured results only when the request carries references.
export function newlyLoadedBytes(tools: ToolSpec[], route: Route, messages: Message[], measured: (search?: string) => Set<ToolResultBlock>): number {
  const search = route.wire === "openai_responses" ? tools.find((t) => t.search)?.name : undefined;
  if (!search && route.wire !== "anthropic_messages") return 0;
  const current = searchResults(messages, search);
  if (!current.length) return 0;
  const prior = measured(search);
  const added = current.filter((r) => !prior.delete(r));
  // The history normally reuses its stored blocks. Only a new or replaced
  // result needs a lookup and serialization, regardless of the catalog size.
  if (!added.length && !prior.size) return 0;
  const find = toolLookup(tools, true);
  const expansion = (r: ToolResultBlock) => {
    const refs = typeof r.content === "string" ? [] : r.content.filter((c) => c.type === "tool_reference");
    const names = refs.map((c) => c.tool_name);
    const definitions = search ? responsesLoadedTools(find, names) : names.flatMap((name) => {
      const tool = find(name);
      return tool ? [anthropicTool(tool)] : [];
    });
    if (!definitions.length) return 0;
    // The history's byte count already includes the names at these positions.
    return utf8Bytes(JSON.stringify(definitions)) - utf8Bytes(JSON.stringify(refs));
  };
  let bytes = 0;
  for (const r of added) bytes += expansion(r);
  for (const r of prior) bytes -= expansion(r);
  return Math.max(0, bytes);
}
