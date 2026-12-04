import { derived } from "../core/message-facts.ts";
import { toolKind } from "../core/tool-line.ts";
import type { ToolResultBlock } from "../core/types.ts";

// SGR selects the terminal's colors and type style. Leave other controls, hyperlinks,
// whitespace and printed escape notation alone: they can carry information of their own.
const SGR = /\x1b\[[0-9;:]*m/g;

// A native shell returns one string. Mark it when recorded so results already sent by
// older builds keep their exact provider cache prefix, including after a restart.
export function hasTerminalStyle(name: string, result: ToolResultBlock): boolean {
  if (typeof result.content !== "string" || !result.content.includes("\x1b[")) return false;
  const kind = toolKind(result.resolved_as ?? name);
  return (kind === "shell" || kind === "stdin") && result.content.search(SGR) >= 0;
}

// The transcript owns the original. The request and its context-size estimate share
// one plain result per stored body. The marker names the result if an event holds several.
export function modelResults(data: { results?: ToolResultBlock[]; terminal_sgr?: string }): ToolResultBlock[] {
  const results = data.results ?? [];
  if (!data.terminal_sgr) return results;
  return results.map(r => {
    if (r.tool_use_id !== data.terminal_sgr || typeof r.content !== "string") return r;
    const text = r.content;
    return derived(r, "without-sgr", () => ({ ...r, content: text.replace(SGR, "") }));
  });
}
