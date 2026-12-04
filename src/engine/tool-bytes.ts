import type { Provider, ToolSpec } from "../providers/types.ts";
import { anthropicTool, chatTool, geminiTool, geminiTools } from "../providers/wires/function-tools.ts";
import { responsesLoadedFunction, responsesToolDefinition } from "../providers/wires/responses.ts";
import { utf8Bytes } from "./compact.ts";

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
