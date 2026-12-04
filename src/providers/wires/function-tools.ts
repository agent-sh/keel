import type { ToolSpec } from "../types.ts";

export function anthropicTool(t: ToolSpec) {
  return {
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
    ...(t.defer ? { defer_loading: true } : { eager_input_streaming: true }),
  };
}

export function chatTool(t: ToolSpec) {
  return { type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } };
}

export function geminiTool(t: ToolSpec) {
  return { name: t.name, description: t.description, parametersJsonSchema: t.input_schema };
}

export function geminiTools(tools: ToolSpec[]) {
  return [{ functionDeclarations: tools.map(geminiTool) }];
}
