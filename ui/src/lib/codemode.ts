// A folded program keeps the outcomes it needs to explain. Opening it loads
// the calls and opening a result loads its deferred output. Each mounted
// program follows its own live calls and drops its results and reconnect
// listener when it leaves the transcript.
import { useEffect, useState } from "react";
import type { CodeCall } from "../../../src/tools/codemode.ts";
import type { CodeJobState } from "../../../src/tools/jobs.ts";
import { taskCheckNotice, toolKind } from "../../../src/core/tool-line.ts";
import { shellPreview } from "../../../src/core/error-line.ts";
import { api, onFeature, readAtOpen, reportUnlessGone } from "./store.ts";

export type { CodeCall };

export function useCodeJob(sessionId: string | undefined, parent: string, job: string | undefined) {
  const [saved, setSaved] = useState<{ key: string; state: CodeJobState | null }>();
  const key = `${sessionId}\u0000${parent}\u0000${job}`;
  useEffect(() => {
    if (!sessionId || !job) return;
    let current: AbortController | undefined;
    let active = true;
    const update = (state: CodeJobState | null) => {
      setSaved({ key, state });
      if (state && state !== "running") {
        active = false;
        off();
      }
    };
    const load = async () => {
      if (!active) return;
      current?.abort();
      const request = new AbortController();
      current = request;
      try {
        const { state } = await api<{ state: CodeJobState | null }>(`/api/sessions/${sessionId}/code-jobs/${encodeURIComponent(job)}?${new URLSearchParams({ parent })}`, { signal: request.signal });
        if (request.signal.aborted) return;
        update(state);
      } catch (e) { if (!request.signal.aborted) reportUnlessGone(e); }
    };
    const off = onFeature({
      reconnect: readAtOpen(load),
      frame(f) {
        if (f.name !== "jobs" || f.session_id !== sessionId || (f.data?.job && f.data.job !== job)) return;
        if (f.data?.job === job && f.data.parent === parent && f.data.state) {
          // A read already in flight may still describe the running program.
          current?.abort();
          update(f.data.state);
        } else void load();
      },
    });
    return () => { active = false; off(); current?.abort(); };
  }, [sessionId, parent, job, key]);
  return saved?.key === key ? saved.state : undefined;
}
type DetailedRow = CodeCall & { output_deferred?: boolean };
export type Row = DetailedRow | (Pick<CodeCall, "id" | "seq" | "structured_error"> & { tool?: string; task_check?: string });
export const detailed = (row: Row): row is DetailedRow => "started" in row;
export const taskNoticeOf = (row: Row) => {
  if (!detailed(row)) return row.task_check;
  if (toolKind(row.tool) !== "task-output" || !row.result || row.result.is_error) return;
  const shown = row.result.shown as { hook?: { input?: { task_ids?: unknown } } } | undefined;
  const input = shown?.hook?.input !== undefined ? shown.hook.input : row.input;
  return taskCheckNotice(input?.task_ids, shown);
};
const finished = (row: Row) => !detailed(row) || !!row.result;
const EMPTY: Row[] = [];

function merge(stored: Row[], frames: Iterable<Row>, open: boolean) {
  const rows = new Map(stored.map(row => [row.id, row]));
  for (const row of frames) {
    const previous = rows.get(row.id);
    // An open program's history read can already include the same completed
    // call in full when the live notification arrives.
    if (open && previous && detailed(previous) && previous.result && !previous.output_deferred && detailed(row) && row.output_deferred) continue;
    if (!previous || !finished(previous) || finished(row)) rows.set(row.id, row);
  }
  return [...rows.values()].sort((a, b) => a.seq - b.seq);
}

export function useCodeCalls(sessionId: string | undefined, parent: string, open: boolean) {
  const [saved, save] = useState<{ key: string; rows: Row[]; failed?: boolean }>();
  const [attempt, retry] = useState(0);
  const key = `${sessionId}\u0000${parent}`;
  useEffect(() => {
    if (!sessionId) return;
    let mounted = true;
    let request: AbortController | undefined;
    let duringRead: Map<string, Row> | undefined;
    const load = async () => {
      if (!mounted) return;
      request?.abort();
      const next = new AbortController();
      request = next;
      const frames = new Map<string, Row>();
      duringRead = frames;
      try {
        const query = new URLSearchParams({ parent, view: open ? "preview" : "summary" });
        if (open) {
          query.set("defer_reads", "1");
          query.set("defer_results", "1");
        }
        const r = await api<{ calls: Row[] }>(`/api/sessions/${sessionId}/code-calls?${query}`, { signal: next.signal });
        if (!next.signal.aborted) save({ key, rows: merge(r.calls, frames.values(), open) });
      } catch (e) {
        if (next.signal.aborted) return;
        reportUnlessGone(e);
        save(old => ({ key, rows: old?.key === key ? old.rows : EMPTY, failed: true }));
      } finally {
        if (request === next) duringRead = undefined;
      }
    };
    const off = onFeature({
      reconnect: readAtOpen(load),
      frame(f) {
        if (f.name !== "code_call" || f.session_id !== sessionId) return;
        const call = f.data as DetailedRow;
        if (call.parent !== parent) return;
        const { id, seq, tool, structured_error } = call;
        let row: Row = call;
        if (!open && call.result && !call.result.is_error && (!call.process_exit || structured_error)) {
          row = structured_error ? { id, seq, tool, structured_error } : { id, seq, task_check: taskNoticeOf(call) };
        } else if (!open && call.process_preview) {
          row = shellPreview(call) ?? call;
        }
        duringRead?.set(row.id, row);
        save(old => ({ key, rows: merge(old?.key === key ? old.rows : EMPTY, [row], open), failed: old?.key === key && old.failed }));
      },
    });
    return () => { mounted = false; off(); request?.abort(); };
  }, [sessionId, parent, open, key, attempt]);
  return { rows: saved?.key === key ? saved.rows : EMPTY, failed: saved?.key === key && saved.failed, retry: () => retry(n => n + 1) };
}
