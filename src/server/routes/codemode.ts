// Code mode: the run_code tool, and the calls each program made, kept so the
// owner's page shows them under the program (live, and after a reload). The
// model's context holds only the program and what it printed.
import { registerHooks } from "../../engine/hooks.ts";
import { registerShared } from "../../tools/registry.ts";
import { RUN_CODE, resultText, runCodeTool, type CodeCall } from "../../tools/codemode.ts";
import { CODE_PREVIEW_LIMIT, foldedShellOutput } from "../../core/error-line.ts";
import { gptShellStatus, isGptShell, taskCheckNotice } from "../../core/tool-line.ts";
import type { Deps, RouteModule } from "../app.ts";
import { readsOf } from "../reads.ts";
import { join } from "node:path";
import { codeJobState } from "../../tools/jobs.ts";

// A folded program needs only an ordinary successful call's identity and position.
// Recorded diagnostics can fetch the selected log on demand.
const recordedShell = `(data ->> '$.tool' IN ('exec_command', 'write_stdin')
  AND data ->> '$.result.type' = 'tool_result' AND COALESCE(data ->> '$.result.is_error', 0) = 0 AND data ->> '$.structured_error' IS NULL)`;
const olderShell = `(${recordedShell} AND (json_type(data, '$.process_exit') IS NULL
  OR (COALESCE(data ->> '$.process_exit', 0) != 0 AND json_type(data, '$.process_preview') IS NULL)))`;
const hasPreview = `json_type(data, '$.process_preview') = 'text'`;
const previewRow = `json_remove(json_set(data, '$.result.content', data ->> '$.process_preview', '$.output_deferred', json('true')), '$.process_preview')`;
const taskCheck = `(data ->> '$.tool' = 'get_command_or_subagent_output' AND json_type(data, '$.result.shown.task_ends') = 'object'
  AND data ->> '$.result.type' = 'tool_result' AND COALESCE(data ->> '$.result.is_error', 0) = 0 AND data ->> '$.structured_error' IS NULL)`;
const foldedRow = `CASE WHEN data ->> '$.structured_error' IS NOT NULL
  THEN json_object('id', id, 'seq', seq, 'tool', data ->> '$.tool', 'structured_error', data ->> '$.structured_error')
  WHEN data ->> '$.process_exit' != 0 AND ${hasPreview} THEN ${previewRow}
  WHEN ${taskCheck} THEN json_object('id', id, 'seq', seq, 'task_ids',
    CASE WHEN json_type(data, '$.result.shown.hook.input') IS NOT NULL THEN data -> '$.result.shown.hook.input.task_ids' ELSE data -> '$.input.task_ids' END,
    'shown', json_object('task_ends', data -> '$.result.shown.task_ends', 'task_running', data ->> '$.result.shown.task_running', 'task_missing', data ->> '$.result.shown.task_missing'))
  WHEN data ->> '$.result.type' = 'tool_result' AND COALESCE(data ->> '$.result.is_error', 0) = 0
    AND COALESCE(data ->> '$.process_exit', 0) = 0 AND NOT ${olderShell}
  THEN json_object('id', id, 'seq', seq) ELSE data END`;

// File and MCP cards can name the call from its input. Keep rich and annotated
// responses inline because their attachments and notes can appear on a closed card.
const readTools = ["Read", "read_file"];
const mcpDispatchers = ["mcp_call", "use_tool"];
const readMarks = ["<nested-instructions", "<memory", "<diagnostics"];
function deferredBody(row: CodeCall, json: string) {
  const result = row.result;
  if (result?.type !== "tool_result" || result.is_error || result.shown !== undefined || typeof result.content !== "string") return;
  const read = readTools.includes(row.tool) && row.structured_error == null;
  const mcp = mcpDispatchers.includes(row.tool) || (row.tool.includes("__") && !row.tool.startsWith("keel__"));
  if (!(read || mcp) || (result.content.length <= CODE_PREVIEW_LIMIT && Buffer.byteLength(result.content) <= CODE_PREVIEW_LIMIT)
      || readMarks.some(mark => json.includes(mark))) return;
  return read ? "read" : "mcp";
}
// Apply the same criteria directly to stored JSON when listing archived calls.
const recordedRead = `(data ->> '$.tool' IN (${readTools.map(tool => `'${tool}'`).join(", ")}) AND data ->> '$.structured_error' IS NULL)`;
const recordedMcp = `(data ->> '$.tool' IN (${mcpDispatchers.map(tool => `'${tool}'`).join(", ")})
  OR (data ->> '$.tool' GLOB '*__*' AND data ->> '$.tool' NOT GLOB 'keel__*'))`;
const plainText = `data ->> '$.result.type' = 'tool_result' AND COALESCE(data ->> '$.result.is_error', 0) = 0
  AND json_type(data, '$.result.shown') IS NULL AND json_type(data, '$.result.content') = 'text'
  AND length(CAST(data ->> '$.result.content' AS BLOB)) > ${CODE_PREVIEW_LIMIT}
  AND ${readMarks.map(mark => `instr(data, '${mark}') = 0`).join(" AND ")}`;
const expandedColumns = (deferReads: boolean, deferResults: boolean) => `CASE WHEN ${hasPreview} THEN ${previewRow}
  ${deferReads || deferResults ? `WHEN (${recordedRead}${deferResults ? ` OR ${recordedMcp}` : ""}) AND ${plainText}
    THEN json_set(data, '$.result.content', '', '$.output_deferred', json('true'))` : ""}
  ELSE data END AS data,
  (length(CAST(data AS BLOB)) > ${CODE_PREVIEW_LIMIT} AND json_type(data, '$.process_preview') IS NULL
    AND json_type(data, '$.process_exit') IS NOT 'null' AND ${recordedShell} AND json_type(data, '$.result.content') = 'text') AS expanded`;

// Older recordings lack the saved status or preview. Apply the same rules on read.
type HistoryRecord = { data: string; older?: number; task?: number; expanded?: number };
function historyJson(row: HistoryRecord) {
  if (row.task) {
    const { id, seq, task_ids, shown } = JSON.parse(row.data);
    return JSON.stringify({ id, seq, task_check: taskCheckNotice(task_ids, shown) });
  }
  if (!row.older && !row.expanded) return row.data;
  const c: CodeCall = JSON.parse(row.data);
  const result = c.result!;
  const exit = c.process_exit ?? gptShellStatus(resultText(result))?.exit;
  if (row.older && !exit) return JSON.stringify({ id: c.id, seq: c.seq });
  const preview = exit !== undefined && typeof result.content === "string" ? foldedShellOutput(result.content, exit) : undefined;
  return preview === undefined ? row.data : JSON.stringify({ ...c, process_exit: exit, result: { ...result, content: preview }, output_deferred: true });
}

// What the page keeps of one call's input and result: the model never reads
// these rows, the owner does, so a long read is cut for the page only.
const PAGE_CAP = 64 * 1024;
const clipText = (t: string) => (t.length > PAGE_CAP ? `${t.slice(0, PAGE_CAP)}\n[... ${t.length - PAGE_CAP} more characters]` : t);
function clipResult(r: CodeCall["result"]) {
  if (!r) return r;
  if (typeof r.content === "string") return { ...r, content: clipText(r.content) };
  return { ...r, content: r.content.map((b) => (b.type === "text" ? { ...b, text: clipText(b.text) } : b)) };
}
const clipInput = (input: any) => {
  const s = JSON.stringify(input ?? {});
  return s.length > PAGE_CAP ? { clipped: `${s.slice(0, PAGE_CAP)} [... ${s.length - PAGE_CAP} more characters]` } : input;
};

export const codeModeRoutes: RouteModule = (deps: Deps) => {
  const { store, bus } = deps;
  store.migrate(`
CREATE TABLE IF NOT EXISTS code_calls (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS code_calls_parent ON code_calls(session_id, parent, seq);`);
  const record = store.db.query("INSERT INTO code_calls (id, session_id, parent, seq, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data");
  const save = (sessionId: string, c: CodeCall) => {
    // Apply the transcript's policy to complete values before clipping for the page.
    // The recorder's copy is separate from the result the program is about to use.
    const result = c.result && store.redact(sessionId, "tool_result", c.result);
    const row: CodeCall = { ...c, input: clipInput(store.redact(sessionId, "assistant", c.input)), result: clipResult(result),
      structured_error: c.structured_error && store.redact(sessionId, "tool_result", c.structured_error) };
    if (result && isGptShell(c.tool)) {
      row.process_exit = gptShellStatus(resultText(result))?.exit ?? null;
      if (row.process_exit !== null && !result.is_error && !row.structured_error && typeof row.result?.content === "string") {
        const preview = foldedShellOutput(row.result.content, row.process_exit);
        // A null diagnostic distinguishes checked failures from older recordings.
        if (preview !== undefined || row.process_exit !== 0) row.process_preview = preview ?? null;
      }
    }
    let bodyPreview: ReturnType<typeof deferredBody>;
    try {
      const json = JSON.stringify(row);
      record.run(c.id, sessionId, c.parent, c.seq, json);
      bodyPreview = deferredBody(row, json);
    } catch (e) {
      // A page cannot fetch a result that failed to save. Keep its live copy whole.
      delete row.process_preview;
      deps.errors.capture("server", e, { at: "code_calls", session: sessionId });
    }
    bus.emit({ t: "feature", name: "code_call", session_id: sessionId, data: bodyPreview ? { ...row, body_preview: bodyPreview } : row });
  };
  registerShared(runCodeTool({ start: save, end: save }));

  registerHooks({
    beforeTool(s, call) {
      // The program would run on this daemon's machine, not where the session's files are.
      if (call.tool.name === RUN_CODE && s.machine) return { deny: "run_code runs on this daemon's machine, and this session's workspace is on another one: call the tools directly." };
    },
  });

  return {
    "/api/sessions/:id/code-jobs/:job": {
      GET: async (req: any) => {
        const parent = new URL(req.url).searchParams.get("parent") ?? "";
        return Response.json({ state: await codeJobState(join(store.stateDir, "spill"), req.params.id, parent, req.params.job) });
      },
    },
    "/api/sessions/:id/code-calls/:call/result": {
      GET: async (req: any) => {
        const parent = new URL(req.url).searchParams.get("parent");
        const [row] = await readsOf(store).sql<{ result: string | null }>(
          "SELECT data -> '$.result' AS result FROM code_calls WHERE id = ? AND session_id = ? AND parent = ?",
          [req.params.call, req.params.id, parent]);
        return row?.result ? new Response(row.result, { headers: { "content-type": "application/json" } })
          : Response.json({ error: "No recorded response for this call." }, { status: 404 });
      },
    },
    "/api/sessions/:id/code-calls": {
      GET: async (req: any) => {
        const query = new URL(req.url).searchParams;
        const parent = query.get("parent");
        const view = query.get("view");
        const columns = view === "summary" ? `${foldedRow} AS data, ${olderShell} AS older, ${taskCheck} AS task`
          : view === "preview" ? expandedColumns(query.get("defer_reads") === "1", query.get("defer_results") === "1") : "data";
        const match = parent ? "session_id = ? AND parent = ?" : "session_id = ?";
        const rows = await readsOf(store).sql<HistoryRecord>(`SELECT ${columns} FROM code_calls WHERE ${match} ORDER BY parent, seq`,
          parent ? [req.params.id, parent] : [req.params.id]);
        return new Response(`{"calls":[${rows.map(historyJson).join(",")}]}`, { headers: { "content-type": "application/json" } });
      },
    },
  };
};
