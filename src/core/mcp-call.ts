// MCP dispatchers use the same catalog and approval, with the argument names
// of the model's harness. These fields also identify calls in stored history.
const legacy = { name: "tool", args: "arguments" } as const;
const grok = { name: "tool_name", args: "tool_input" } as const;

export function mcpFields(via: unknown, legacyName = "mcp_call") {
  if (via === "use_tool") return grok;
  if (via === legacyName) return legacy;
  return undefined;
}

export function mcpInvocation(via: unknown, input: any, legacyName = "mcp_call") {
  const fields = mcpFields(via, legacyName);
  return fields && { name: String(input?.[fields.name] ?? ""), args: input?.[fields.args] ?? {} };
}
