// Each family's search and call tools reach MCP servers and deferred built-ins.
// Only the schemas a search finds enter its result. Grok receives grouped JSON.
import { mcpInvocation } from "../core/mcp-call.ts";
import { registerHooks } from "../engine/hooks.ts";
import { catalogSources, catalogTools, judgedOf, registerCatalog, toolScorer, stale, surfaced, turnedOff, unavailableNote, type CatalogTool, type Judged } from "../tools/catalog.ts";
export { score } from "../tools/catalog.ts";
import { registerShared } from "../tools/registry.ts";
import { nativeName } from "../tools/defer.ts";
import { OUTPUT_CAP, saveSpill } from "../tools/spill.ts";
import { fail, ok, type Tool } from "../tools/types.ts";
import { grokUse } from "../tools/grok-input.ts";
import { resourceText, type McpManager } from "./manager.ts";
import { toOutput } from "./result.ts";

const oneLine = (s: string, n = 160) => {
  const l = s.replace(/\s+/g, " ").trim();
  return l.length > n ? l.slice(0, n - 1) + "…" : l;
};

function compactSchema(s: Record<string, unknown>) {
  const { $schema, ...rest } = s as any;
  return JSON.stringify(rest);
}

function searchHits(all: CatalogTool[], query: string) {
  if (query.startsWith("select:")) {
    const hits = query.slice(7).split(",").flatMap((name) => toolsNamed(all, name.trim()));
    return [...new Set(hits)].map((tool) => ({ tool, score: 1000 }));
  }
  const score = toolScorer(query);
  return all.map((tool) => ({ tool, score: score(tool) })).filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || a.tool.qualified.localeCompare(b.tool.qualified));
}

const SearchTools: Tool = {
  name: "search_tools",
  families: ["claude", "gpt", "gemini", "other"],
  readOnly: true,
  description:
    "Find tools that are not loaded yet: MCP servers' tools and built-ins (web fetch and search, MCP resources and prompts). " +
    'Returns matching tool names with their input schemas; run one with mcp_call. Query by words ("github issue", "browser click"), ' +
    'or "select:name1,name2" for exact names. An empty query lists the servers.',
  input_schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords, an input parameter name, or select:<names>" },
      limit: { type: "number", description: "Hits to return (default 5, max 20)" },
      offset: { type: "number", description: "Skip this many hits (for the next page)" },
    },
    required: ["query"],
    additionalProperties: false,
  },
  async run(input, ctx) {
    const query = String(input.query ?? "");
    const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 20);
    const offset = Math.max(Number(input.offset) || 0, 0);
    const all = (await catalogTools(ctx?.sessionId)).filter((t) => !t.hidden);
    const pending = catalogSources(ctx?.sessionId).flatMap((s) => s.pending?.() ?? []);
    const down = unavailableNote(ctx?.sessionId);
    const note = (pending.length ? `\nStill connecting: ${pending.join(", ")}; search again shortly for their tools.` : "") + (down ? `\n${down}` : "");
    if (!query.trim()) {
      const by = new Map<string, number>();
      for (const t of all) by.set(t.server, (by.get(t.server) ?? 0) + 1);
      const lines = [...by].sort().map(([s, n]) => `${s}: ${n} tool${n > 1 ? "s" : ""}`);
      return ok(`${all.length} tools on ${by.size} servers:\n${lines.join("\n")}${note}\nSearch with words to see tools and schemas.`);
    }
    const hits = searchHits(all, query);
    const page = hits.slice(offset, offset + limit).map((h) => h.tool);
    surfaced(page, ctx?.sessionId);
    if (!page.length) return ok(`No tool matches "${query}"${offset ? ` at offset ${offset}` : ""} among ${all.length}.${note}`);
    const more = hits.length > offset + limit ? `\n${hits.length - offset - limit} more: search again with offset ${offset + limit}.` : "";
    const body = page.map((t) => `${t.qualified}: ${oneLine(t.description)}\n  input: ${compactSchema(t.input_schema)}`).join("\n");
    return ok(`${page.length} of ${hits.length} matching tools. Run one with mcp_call {"tool": "<name>", "arguments": {...}}.\n\n${body}${more}${note}`);
  },
};

// Grok Build 1.0.97 returns JSON grouped by server. A program can use tool_name
// directly, including when a single query returns tools from several servers.
const GrokSearch: Tool = {
  name: "search_tool", families: ["grok"], readOnly: true, resultCap: OUTPUT_CAP,
  description: 'Find deferred tools by keyword or select:<names>. Returns JSON with matching tool_name and input_schema grouped by server. In run_code, {result:"structured",pointer:"/results/0/tools/0/input_schema"} selects from the full search. Call a hit with use_tool({tool_name, tool_input}), or tools[hit.tool_name](args) in run_code. Partial status means servers are still connecting.',
  input_schema: {
    type: "object", required: ["query"], properties: {
      query: { type: "string", description: "Keywords for the server and action, or select:<names>." },
      limit: { type: ["integer", "null"], minimum: 0, maximum: 255, default: 5 },
    },
  },
  async run(input, ctx) {
    const query = String(input.query).trim();
    const limit = Number(input.limit ?? 5);
    if (!Number.isInteger(limit) || limit < 0 || limit > 255) return fail("limit must be a whole number from 0 to 255.");
    const all = (await catalogTools(ctx.sessionId)).filter((t) => !t.hidden);
    const hits = query && limit ? searchHits(all, query).slice(0, limit) : [];
    const pending = catalogSources(ctx.sessionId).flatMap((s) => s.pending?.() ?? []);
    const note = [pending.length ? `Still connecting: ${pending.join(", ")}.` : "", unavailableNote(ctx.sessionId)].filter(Boolean).join(" ") || null;
    const keys = { total_hidden_tools: all.length, status: pending.length ? "partial" : "ready" };
    const rows = hits.map(({ tool, score }) => ({
      server: tool.server, hit: { tool_name: tool.qualified, description: tool.description, score, input_schema: tool.input_schema },
    }));
    const group = (items: typeof rows, note: string | null, result_file?: string) => ({
      results: [...Map.groupBy(items, (r) => r.server)].map(([server, group]) => ({ server, tools: group.map((r) => r.hit) })),
      ...keys, note, result_file,
    });
    const page = group(rows, note);
    surfaced(hits.map((h) => h.tool), ctx.sessionId);
    if (ctx.programResult?.format === "structured") return toOutput({ structuredContent: page }, ctx, "search_tool");
    const full = JSON.stringify(page);
    if (full.length <= OUTPUT_CAP) return ok(full);
    const saved = await saveSpill(full, ctx.spillDir, "search_tool");
    const overflow = `${note ? oneLine(note, 1000) + " " : ""}Full search results are in result_file.`;
    let room = OUTPUT_CAP - JSON.stringify(group([], overflow, saved.path)).length;
    const inline = rows.filter(({ server, hit }) => {
      // Charging the server wrapper for every hit is an upper bound even for escaped names.
      const chars = JSON.stringify({ server, tools: [hit] }).length + 1;
      if (chars > room) return false;
      room -= chars;
      return true;
    });
    return ok(JSON.stringify(group(inline, overflow, saved.path)));
  },
};

// A tool by the name a call gives: its full name (server__tool), the name it
// loads by where tools load natively (mcp__server__tool, which instructions and
// hooks name), or its own name on its server.
function toolsNamed(all: CatalogTool[], name: string): CatalogTool[] {
  const full = all.find((x) => x.qualified === name) ?? all.find((x) => x.mcp && `mcp__${x.qualified}` === name);
  if (full) return [full];
  // The shared source takes precedence when an editor also supplies that
  // qualified name. Different qualified names are choices for the caller.
  const choices = new Map<string, CatalogTool>();
  for (const t of all) if (t.name === name && !choices.has(t.qualified)) choices.set(t.qualified, t);
  return [...choices.values()].sort((a, b) => a.qualified.localeCompare(b.qualified));
}

function resolveCall(all: CatalogTool[], name: string, session?: string): CatalogTool | string {
  const choices = toolsNamed(all, name);
  if (!choices.length) return unknownTool(name, all, session);
  if (choices.length === 1) return choices[0]!;
  const names = choices.slice(0, 5).map((t) => t.qualified).join(", ");
  const more = choices.length > 5 ? ` and ${choices.length - 5} more` : "";
  return `Several servers offer ${name}. Choose its full name (${names}${more}).`;
}

function unknownTool(name: string, all: CatalogTool[], session?: string): string {
  const off = turnedOff(name, session);
  if (off) return `${name} is not available: ${off}.`;
  const score = toolScorer(name.replace(/__/g, " "));
  const near = all.map((x) => ({ x, s: score(x) })).filter((h) => h.s > 0).sort((a, b) => b.s - a.s).slice(0, 3);
  const pending = catalogSources(session).flatMap((s) => s.pending?.() ?? []);
  const down = unavailableNote(session);
  return `No tool named ${name}.${near.length ? ` Closest: ${near.map((h) => h.x.qualified).join(", ")}.` : ""}${pending.length ? ` Still connecting: ${pending.join(", ")}; search again shortly.` : ""}${down ? ` ${down}` : ""} Use your tool search to find the name.`;
}

// What the gate judged for a call: if the server is reloaded while the card
// waits and the tool changes, the owner's answer was for another tool.
const judged = new WeakMap<object, Judged>();

function dispatch(via: "mcp_call" | "use_tool"): Pick<Tool, "target" | "run"> {
  async function lookup(input: any, session?: string) {
    const { name, args } = mcpInvocation(via, input)!;
    // Hooks and programmatic callers can supply a fresh envelope. Validate it
    // before resolving the target, including on the last lookup before the RPC.
    const form = via === "use_tool" ? grokUse(input) : undefined;
    const problem = form && ("error" in form ? form.error : "path" in form ? "Read the MCP input file through the session before dispatch." : undefined);
    const tool = problem ?? resolveCall(await catalogTools(session), name, session);
    return { name, args, tool };
  }
  return {
    async target(input, session) {
      const { name, args, tool: t } = await lookup(input, session);
      if (typeof t === "string") return { name, readOnly: false, input: args, cls: { kind: "refused" as const, why: t } };
      const j = judgedOf(t);
      if (input && typeof input === "object") judged.set(input, j);
      return { name: t.qualified, readOnly: !!t.readOnly, input: args, source: t.source, shape: j.shape, cls: t.judge ? await t.judge(args) : undefined };
    },
    async run(input, ctx) {
      const { args, tool: t } = await lookup(input, ctx?.sessionId);
      if (typeof t === "string") return fail(t);
      const why = stale(judged.get(input), t, t.qualified, "Search for it again");
      if (why) return fail(why);
      if (typeof args !== "object" || Array.isArray(args)) return fail("arguments must be an object.");
      const required: string[] = (t.input_schema as any).required ?? [];
      const missing = required.filter((k) => (args as any)[k] === undefined);
      if (missing.length) return fail(`${t.qualified} needs ${missing.join(", ")}. Input schema: ${compactSchema(t.input_schema)}`);
      const deny = ctx.authorizationError?.();
      if (deny) return fail(deny);
      return t.run(args, ctx);
    },
  };
}

const McpCall: Tool = {
  name: "mcp_call", families: ["claude", "gpt", "gemini", "other"], readOnly: false,
  description: "Run a discovered tool by its full name (server__tool), with its arguments as an object.",
  input_schema: {
    type: "object",
    properties: {
      tool: { type: "string", description: "Full tool name from your search, e.g. github__create_issue" },
      arguments: { type: "object", description: "The tool's arguments, per its input schema" },
    },
    required: ["tool"],
    additionalProperties: false,
  },
  ...dispatch("mcp_call"),
};

const GrokUse: Tool = {
  name: "use_tool", families: ["grok"], readOnly: false,
  description: "Call a discovered tool. Give tool_name with tool_input (an object) or tool_input_file (a path to its arguments), or file (a path to an object with tool_name and tool_input). Files must be complete UTF-8 JSON, up to 8 MiB. The session checks the read and the resolved tool call.",
  input_schema: {
    type: "object", additionalProperties: false,
    properties: {
      tool_name: { type: "string" }, tool_input: { type: "object", additionalProperties: true },
      tool_input_file: { type: "string", minLength: 1 }, file: { type: "string", minLength: 1 },
    },
    oneOf: [
      { required: ["tool_name", "tool_input"], maxProperties: 2 },
      { required: ["tool_name", "tool_input_file"], maxProperties: 2 },
      { required: ["file"], maxProperties: 1 },
    ],
  },
  ...dispatch("use_tool"),
};

// Catalog metadata, resources and prompts under the deferred group "mcp".
function builtins(m: McpManager): CatalogTool[] {
  const t = (name: string, description: string, properties: Record<string, unknown>, required: string[], run: CatalogTool["run"]): CatalogTool => ({
    server: "mcp", name, qualified: `mcp__${name}`, description, readOnly: true,
    input_schema: { type: "object", properties, required, additionalProperties: false }, run,
  });
  const offering = async (cap: "resources" | "prompts") => {
    return m.capable(cap);
  };
  // A server a session may not reach (memory off, for the store's) is refused before it is asked.
  const guard = async (f: () => Promise<string>, server?: unknown, ctx?: { sessionId?: string }) => {
    const no = typeof server === "string" ? m.refusal(server, ctx?.sessionId) : undefined;
    if (no) return fail(no);
    try { return ok(await f()); } catch (e) { return fail((e as Error).message); }
  };
  return [
    t("get_output_schema", "Look up the JSON Schema for the structured result of an MCP tool by its listed name. Returns JSON null if the tool has no declared output schema.",
      { tool: { type: "string", description: "Qualified tool name from tool search." } }, ["tool"], async (input, ctx) => {
        const all = (await catalogTools(ctx.sessionId)).filter((t) => t.mcp && !t.hidden);
        const name = String(input.tool);
        const tool = all.find((t) => t.qualified === name) ?? all.find((t) => nativeName(t) === name);
        if (!tool) return fail(unknownTool(name, all, ctx.sessionId));
        return toOutput({ structuredContent: tool.output_schema ?? null }, ctx, "mcp__get_output_schema");
      }),
    t("list_resources", "List the resources an MCP server exposes (by URI), or which servers offer resources when no server is given.",
      { server: { type: "string" } }, [], (i, ctx) => guard(async () => {
        if (!i.server) {
          const s = await offering("resources");
          return s.length ? `Servers with resources: ${s.join(", ")}` : "No connected server offers resources.";
        }
        const r = await m.resources(i.server);
        const all = [...r.resources.items, ...r.templates.items];
        const lines = all.map((x: any) => `${x.uri ?? x.uriTemplate}  ${x.name ?? ""}${x.description ? `: ${oneLine(x.description, 100)}` : ""}`);
        // A page that failed after others says so; only a list the bound stopped was cut.
        for (const [what, h] of [["resources", r.resources], ["templates", r.templates]] as const) {
          if (h.error) lines.push(h.items.length ? `(listing more ${what} failed after ${h.items.length}: ${h.error})` : `(listing the ${what} failed: ${h.error})`);
          else if (h.next !== undefined) lines.push(`(the ${what} were cut at 50 pages: more may exist)`);
        }
        return lines.length ? lines.join("\n") : `${i.server} lists no resources.`;
      }, i.server, ctx)),
    t("read_resource", "Read one resource of an MCP server as text.", { server: { type: "string" }, uri: { type: "string" } }, ["server", "uri"],
      (i, ctx) => guard(async () => resourceText(await m.readResource(i.server, i.uri)), i.server, ctx)),
    t("list_prompts", "List the prompt templates an MCP server publishes, or which servers offer prompts when no server is given.",
      { server: { type: "string" } }, [], (i, ctx) => guard(async () => {
        if (!i.server) {
          const s = await offering("prompts");
          return s.length ? `Servers with prompts: ${s.join(", ")}` : "No connected server offers prompts.";
        }
        const p = await m.prompts(i.server);
        return p.length ? p.map((x: any) => `${x.name}${x.arguments?.length ? `(${x.arguments.map((a: any) => a.name + (a.required ? "" : "?")).join(", ")})` : ""}${x.description ? `: ${oneLine(x.description, 100)}` : ""}`).join("\n") : `${i.server} publishes no prompts.`;
      }, i.server, ctx)),
    t("get_prompt", "Get one prompt of an MCP server with its arguments filled in.",
      { server: { type: "string" }, name: { type: "string" }, arguments: { type: "object" } }, ["server", "name"],
      (i, ctx) => guard(() => m.getPrompt(i.server, i.name, i.arguments ?? {}), i.server, ctx)),
  ];
}

// How long a session's first request waits for a server that has never
// connected under its config (its instructions are not known yet): Codex's
// default startup wait for an MCP server. A server seen before is not waited
// for: its last published instructions are used.
const FIRST_CONNECT_WAIT_MS = 10_000;

export function installMcpTools(m: McpManager) {
  registerShared(SearchTools, GrokSearch, McpCall, GrokUse);
  registerCatalog({ name: "mcp", tools: async () => builtins(m) });
  // One frozen line per session so the model knows the servers exist.
  registerHooks({
    // The servers and what they published are the owner's side of the block (hooks.ts SystemBlock).
    system: async (session) => {
      const s = await m.configured(FIRST_CONNECT_WAIT_MS, session.id);
      const lines = s.map((x) => `- ${x.name}${x.same_as ? `: same as ${x.same_as}` : x.instructions ? `: ${oneLine(x.instructions, 200)}` : ""}`);
      return {
        name: "MCP servers are connected", data: lines.join("\n"),
        text: s.length ? `MCP servers are connected; find their deferred tools with the tool search offered in this session:\n${lines.join("\n")}` : "",
      };
    },
  });
}
