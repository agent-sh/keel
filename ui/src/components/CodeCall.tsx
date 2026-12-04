import { Collapsible } from "@base-ui/react/collapsible";
import { ChevronRight } from "lucide-react";
import { ToolText } from "./ToolText.tsx";
import { SavedOutput } from "./SavedOutput.tsx";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { ToolResultBlock, ToolUseBlock } from "../../../src/core/types.ts";
import { detailed, taskNoticeOf, useCodeCalls, useCodeJob, type CodeCall, type Row } from "../lib/codemode.ts";
import { marksAgain, marksOf, useMarked } from "../lib/marks.ts";
import { callHeld, callKey, letGo, useHeld, useLetGoUnseen } from "../lib/held.ts";
import { useCallsLive } from "../lib/call-live.ts";
import { callState } from "../lib/work.ts";
import { api, reportUnlessGone } from "../lib/store.ts";
import { useKept } from "../lib/kept.ts";
import { useCallSearchHit } from "../lib/find-ask.ts";
import { resultText } from "../lib/tools.ts";
import { Apart, ResultAttachments, ToolCall } from "./ToolCall.tsx";

type Props = { use: ToolUseBlock; result?: ToolResultBlock; live?: boolean; sessionId?: string; cwd?: string; event?: string; peek?: boolean };
// How many of a program's calls stand under its closed line (as a step shows of its own).
const PEEK = 3;

function firstCodeLine(code: string): string {
  for (let start = 0; start < code.length;) {
    const newline = code.indexOf("\n", start);
    const end = newline < 0 ? code.length : newline;
    const line = code.slice(start, end).trim();
    if (line && !line.startsWith("//")) return line;
    start = end + 1;
  }
  return "";
}

function ProgramResultLabel({ text, atTimeout }: { text: string; atTimeout: boolean }) {
  const bytes = useMemo(() => new TextEncoder().encode(text).byteLength, [text]);
  return <div className="text-caption text-fg" data-testid="code-result-label">
    {atTimeout ? "Returned to the model at timeout" : "Returned to the model"}{" · "}
    <span title="Size of the recorded result text in UTF-8">{bytes.toLocaleString()} {bytes === 1 ? "byte" : "bytes"}</span>
  </div>;
}

function useRecordedResponse(open: boolean, sessionId: string, parent: string, id: string, known?: ToolResultBlock) {
  const [loaded, setLoaded] = useState<ToolResultBlock>();
  const [failed, setFailed] = useState(false);
  const result = known ?? loaded;
  useEffect(() => {
    if (!open || result || failed) return;
    const request = new AbortController();
    const query = new URLSearchParams({ parent });
    api<ToolResultBlock>(`/api/sessions/${sessionId}/code-calls/${encodeURIComponent(id)}/result?${query}`, { signal: request.signal })
      .then(value => { if (!request.signal.aborted) setLoaded(value); })
      .catch(error => {
        if (request.signal.aborted) return;
        reportUnlessGone(error);
        setFailed(true);
      });
    return () => request.abort();
  }, [open, result, failed, sessionId, parent, id]);
  const pending = failed ? <button type="button" className="k-line-more k-line-more-open" onClick={() => setFailed(false)}>Couldn’t load this response. Retry</button>
    : <p role="status" className="text-caption text-muted">Loading response…</p>;
  return { result, pending };
}

// Mounted by the call's disclosure. Its parent keeps the loaded result when
// the disclosure closes and reuses it on the next open.
function LoadResponse({ sessionId, call, receive }: { sessionId: string; call: CodeCall; receive: (result: ToolResultBlock) => void }) {
  const { result, pending } = useRecordedResponse(true, sessionId, call.parent, call.id);
  useEffect(() => { if (result) receive(result); }, [result, receive]);
  return pending;
}

function NestedCall({ call, result, deferred, sessionId, cwd, peek, backgroundRunning }: {
  call: CodeCall; result?: ToolResultBlock; deferred?: boolean; sessionId?: string; cwd?: string; peek: boolean; backgroundRunning: boolean;
}) {
  const [loaded, receive] = useState<ToolResultBlock>();
  return <ToolCall use={{ type: "tool_use", id: call.id, name: call.tool, input: call.input }} result={deferred && loaded ? loaded : result}
    pendingOutput={deferred && !loaded && sessionId ? <LoadResponse sessionId={sessionId} call={call} receive={receive} /> : undefined}
    sessionId={sessionId} cwd={cwd} peek={peek} auto={peek} backgroundRunning={backgroundRunning} />;
}

function SavedResponse({ row, sessionId, parent, label }: { row: Row; sessionId: string; parent: string; label: string }) {
  const [picked, setOpen] = useKept(sessionId, `code-response:${parent}:${row.id}`);
  const open = picked === true;
  const { result, pending } = useRecordedResponse(open, sessionId, parent, row.id, detailed(row) && !row.output_deferred ? row.result : undefined);
  const text = open && result ? resultText(result) : "";
  return <Collapsible.Root open={open} onOpenChange={value => setOpen(value)}>
    <Collapsible.Trigger className="k-line-more-open group/response px-1.5 py-1 text-caption break-words text-muted" title="Inspect this tool response">
      <ChevronRight aria-hidden="true" className="mr-1 inline-block size-3 transition-transform group-aria-expanded/response:rotate-90" />
      {label}
    </Collapsible.Trigger>
    <Collapsible.Panel className="k-tool-panel">
      <div className="k-tool-body" data-testid="code-response" data-call={row.id}>
        {result ? <>
          {text ? <ToolText text={text} failed={result.is_error} /> : <p className="text-caption text-muted">No text in this response.</p>}
          {text && <SavedOutput sessionId={sessionId} tool={row.tool ?? ""} text={text} />}
          <ResultAttachments result={result} sessionId={sessionId} />
        </> : pending}
      </div>
    </Collapsible.Panel>
  </Collapsible.Root>;
}

// A run_code program: a line of the rail as every call is. Its calls are part of what happened: the
// ones that must be seen (failed, denied, refused) stand under its closed line, each a line
// of its own; opened, it shows its code, every call it made and what it printed, the only part the
// model read.
export function CodeCall({ use, result, live, sessionId, cwd, event, peek }: Props) {
  const code = String((use.input as any)?.code ?? "");
  const out = resultText(result);
  const shown = (result as (ToolResultBlock & { shown?: { background_job?: string; result_line?: number; return_at_end?: boolean; error_at_end?: boolean } }) | undefined)?.shown;
  // Previous transcripts identify their background job in the timeout notice.
  const job = shown?.background_job ?? /^The program did not finish within its \d+s timeout and went on in the background with ID: (b[a-z0-9]+) \(pid \d+\)\./.exec(out)?.[1];
  const jobState = useCodeJob(sessionId, use.id, job);
  const state = live ? "live" : !result || jobState === "running" ? "running"
    : jobState === "stopped" ? "stopped" : jobState === "interrupted" ? "cut"
    : result.is_error || jobState === "failed" ? "error" : "ok";
  // Open while it runs, so its calls show as it makes them; closed once it has ended, with the calls
  // that must be seen under its line. What the owner opened or closed stays as they left it.
  // (It stays open as it stood until it has left the view: lib/held.ts.)
  const [picked, pick] = useKept(sessionId, live ? null : `call:${use.id}`);
  useHeld();
  const key = callKey(sessionId, use.id);
  const held = callHeld(key, !result && !live);
  const setOpen = (to: boolean) => { pick(to); if (!to) letGo(key); };
  const open = picked ?? ((!result && !live) || held);
  const { rows, failed: historyFailed, retry } = useCodeCalls(live ? undefined : sessionId, use.id, open);
  const calls = useMemo(() => rows.filter(detailed), [rows]);
  const root = useRef<HTMLDivElement>(null);
  useLetGoUnseen(root, key, held);
  useCallSearchHit(peek ? undefined : sessionId, use.id, root, pick);
  const firstLine = useMemo(() => firstCodeLine(code), [code]);
  // What the policy says of the calls it made is asked for as they come.
  useEffect(() => { if (sessionId && event && rows.length) marksAgain(sessionId, event); }, [sessionId, event, rows.length]);
  const marked = useMarked(sessionId, useMemo(() => [use, ...calls], [use, calls]));
  // Its own marks stand on its line while it asks the owner (its approval card is open), as a call's do;
  // a program that ran without asking says nothing of them.
  const mine = useMemo(() => (result || live ? [] : [{ id: use.id }]), [result, live, use.id]);
  const asks = !!useCallsLive(sessionId, mine).waiting;
  const own = asks && marked.includes(`${use.id} `) ? marksOf(sessionId, use.id).filter((m) => !m.within && m.kind !== "denied") : [];
  const programEnded = !!result && (!job || (!!jobState && jobState !== "running"));
  const ended = (c: CodeCall): ToolResultBlock | undefined => c.result ?? (programEnded ? { type: "tool_result", tool_use_id: c.id, is_error: true, content: "Did not finish: the program ended first." } : undefined);
  let failed = 0, denied = 0, refused = 0, unavailable = 0;
  const must = rows.filter((c) => {
    if (c.structured_error) unavailable++;
    else if (taskNoticeOf(c)) return true;
    else if (detailed(c)) {
      switch (callState(ended(c), c.tool)) {
        case "error": failed++; break;
        case "denied": denied++; break;
        case "refused": refused++; break;
        default: return false;
      }
    } else return false;
    return true;
  });
  const ends: [string, string][] = [];
  if (failed) ends.push(["fail", `${failed} failed`]);
  if (denied) ends.push(["own", `${denied} denied by you`]);
  if (refused) ends.push(["warn", `${refused} refused`]);
  if (unavailable) ends.push(["warn", `${unavailable} result${unavailable === 1 ? "" : "s"} unavailable`]);
  const inner = (c: Row, peek: boolean) => {
    if (peek && sessionId) {
      const label = c.structured_error ? `${c.tool} · ${c.structured_error}` : taskNoticeOf(c);
      if (label) return <SavedResponse key={`${sessionId}:${use.id}:${c.id}`} row={c} sessionId={sessionId} parent={use.id} label={label} />;
    }
    if (!detailed(c)) return null;
    return <Fragment key={c.id}>
      <NestedCall call={c} result={ended(c)} deferred={c.output_deferred} backgroundRunning={jobState === "running"} sessionId={sessionId} cwd={cwd} peek={peek} />
      {c.structured_error && <p className="px-1.5 text-caption break-words text-muted">{c.structured_error}</p>}
    </Fragment>;
  };
  return (
    <Collapsible.Root ref={root} open={open} onOpenChange={setOpen} className="k-tool-call group/tool" data-testid="tool-call" data-call={use.id} data-tool={use.name} data-state={state} data-kind="code" data-auto={picked === null ? "" : undefined} data-marked={own.length ? "" : undefined} data-calls-marked={must.some((c) => marked.includes(`${c.id} `)) ? "" : undefined}>
      <Collapsible.Trigger className="k-line">
        <span className="k-line-text" data-wrap={own.length ? "" : undefined}>
          <span className="k-line-verb">Code</span>{" "}
          {jobState ? <><span className="k-line-state" data-testid="code-job-state" data-tone={jobState === "failed" ? "fail" : jobState === "interrupted" ? "warn" : "idle"}>{jobState} in background</span>{" "}</>
            : state === "error" && <><span className="k-line-state" data-tone="fail">failed</span>{" "}</>}
          {own.map((m) => <Fragment key={m.kind}><span className="k-line-state k-line-mark" data-tone="warn" data-testid="call-mark" data-mark={m.kind} title={m.why}>{m.short}</span>{" "}</Fragment>)}
          <span className="k-line-what" data-code="">{firstLine}</span>
        </span>
        <span className="k-line-end">
          <Apart />
          {rows.length > 0 && (
            <span className="k-line-count" data-testid="code-call-count">
              {rows.length} call{rows.length === 1 ? "" : "s"}{ends.map(([tone, text]) => <span key={text} className="k-line-state" data-tone={tone}>, {text}</span>)}
            </span>
          )}
          {(state === "running" || state === "live") && <span className="k-line-run" aria-label="running" />}
        </span>
      </Collapsible.Trigger>
      {/* The first few of them, and how many more there are: the program opens to every one. */}
      {!open && must.length > 0 && (
        <div className="k-step-calls" data-testid="code-peek">
          {must.slice(0, PEEK).map((c) => inner(c, true))}
          {must.length > PEEK && <button type="button" className="k-line-more k-line-more-open" data-testid="code-peek-more" onClick={() => setOpen(true)}>and {must.length - PEEK} more like these: open the program</button>}
        </div>
      )}
      <Collapsible.Panel className="k-tool-panel overflow-hidden">
        <div className="m-2.5"><ToolText text={code} kind="source" testid="code-source" /></div>
        {historyFailed && <button type="button" className="k-line-more k-line-more-open" onClick={retry}>Couldn’t load tool calls. Retry</button>}
        {!historyFailed && rows.length > calls.length && <div role="status" className="mx-2.5 text-caption text-muted">Loading tool calls…</div>}
        {calls.length > 0 && (
          <div className="k-quote mx-2.5 flex flex-col gap-1.5" data-testid="code-calls">
            {calls.map((c) => inner(c, false))}
          </div>
        )}
        {out && (
          <div className="m-2.5 flex flex-col gap-1.5">
            <ProgramResultLabel text={out} atTimeout={!!job} />
            <ToolText text={out} failed={result?.is_error} kind="report" startLine={shown?.result_line} startAtEnd={shown?.error_at_end ?? shown?.return_at_end} testid="code-output" />
            <SavedOutput sessionId={sessionId} tool={use.name} text={out} />
          </div>
        )}
        {!out && <div className="h-2.5" />}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
