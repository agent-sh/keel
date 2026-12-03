// Grok Build's file forms of use_tool. The file read and the resolved MCP call
// have separate permissions. Only the latter's result enters model history.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { vault } from "../safety/secrets.ts";
import { fileOf, fileId, hold } from "./files.ts";
import { fail, ok, type Tool, type ToolContext } from "./types.ts";

export const inputFileWire = "grok:read_tool_input";
const maxBytes = 8 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const named = (value: unknown): value is string => typeof value === "string" && !!value.trim();
export type InlineUse = { tool_name: string; tool_input: Record<string, unknown> };
type FileUse = { path: string; tool?: string };
const formError = "use_tool needs exactly one form: tool_name with tool_input (an object), tool_name with tool_input_file (a path), or file (a path).";

export function grokUse(input: unknown): InlineUse | FileUse | { error: string } {
  if (object(input)) {
    const keys = Object.keys(input).length;
    if (keys === 1 && named(input.file)) return { path: input.file };
    if (keys === 2 && named(input.tool_name)) {
      if (object(input.tool_input)) return { tool_name: input.tool_name, tool_input: input.tool_input };
      if (named(input.tool_input_file)) return { path: input.tool_input_file, tool: input.tool_name };
    }
  }
  return { error: formError };
}

export function fileInvocation(form: FileUse, text: string): InlineUse | { error: string } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { error: "The MCP input file must contain complete JSON." }; }
  if (form.tool) return object(value) ? { tool_name: form.tool, tool_input: value } : { error: "tool_input_file must contain a JSON object." };
  const call = grokUse(value);
  return "tool_input" in call ? call : { error: "file must contain a JSON object with tool_name and tool_input." };
}

// The ordinary reader pages text for a model. This variant reads one complete
// UTF-8 document under the same file permission, through its held descriptor.
export function argumentReader(reader: Tool): Tool {
  return { ...reader, peerName: inputFileWire, run: readArguments };
}

async function readArguments(input: unknown, ctx: ToolContext) {
  if (!object(input) || !named(input.target_file) || Object.keys(input).length !== 1) return fail("MCP arguments need a whole-file read with target_file alone.");
  const at = fileOf(input, "target_file", ctx);
  if ("error" in at) return fail(at.error);
  const expected = ctx.looked && at.p in ctx.looked ? ctx.looked[at.p] : fileId(at.p);
  const held = await hold(at.p, ctx, "read");
  if ("refused" in held) return fail(held.refused);
  try {
    if (!held.existed) return fail(`MCP input file was not found: ${at.p}`);
    const fh = await open(held.io, constants.O_RDONLY | constants.O_NONBLOCK | (held.io === held.path ? constants.O_NOFOLLOW : 0));
    try {
      const st = await fh.stat();
      if (!st.isFile()) return fail("MCP input must be a regular file.");
      if (expected !== `${st.dev}:${st.ino}`) return fail("The MCP input file changed since the read was checked. Try the call again.");
      if (st.size > maxBytes) return fail("MCP input files may be at most 8 MiB.");
      const data = Buffer.allocUnsafe(st.size + 1);
      let used = 0;
      while (used < data.length) {
        ctx.signal.throwIfAborted();
        const deny = ctx.authorizationError?.();
        if (deny) return fail(deny);
        const { bytesRead } = await fh.read(data, used, data.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const end = await fh.stat();
      if (used !== st.size || end.size !== st.size || end.mtimeMs !== st.mtimeMs || end.ctimeMs !== st.ctimeMs) return fail("The MCP input file changed during the read. Try the call again.");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, used)); }
      catch { return fail("The MCP input file must be UTF-8."); }
      // Apply the file reader's secret handling on the machine that owns
      // the file, before the arguments reach a peer, a hook or an MCP server.
      const safe = vault.redact(text, ctx.sessionId, "output");
      if (!safe.includes("\\")) return ok(safe);
      // Escaped strings can spell a known value only after JSON decoding.
      try {
        const value = JSON.parse(safe, (_, v) => typeof v === "string" ? vault.redact(v, ctx.sessionId, "output") : v);
        return ok(JSON.stringify(vault.mask(value)));
      } catch { return fail("The MCP input file must contain complete JSON."); }
    } finally { await fh.close(); }
  } catch (e) { return fail(`Could not read the MCP input file: ${(e as Error).message}`); }
  finally { held.close(); }
}
