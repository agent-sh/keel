import { mcpInvocation } from "../../../src/core/mcp-call.ts";
import { Collapsible } from "@base-ui/react/collapsible";
import { Ansi } from "./Ansi.tsx";
import { ToolText } from "./ToolText.tsx";
import { SavedOutput } from "./SavedOutput.tsx";
import { ArrowDownToLine, Brain, Check, Circle, CircleDot, FileText, Link2, RotateCcw, SquareTerminal, X } from "lucide-react";
import { BACKGROUND_COMMAND_KEYS, MOVABLE, moveToBackground } from "../lib/background.ts";
import { keyLabel } from "../lib/keys.ts";
import { useKept } from "../lib/kept.ts";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useCallSearchHit } from "../lib/find-ask.ts";
import type { ToolResultBlock, ToolUseBlock } from "../../../src/core/types.ts";
import type { SavedFile } from "../../../src/tools/blob.ts";
import { diffLines, splitLines } from "../../../src/tools/diff.ts";
import type { PatchLine } from "../../../src/safety/patch.ts";
import { actions, api, failed, reportError, useStore } from "../lib/store.ts";
import { apiPath } from "../lib/fleet-ids.ts";
import { bounded } from "../lib/scrollback.ts";
import { scrollToError } from "../lib/error-scroll.ts";
import { CALL_STOPPED, NOT_RUN, callState, changeOf, commandText, failureLine, familyOf, instructionEditsOf, moreLines, NEEDS_APPROVAL, noSuchTool, ranOf, refusalOf, shortPaths, smallChange } from "../lib/work.ts";
import { useCallsLive } from "../lib/call-live.ts";
import { marksOf, useMarked } from "../lib/marks.ts";
import { callHeld, callKey, letGo, useHeld, useLetGoUnseen } from "../lib/held.ts";
import { useAuto } from "../lib/automation.ts";
import { STATE_WORD } from "../../../src/core/state-words.ts";
import { commandOf } from "../../../src/core/command.ts";
import { readShellPreview } from "../../../src/core/shell-preview.ts";
import { ThoughtMark } from "./Work.tsx";
import { elapsed, useNow } from "./Mark.tsx";
import { CallDiff, type CallFile } from "./DiffView.tsx";
import { RESTART_RAN, denialReason, notRun, quietEnd, stopKind, stoppedByUser } from "../../../src/core/stops.ts";
import { allowRetry, useBlocked } from "../lib/blocked.ts";
import {
  asText, isTerminalPoll, patchFiles, planItems, resultImages, resultText, shellBody, splitMemory, splitNested, shellStatus, shortPath, taskOutputOutcome, taskOutputTarget, toolKind, type PlanItem,
  type ToolKind,
} from "../lib/tools.ts";
import { FLEET_LABEL, fleetSummary, MachineBadge } from "./Fleet.tsx";
import { cn, fmtSize, fmtWait } from "../lib/utils.ts";
import { AGENT_TOOLS, AgentCall, toolSummary } from "./automation/TranscriptExtras.tsx";
import { CodeCall } from "./CodeCall.tsx";
import { ReadersCall } from "./ReadersCall.tsx";
import { McpApp, type AppShown } from "./McpApp.tsx";
import { AskedUnder, QuestionCard } from "./QuestionCard.tsx";
import { McpReconnect } from "./McpReconnect.tsx";
import { WaitMark } from "./WaitMark.tsx";
import { Copyable, CopyButton } from "./CopyButton.tsx";
import { stripAnsiText } from "../../../src/core/ansi.ts";
import { splitDiagnostics, type ResultDiagnostics } from "../lib/tools.ts";
import { useOutsideAnswer } from "../lib/outside-answers.ts";

// The file a call names, for its copy line.
const pathOf = (input: any): string | undefined => { const p = input?.target_file ?? input?.file_path ?? input?.path ?? input?.notebook_path; return typeof p === "string" && p ? p : undefined; };

// What a call did, as its line begins: one word while it runs, one when it is over, and the plain
// verb for a call that did neither (it waits, failed, was cut or stopped: the word beside it says which).
// (The third: the plain verb, for a call that was not carried out: it waits, was turned away or never got a result.)
const LABEL: Partial<Record<ToolKind, [string, string, string]>> = {
  shell: ["Running", "Ran", "Run"], stdin: ["Sending input", "Sent input", "Input"], stop: ["Stopping", "Stopped", "Stop"], read: ["Reading", "Read", "Read"],
  edit: ["Editing", "Edited", "Edit"], write: ["Writing", "Wrote", "Write"], patch: ["Patching", "Patched", "Patch"], notebook: ["Editing", "Edited", "Edit"],
  search: ["Searching", "Searched", "Search"], glob: ["Finding", "Found", "Find"], list: ["Listing", "Listed", "List"], web: ["Searching the web", "Searched the web", "Web search"],
  fetch: ["Fetching", "Fetched", "Fetch"], plan: ["Plan", "Plan", "Plan"], ask: ["Question", "Question", "Question"], skill: ["Loading skill", "Skill", "Skill"],
};

// `lead`: what the model thought on the way to it, shown when the call is opened.
// `auto`: the call stands on the rail by itself (a step of one call, or a call shown under its closed
// step). Every call is one line until the owner opens it, a command that runs too: its output is a press away.
// `peek`: a copy of the call shown while its step is closed: a search hit is not taken by it.
// `quiet`: why the call is marked is said once above it, for every call marked the same: its own line does not repeat it.
// `event`: the event the call is of (a program asks for its marks again as it makes calls).
// How much of a command a line names while its card is open and others of its step wait too.
const NAMED_CHARS = 48;
type Props = { use: ToolUseBlock; result?: ToolResultBlock; live?: boolean; backgroundRunning?: boolean; sessionId?: string; cwd?: string; lead?: ReactNode; auto?: boolean; peek?: boolean; quiet?: boolean; event?: string; named?: boolean; pendingOutput?: ReactNode };

type McpFileShown = { mcpTool?: string; mcpInputFile?: string };

function summary(kind: ToolKind, name: string, input: any, cwd?: string, shown?: McpFileShown): string {
  switch (kind) {
    // The command itself: what the model calls it is the model's word for it (the line's tooltip).
    case "shell": return (commandOf(input) ?? "").split("\n").find((l) => l.trim())?.trim() ?? "";
    case "stdin": return input.chars ? JSON.stringify(input.chars) : input.session_id == null ? "" : `session ${input.session_id}`;
    case "task-output": return `from ${taskOutputTarget(input.task_ids)}`;
    case "stop": return asText(input.task_id ?? input.shell_id);
    case "read": {
      const p = shortPath(pathOf(input) ?? "", cwd);
      const from = input.offset ?? input.start_line;
      const range = input.pages ? ` pages ${input.pages}` : from || input.limit || input.end_line ? `:${from ?? 1}${input.limit ? `+${input.limit}` : input.end_line ? `-${input.end_line}` : ""}` : "";
      return p + range;
    }
    case "edit": case "write": return shortPath(asText(input.file_path), cwd);
    case "notebook": return shortPath(asText(input.notebook_path), cwd);
    case "patch": return patchFiles(patchText(input)).map((f) => f.path).join(", ");
    case "search": { const at = asText(input.path ?? input.dir_path); return `${asText(input.pattern)}${at && at !== cwd ? `  in ${shortPath(at, cwd)}` : ""}`; }
    case "glob": return asText(input.pattern);
    case "list": return shortPath(asText(input.dir_path), cwd);
    case "web": return asText(input.query);
    case "fetch": return asText(input.url ?? input.prompt);
    case "skill": return [input.skill ?? input.name, input.args ?? input.arguments].map(asText).filter(Boolean).join(" ");
    // A dispatcher names its tool; a tool called by its own name shows its input.
    case "mcp": {
      if (name === "search_tool" || name === "search_tools" || name === "ToolSearch") return `search ${asText(input.query)}`;
      const tool = mcpInvocation(name, input)?.name || shown?.mcpTool || asText(input.tool);
      const path = name === "use_tool" && (shown?.mcpInputFile ?? input.file ?? input.tool_input_file);
      if (typeof path === "string") return `${tool ? `${tool} from ` : "From "}${shortPath(path, cwd)}`;
      return tool || (JSON.stringify(input).slice(0, 120) || name);
    }
    case "plan": return planSummary(planItems(name, input));
    default: return toolSummary(name, input) ?? fleetSummary(name, input) ?? JSON.stringify(input).slice(0, 120);
  }
}

const patchText = (input: any) => (typeof input === "string" ? input : String(input?.input ?? input?.patch ?? ""));

function planSummary(items: PlanItem[]): string {
  const done = items.filter((i) => i.status === "completed").length;
  const now = items.find((i) => i.status === "in_progress");
  return `${done} of ${items.length} done${now ? `, now: ${now.active ?? now.text}` : ""}`;
}

// What the owner's hooks did to a call rides with its result: the input they
// gave it in place of the model's, and an allow that answered its ask.
// `failed`: a hook of the call that failed, in its Errors row's words ("Hook timed out (PreToolUse, 5 s): hook.sh pre").
type HookMark = { input?: any; allowed?: string; failed?: string[] };
export const hookOf = (result: ToolResultBlock | undefined) => (result as (ToolResultBlock & { shown?: { hook?: HookMark } }) | undefined)?.shown?.hook;

// Under a call's line, opened or not: rows of who said or did something about
// it, and what. One grammar for every such row (a failure's reason, the
// owner's denial, a refusal, a hook, a language server): the name stands in
// the verbs' column, the words after it.
// Between a line's words and what stands at its end: nothing on the page, a break in a copied selection
// (the two are parts of a flex row, which a selection joins with nothing between them).
export const Apart = () => <span className="k-apart" aria-hidden="true">{"  "}</span>;

export function Under({ name, tone, code, testid, act, children }: { name?: string; tone?: "fail" | "warn" | "note"; code?: boolean; testid?: string; act?: ReactNode; children: ReactNode }) {
  return (
    <div className="k-under-row" data-testid={testid}>
      <span className="k-under-name">{name}</span>
      <span className="k-under-what" data-tone={tone} data-code={code ? "" : undefined}>{children}</span>
      {act}
    </div>
  );
}

// What a hook of the owner's did: what the model had asked for (the call shows
// the input that ran), and the hook that let it through, in its own words.
function HookRows({ hook, asked, name, cwd }: { hook: HookMark; asked: any; name: string; cwd?: string }) {
  if (hook.input === undefined && !hook.allowed && !hook.failed?.length) return null;
  return (
    <div className="k-under" data-testid="tool-hook">
      {hook.failed?.map((f, i) => <Under key={i} name="Hook" tone="warn" testid="tool-hook-failed">{f.replace(/^Hook /, "")}</Under>)}
      {hook.input !== undefined && <Under name="Model">asked for <span className="k-under-code" data-testid="tool-asked">{summary(toolKind(name), name, asked ?? {}, cwd) || JSON.stringify(asked ?? {}).slice(0, 400)}</span></Under>}
      {/* Said on the call's own line when the hook changed nothing and gave no reason. */}
      {hook.allowed !== undefined && (hook.input !== undefined || hook.allowed) && <Under name="Hook" testid="tool-hook-allowed">allowed it{hook.allowed ? `: ${hook.allowed}` : ""}</Under>}
    </div>
  );
}

// The calls that change files: only they show what a language server found.
const EDITS = new Set<ToolKind>(["edit", "write", "patch", "notebook"]);
// The calls that only look around: one that failed is a note on the page, not an alarm.
const LOOKS = new Set<ToolKind>(["read", "search", "glob", "list", "web", "fetch"]);

// What a language server found after the edit, as the model was told it: the
// server and what it says, then a row a finding.
function DiagnosticsRows({ d }: { d: ResultDiagnostics }) {
  const errors = d.lines.some((l) => l.severity === "error");
  return (
    <div className="k-under" data-testid="tool-diagnostics" data-state={errors ? "errors" : d.lines.length ? "warnings" : d.pending ? "pending" : "fixed"}>
      <Under name={d.server || "Diagnostics"} tone={errors ? "fail" : d.lines.length ? "warn" : undefined}><span data-testid="tool-diagnostics-head">{d.late ? "from an earlier edit: " : ""}{d.head}</span></Under>
      {d.lines.map((l, i) => <Under key={i} code tone={l.severity === "error" ? "fail" : "warn"} testid="tool-diagnostic"><span className="k-under-where">{l.where}</span> {l.text}</Under>)}
    </div>
  );
}

export function ToolCall({ use: asked, result, live, backgroundRunning, sessionId, cwd, lead, auto, peek, quiet, event, named, pendingOutput }: Props) {
  const hook = hookOf(result);
  // Every call shows the input that ran.
  const use = hook?.input !== undefined ? { ...asked, input: hook.input } : asked;
  // (The card stands at the same place in the tree before and after its result, with a hook's rows and
  // without: made again there, it would lose what it holds, and a card that stays open would stand empty.)
  const beside = (card: ReactNode) => <>{card}{hook && <HookRows hook={hook} asked={asked.input} name={use.name} cwd={cwd} />}</>;
  // (Arguments that were not JSON name no agent, program or question: every such call has the plain card.)
  const sent = asked.json?.raw;
  if (sent === undefined && AGENT_TOOLS.has(use.name)) return beside(<AgentCall use={use} result={result} live={live} sessionId={sessionId} />);
  if (sent === undefined && use.name === "run_code") return beside(<CodeCall use={use} result={result} live={live} sessionId={sessionId} cwd={cwd} event={event} peek={peek} />);
  if (sent === undefined && (use.name === "AskReaders" || use.name === "ask_readers")) return beside(<ReadersCall use={use} result={result} live={live} sessionId={sessionId} cwd={cwd} />);
  const kind = toolKind(use.name);
  const input: any = use.input ?? {};
  if (sent === undefined && kind === "ask" && !live) return beside(<QuestionCard use={use} result={result} sessionId={sessionId} />);
  const call = <GenericCall use={use} result={result} live={live} backgroundRunning={backgroundRunning} sessionId={sessionId} cwd={cwd} kind={kind} input={input} pendingOutput={pendingOutput} lead={lead} auto={auto} peek={peek} quiet={quiet} named={named} hook={hook} asked={asked.input} />;
  // The app its server drew with the result (an MCP App), under the call.
  const app = peek ? undefined : (result as (ToolResultBlock & { shown?: { mcp_app?: AppShown } }) | undefined)?.shown?.mcp_app;
  // A server asked the owner something while this call runs: a line says so under the call.
  // A call that failed on a server that is down: a line under it brings the server back from here.
  const down = result?.is_error && !peek ? <McpReconnect use={use} result={result} sessionId={sessionId} /> : null;
  return <AskedUnder use={use} sessionId={result ? undefined : sessionId}>{call}{app ? <McpApp sessionId={sessionId} shown={app} /> : null}{down}</AskedUnder>;
}

// How long a command has run: the time since the turn's tools started, on the page's one clock.
// (Its own component: the second's tick draws this, not the call.)
function CallClock({ sessionId }: { sessionId: string }) {
  const since = useStore((x) => { const s = x.status[sessionId]; return s?.kind === "tool" ? s.since : undefined; });
  const now = useNow(since !== undefined);
  return since === undefined ? null : <span className="k-line-clock" data-testid="call-clock">{elapsed(now - since)}</span>;
}

// A command longer than this, or of more than one line, is shown whole where the call is opened; a shorter one is all on its line.
const LINE_COMMAND = 72;
const NO_CALLS: { id: string; result?: unknown }[] = [];

const INSTRUCTION_SCOPE = { owner: "Owner", parent: "Ancestor folder", folder: "Session folder", nested: "Nested folder" };

function GenericCall({ use, result, live, backgroundRunning, sessionId, cwd, kind, input, lead, auto, peek, quiet, named, hook, asked, pendingOutput }: Props & { kind: ToolKind; input: any; hook?: HookMark; asked?: any }) {
  const { text: out, nested, memory, diagnostics } = useMemo(() => { const m = splitMemory(resultText(result)); const d = EDITS.has(kind) ? splitDiagnostics(m.text) : { text: m.text, diagnostics: [] }; return { ...splitNested(d.text), memory: m.memory, diagnostics: d.diagnostics }; }, [result, kind]);
  const instructionEdits = instructionEditsOf(result);
  const refused = useBlocked(sessionId).find((b) => b.calls?.includes(use.id));
  // With no result it runs only while its session works, and waits while its approval card is open.
  const mine = useMemo(() => (result || live ? NO_CALLS : [{ id: use.id }]), [result, live, use.id]);
  const { working, waiting } = useCallsLive(sessionId, mine);
  const marked = useMarked(sessionId, [use]);
  const marks = marked ? marksOf(sessionId, use.id) : [];
  // A call of another harness's session the owner answered on its card here: the harness's record says only what it returned.
  const answered = useOutsideAnswer(sessionId, use.id);
  // How it stands: a call the owner's stop or a restart ended did not fail, and neither did one that was
  // turned away before it ran, by the owner on its card or by the policy, the reviewer or the judge.
  const ended = result?.is_error ? stopKind(result.content) : undefined;
  const said = callState(result, use.name);
  const state = live ? "live" : !result ? (waiting ? "waiting" : backgroundRunning || working || !sessionId ? "running" : "unfinished")
    : refused ? "refused" : result.is_error && said === "error" && marks.some((m) => m.kind === "denied") ? "denied" : said;
  // Whether it was carried out, in whole or in part: its verb says it ran only then.
  const ran = state === "live" || ranOf(state, result, familyOf(use.name) === "change");
  // A call that only looks around and failed (a file that is not there) is a note, not an alarm.
  const soft = LOOKS.has(kind);
  const isShell = kind === "shell" || kind === "stdin";
  const shell = isShell ? shellStatus(use.name, out) : {};
  const poll = isTerminalPoll(use.name, input);
  const taskOutcome = kind === "task-output" && state === "ok" ? taskOutputOutcome(result) : "";
  const showSession = shell.session && (!poll || shell.session !== String(input.session_id));
  const plan = kind === "plan" ? planItems(use.name, input) : null;
  // Closed until asked for: its line says what it does or did, a command that runs too (its output
  // is a press away), so the reply above it stays the thing on screen.
  // A command that ran on this page keeps its line under its closed step until it has left the view
  // (lib/held.ts): dropping it then would move every line under it. The owner's own fold lets it go.
  const [picked, pick] = useKept(sessionId, live ? null : `call:${use.id}`);
  useHeld();
  const key = callKey(sessionId, use.id);
  const held = !!auto && callHeld(key, state === "running" && !!sessionId);
  const setPicked = (to: boolean) => { pick(to); if (!to) letGo(key); };
  const open = picked ?? false;
  const files = useMemo(() => (open ? callFiles(kind, use, cwd, (result as { shown?: { line?: number } } | undefined)?.shown?.line) : null), [open, kind, use, cwd, result]);
  const change = useMemo(() => (kind === "edit" || kind === "write" || kind === "patch" ? changeOf(use) : null), [kind, use]);
  const root = useRef<HTMLDivElement>(null);
  useLetGoUnseen(root, key, held);
  useCallSearchHit(peek ? undefined : sessionId, use.id, root, pick);
  const rejected = plan && result?.is_error && !ended ? resultText(result) : undefined;
  // Why it failed, in a line of its own output, while the call is closed. A call that was turned away says
  // who turned it away and why: the words written for the model are not the reason.
  const why = state === "error" && !open && !rejected ? failureLine(result, cwd, use.name) : "";
  const ownReason = state === "denied" ? denialReason(resultText(result)) : "";
  const turned = state === "refused" && !refused ? refusalOf(result) : null;
  // A plan update says where the plan stands: the step in progress, and how many are done.
  const planNow = plan?.find((i) => i.status === "in_progress");
  const planDone = plan?.filter((i) => i.status === "completed").length ?? 0;
  const command = isShell ? commandText(use) : "";
  // A wait for agents says whom it waited for, by their titles, and for how long at most.
  const waits = use.name === "wait_agent";
  const waitsFor = useAuto((s) => (!waits ? "" : Array.isArray(input.targets) && input.targets.length ? input.targets.map((id: string) => s.agents[id]?.title ?? "an agent").join(", ") : "every running agent"));
  // The gate's words (why it would ask) are for a call that asks the owner now: its approval card is
  // open. A call that ran without asking says nothing of them. (A hook's words are the owner's own
  // rule at work: said quietly, on any call.)
  const gate = state === "waiting" ? marks.filter((m) => m.kind !== "denied") : [];
  const isMarked = gate.length > 0;
  // A check the ledger answered (src/checks): it passed on these same files before, and did not run.
  const ledger = !!(result as (ToolResultBlock & { shown?: { ledger?: boolean } }) | undefined)?.shown?.ledger;
  // Its approval card was answered by the owner's helper, on his standing instruction (src/helper/cards.ts).
  const card = (result as (ToolResultBlock & { shown?: { card?: { by: "helper"; choice: "once" | "deny"; said: string; reason?: string } } }) | undefined)?.shown?.card;
  // What the model says a command does (a shell tool's own `description`): the line says that, and the
  // command's start stands under it, one row. (Only a shell tool's: another tool's `description` is
  // what it writes, an issue's body, not what the call does.)
  // (Not for a command of another harness's the owner denied on its card: its line says it was asked, never what it would do.)
  const note = kind === "shell" && !ledger && state !== "unrun" && answered?.state !== "denied" && typeof input.description === "string" ? input.description.trim() : "";
  // (A plan update that was not applied says so as its verb, with the reason under its line: no state word, no step.)
  const what = rejected ? "" : waits ? `for ${waitsFor}, up to ${fmtWait(Number(input.timeout_ms ?? 300_000))}` : plan ? (planNow ? planNow.active ?? planNow.text : plan.length && planDone === plan.length ? "Every step done" : plan.length ? "Not started" : "No steps") : summary(kind, use.name, input, cwd, (result as { shown?: McpFileShown } | undefined)?.shown);
  const more = kind === "shell" ? moreLines(use) : 0;
  // The command's start under the model's words: cut by the row's end, and said to go on when it has more lines.
  const head = note && (state !== "waiting" || named) ? `${what}${more ? " …" : ""}` : "";
  const words = kind === "plan" || kind === "skill" || kind === "other" || kind === "mcp" || kind === "stop" || kind === "task-output";
  // (A command of another harness's that the owner denied on its card did not run: its record says only what it returned.)
  const labels = poll ? ["Checking output", "Checked output", "Check output"] : LABEL[kind];
  const verb = answered?.state === "denied" && isShell ? "Asked to run" : rejected ? "Plan update not applied" : state === "unrun" ? NOT_RUN : waits ? (state === "running" || state === "live" ? STATE_WORD.wait : ran ? "Waited" : "Wait") : labels?.[state === "running" || state === "live" ? 0 : ran ? 1 : 2] ?? FLEET_LABEL[use.name] ?? use.name;
  // What a change that was made, is being made or waits to be made adds and removes: one that failed or was turned away changed nothing.
  const changed = state === "ok" || state === "running" || state === "live" || state === "waiting";
  // A small change shows its lines under the closed line, as a failure shows its reason.
  // (Not while its approval card is open: the card carries the lines, the call's line says the tool and the path.)
  const small = useMemo(() => (!open && !peek && change && changed && state !== "waiting" ? smallChange(use) : null), [open, peek, change, changed, state, use]);
  // A call that ran and may have changed files has a quiet menu (right click, or the Menu key on its line):
  // "Revert from here", when it did. Text selected in it keeps the browser's own menu (copy).
  const restorable = !!sessionId && !peek && !!result && (isShell || kind === "edit" || kind === "write" || kind === "patch" || kind === "notebook");
  const onMenu = (e: MouseEvent<HTMLElement>) => {
    if (!sessionId || getSelection()?.toString()) return;
    const at = (e.target as Element).closest("a, input, textarea");
    if (at) return;
    e.preventDefault();
    const box = e.clientX || e.clientY ? null : e.currentTarget.getBoundingClientRect();
    const x = box ? box.left + 16 : e.clientX, y = box ? box.top + 24 : e.clientY;
    void import("./CallMenu.tsx").then((m) => m.openCallMenu({ sessionId, callId: use.id, x, y }));
  };
  return (
    <Collapsible.Root ref={root} open={open} onOpenChange={setPicked} className="k-tool-call group/tool" data-testid="tool-call" data-quote-from={`the ${use.name} call`} data-quote-out={`the output of ${use.name}`} data-call={use.id} data-tool={use.name} data-state={state} data-kind={kind} data-movable={isShell && movable(use.name, input) ? "" : undefined} data-marked={isMarked ? "" : undefined} data-hooked={hook ? "" : undefined} data-soft={soft ? "" : undefined} data-auto={picked === null ? "" : undefined} onContextMenu={restorable ? onMenu : undefined}>
      <Collapsible.Trigger className="k-line" title={note && command ? command.slice(0, 2000) : isShell && input.description ? `The model's note: ${input.description}` : undefined}>
        {/* The line's words, as one run of text: the verb (or what the model says the command does), how it
            stands, why the gate asks, what it was made on. Such a line wraps; the command's start under it does not. */}
        <span className="k-line-text" data-wrap={isMarked || note ? "" : undefined} data-note={note ? "" : undefined}>
          {note ? <span className="k-line-note" data-testid="call-note">{note}</span> : <span className="k-line-verb">{ledger ? "Not run" : verb}</span>}{" "}
          {ledger && <><span className="k-line-state" data-tone="idle" data-testid="call-ledger" title="It passed on these same files before: the answer is from the check ledger.">passed before, same files</span>{" "}</>}
          {state === "waiting" && <><WaitMark words={NEEDS_APPROVAL} testid="call-state" />{" "}</>}
          {state === "error" && !rejected && <><span className="k-line-state" data-tone={soft ? "note" : "fail"} data-testid="call-state">{noSuchTool(result) ? "no such tool" : shell.exit !== undefined ? `exit ${shell.exit}` : "failed"}</span>{" "}</>}
          {state === "denied" && <><span className="k-line-state" data-tone="own" data-testid="call-state">denied by you</span>{" "}</>}
          {state === "refused" && <><span className="k-line-state" data-tone="warn" data-testid="tool-refused">{turned?.by === "Hook" ? "blocked by a hook" : "refused"}</span>{" "}</>}
          {ended && <><span className="k-line-state" data-tone={ended === "cut" ? "warn" : "idle"} data-testid="tool-ended" title={ended === "cut" ? "A daemon restart cut this call. It may have partly run." : stoppedByUser(result?.content) ? "You stopped the turn while this call ran." : resultText(result)}>{ended === "cut" ? "cut by a restart" : CALL_STOPPED}</span>{" "}</>}
          {state === "unfinished" && <><span className="k-line-state" data-tone="idle" data-testid="call-state" title="The turn ended before this call had a result.">no result</span>{" "}</>}
          {state === "unrun" && <><span className="k-line-state" data-tone="idle" data-testid="call-state" title={resultText(result)}>{notRun(result?.content)}</span>{" "}</>}
          {/* Why it is marked, in a few words; the sentence is its title and stands in the opened call. */}
          {!quiet && gate.map((m) => <Fragment key={m.kind}><span className="k-line-state k-line-mark" data-tone="warn" data-testid="call-mark" data-mark={m.kind} title={m.why}>{m.short}</span>{" "}</Fragment>)}
          {hook?.input !== undefined && <><span className="k-line-state k-line-mark" data-tone="idle" data-testid="tool-rewritten">changed by a hook</span>{" "}</>}
          {hook?.allowed !== undefined && hook.input === undefined && <><span className="k-line-state k-line-mark" data-tone="idle" title="A hook of yours allowed it without asking you.">allowed by a hook</span>{" "}</>}
          {answered?.state === "allowed" && <><span className="k-line-state k-line-mark" data-tone="own" data-testid="call-answer" title="You allowed this one call on its card.">allowed by you</span>{" "}</>}
          {answered?.state === "denied" && state !== "denied" && <><span className="k-line-state k-line-mark" data-tone="own" data-testid="call-answer" title={answered.reason ? `You denied it on its card: ${answered.reason}` : "You denied it on its card."}>denied by you</span>{" "}</>}
          {card?.choice === "once" && <><span className="k-line-state k-line-mark" data-tone="own" data-testid="call-helper" title={`Its card was ${card.said}. This one call only: nothing more was granted.`}>allowed by the Helper</span>{" "}</>}
          {/* While its approval card is open the card carries what is asked: the line says only that it waits. */}
          {/* (When more than one call of its step waits, each line names its call, trimmed: it matches its card.) */}
          {/* (A change's line keeps its path while its card is open: the card shows the lines, not where they go.) */}
          {!note && (state !== "waiting" || named || change) && <span className="k-line-what" data-words={words ? "" : undefined}>{state === "waiting" && !change && what.length > NAMED_CHARS ? `${what.slice(0, NAMED_CHARS).trimEnd()}…` : what}</span>}
          {taskOutcome && <span className="k-line-what" data-words=""> · {taskOutcome}</span>}
          {/* Why it failed, short, at the end of the line: the whole output is under the line when it opens. */}
          {why && <>{" "}<span className="k-line-why" data-tone={soft ? "note" : "fail"} data-testid="tool-why" title={why}>{why}</span></>}
          {head && <span className="k-line-cmd" data-testid="call-command">{state === "waiting" && head.length > NAMED_CHARS ? `${head.slice(0, NAMED_CHARS).trimEnd()}…` : head}</span>}
        </span>
        <span className="k-line-end">
          {((more > 0 && !note) || (plan && plan.length > 0) || (change && changed) || nested.length > 0 || shell.background || showSession) && <Apart />}
          {/* The lines of a command after its first: at the line's end, where nothing cuts it. */}
          {more > 0 && !note && <span className="k-line-rest" data-testid="more-lines">+{more} {more === 1 ? "line" : "lines"}</span>}
          <MachineBadge sessionId={sessionId} callId={use.id} />
          {plan && plan.length > 0 && !rejected && <span className="k-line-plan" data-testid="plan-count"><Pips done={planDone} total={plan.length} />{planDone}/{plan.length}</span>}
          {change && changed && (change.added > 0 || change.removed > 0) && <Delta added={change.added} removed={change.removed} />}
          {!!instructionEdits?.length && <span className="k-line-rest" data-testid="tool-instruction-edit">{instructionEdits.length === 1 ? "instruction file" : `${instructionEdits.length} instruction files`}</span>}
          {/* What it brought along and where it went on: quiet words, no chips (nothing of it needs the owner). */}
          {nested.length > 0 && <span className="k-line-rest" data-testid="tool-nested" title={nested.map((n) => n.path).join("\n")}>+ {nested.length === 1 ? shortPath(nested[0]!.path, cwd) : `${nested.length} instruction files`}</span>}
          {shell.background && <span className="k-line-rest" data-testid="tool-background">background</span>}
          {showSession && <span className="k-line-rest">session {shell.session}</span>}
          {lead && <ThoughtMark />}
          {state === "running" && sessionId && !backgroundRunning && <CallClock sessionId={sessionId} />}
          {(state === "running" || state === "live") && <span className="k-line-run" aria-label="running" />}
        </span>
      </Collapsible.Trigger>
      {(rejected || ownReason || turned || (refused && sessionId) || card) && (
        <div className="k-under">
          {/* Who answered its card when it was the helper: on the owner's standing instruction, with its reason. */}
          {card && card.choice === "once" && <Under name="Helper" testid="tool-helper-answer">{`Allowed once on your standing instruction (Settings > Helper)${card.reason ? `: ${card.reason}` : "."}`}</Under>}
          {rejected && <Under tone="fail" testid="plan-rejected">{rejected} The plan before it stays.</Under>}
          {/* The owner's own words with their denial; none given, none shown. */}
          {ownReason && <Under name="You" testid="tool-denial">{ownReason}</Under>}
          {turned && <Under name={turned.by} testid="tool-refusal">{shortPaths(turned.why, cwd)}</Under>}
          {refused && sessionId && (
            // Who refused it and why, once, and the retry the owner can let through.
            <Under name={refused.by === "reviewer" ? "Reviewer" : refused.by === "streak" ? "Keel" : "Judge"} testid="tool-refusal" act={refused.retry
              ? <span className="k-under-act" data-testid="tool-retry-allowed">Retry allowed</span>
              : <button type="button" data-testid="tool-retry" onClick={() => allowRetry(sessionId, refused.id)} className="k-under-act k-out-link"><RotateCcw className="size-3" /> Allow one retry</button>}>
              {refused.by === "unavailable" ? "could not review it: " : refused.by === "streak" ? "refused it after repeated refusals: " : ""}{refused.reason}
            </Under>
          )}
        </div>
      )}
      {small && (
        <div className="k-line-change" data-testid="small-change" aria-hidden="true">
          {small.map((l, i) => <div key={i} data-kind={l.t === "+" ? "add" : "del"}><span>{l.t}</span>{l.text || " "}</div>)}
        </div>
      )}
      {hook && <HookRows hook={hook} asked={asked} name={use.name} cwd={cwd} />}
      {diagnostics.map((d, i) => <DiagnosticsRows key={i} d={d} />)}
      <Collapsible.Panel className="k-tool-panel overflow-hidden">
        <div className="k-tool-body">
          {!!instructionEdits?.length && <div className="k-under" data-testid="tool-instruction-detail">
            {instructionEdits.map((f) => <Under key={f.path} name={INSTRUCTION_SCOPE[f.scope]}><code title={f.path}>{shortPath(f.path, cwd)}</code>: {f.lines}</Under>)}
            <Under>Written to disk. This does not confirm the model loaded the new instructions.</Under>
          </div>}
          {gate.length > 0 && <p className="k-mark-why" data-testid="mark-why">{gate.map((m) => m.why).join(" ")}</p>}
          {lead}
          {/* (A stop's or a restart's words are written for the model, not printed by the command.) */}
          {pendingOutput}
          {isShell && !pendingOutput && <Terminal name={use.name} input={input} command={command} onLine={!note} out={ended && !String(result?.content ?? "").startsWith(RESTART_RAN) ? "" : out} running={state === "running"} movable={movable(use.name, input)} held={held && !shell.background} failed={state === "error"} sessionId={sessionId} callId={use.id} quiet={result ? quietEnd(result.content) : state === "waiting" ? WAITS_FOR_YOU : undefined} />}
          {plan && plan.length > 0 && <PlanCard items={plan} explanation={asText(input.explanation)} />}
          {files && (
            <CallDiff files={files} actions={(f) => (
              <>
                {kind === "write" && typeof input.content === "string" && <CopyButton text={String(input.content)} label="Copy the content" testid="copy-content" />}
                {(f as CallFile).full && <CopyButton text={(f as CallFile).full!} label={`Copy the path ${(f as CallFile).full}`} testid="copy-path" icon={<Link2 />} />}
              </>
            )} />
          )}
          {!files && pathOf(input) && !isShell && (
            <Copyable text={pathOf(input)!} label="Copy the path" testid="copy-path" className="k-tool-path">
              <span className="block truncate py-0.5 pr-9 font-mono text-caption text-faint" title={pathOf(input)}>{shortPath(pathOf(input)!, cwd)}</span>
            </Copyable>
          )}
          {use.json && (
            <div data-testid="tool-sent">
              <p className="text-caption text-muted">What the model sent</p>
              <Copyable text={use.json.raw} label="Copy what the model sent" testid="copy-sent"><pre className="k-out max-h-64">{use.json.raw}</pre></Copyable>
            </div>
          )}
          {!use.json && !files && !isShell && !plan && !live && (kind === "other" || kind === "task-output") && (
            <Copyable text={JSON.stringify(input, null, 2)} label="Copy the input" testid="copy-input">
              <pre className="k-out max-h-64 text-faint">{JSON.stringify(input, null, 2).slice(0, 4000)}</pre>
            </Copyable>
          )}
          {!isShell && !plan && out && (!files || state === "error") && (
            <ToolText text={out} failed={result?.is_error && !ended} />
          )}
          {!pendingOutput && out && <SavedOutput sessionId={sessionId} tool={use.name} text={out} />}
          {nested.map((n) => (
            <details key={n.path} className="rounded-md border border-line bg-sunken" data-testid="nested-instructions">
              <summary className="cursor-pointer px-2.5 py-1.5 text-caption text-muted">Instructions loaded: <span className="font-mono">{shortPath(n.path, cwd)}</span></summary>
              <pre className="max-h-64 overflow-auto border-t border-line p-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap break-words text-muted">{n.body}</pre>
            </details>
          ))}
          {memory.map((m, i) => (
            <details key={i} className="rounded-md border border-line bg-sunken" data-testid="tool-memory">
              <summary className="flex cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-caption text-muted"><Brain className="size-3.5 text-faint" />Memory from {m.source}<span className="text-faint">, {m.hook}</span></summary>
              <pre className="max-h-64 overflow-auto border-t border-line p-2.5 font-mono text-caption leading-relaxed whitespace-pre-wrap break-words text-muted">{m.body}</pre>
            </details>
          ))}
          <ResultAttachments result={result} sessionId={sessionId} />
        </div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export function ResultAttachments({ result, sessionId }: { result?: ToolResultBlock; sessionId?: string }) {
  const images = resultImages(result);
  const saved = (result as (ToolResultBlock & { shown?: { files?: SavedFile[] } }) | undefined)?.shown?.files;
  return <>
    {images.length > 0 && (
      <div className="flex flex-wrap gap-2">
        {images.map((im, i) => <img key={i} src={`data:${im.media_type};base64,${im.data}`} className="max-h-64 rounded-lg border border-line" alt="" />)}
      </div>
    )}
    {saved && sessionId && saved.length > 0 && (
      // The binary parts of the result, saved as files the model can open (src/tools/blob.ts).
      <div className="flex flex-wrap gap-2" data-testid="result-files">
        {saved.map((f) => {
          const dot = f.name.lastIndexOf(".");
          const stem = dot > 0 ? f.name.slice(0, dot) : f.name;
          const extension = f.name.slice(stem.length);
          return <a key={f.path} href={apiPath(`/api/sessions/${sessionId}/saved/${encodeURIComponent(f.path.split("/").pop()!)}`)} download={f.name} data-testid="result-file" title={`${f.path}, ${f.media_type}`}
            aria-label={`Download ${f.name} (${fmtSize(f.size)})`} className="flex h-10 min-w-0 max-w-64 items-center gap-2 rounded-lg border border-line bg-raised px-3 text-ui shadow-1 hover:border-line-strong">
            <FileText className="size-4 shrink-0 text-muted" />
            <span className="flex min-w-0"><span className="truncate">{stem}</span><span className="shrink-0">{extension}</span></span>
            <span className="shrink-0 text-micro tabular-nums text-faint">{fmtSize(f.size)}</span>
          </a>;
        })}
      </div>
    )}
  </>;
}

// Paths in a line of output as the call's own line names them: under the session's folder, else from the home folder.

// A plan's steps as marks: the done ones filled.
function Pips({ done, total }: { done: number; total: number }) {
  if (total > 12) return null;
  return <span className="k-pips" aria-hidden="true">{Array.from({ length: total }, (_, i) => <i key={i} data-done={i < done ? "" : undefined} />)}</span>;
}

// Lines added and removed, as every diff's head says them.
export function Delta({ added, removed }: { added: number; removed: number }) {
  return <span className="k-delta"><span className="text-ok">+{added}</span> <span className="text-danger">-{removed}</span></span>;
}

// The change a call made, as the lines of a diff: the same block Changes and
// Review show. `start`: the line of the file an edit began at, when the tool said so.
const WRITE_SHOWN = 800;
function callFiles(kind: ToolKind, use: ToolUseBlock, cwd?: string, start?: number): CallFile[] | null {
  const input: any = use.input ?? {};
  const { added, removed } = changeOf(use);
  const path = typeof input.file_path === "string" ? input.file_path : "";
  if (kind === "edit" && typeof input.old_string === "string" && typeof input.new_string === "string") {
    // Numbered when the tool said where in the file the text was: a number counted from the snippet's start would name the wrong line.
    let o = start ?? 0, n = start ?? 0;
    const no = (v: number) => (start === undefined ? undefined : v);
    const lines: PatchLine[] = diffLines(splitLines(input.old_string), splitLines(input.new_string)).map((op) =>
      op.t === "+" ? { kind: "add", text: op.line, new: no(n++) } : op.t === "-" ? { kind: "del", text: op.line, old: no(o++) } : { kind: "ctx", text: op.line, old: no(o++), new: no(n++) });
    return [{ path: shortPath(path, cwd), full: path, status: "M", added, removed, lines }];
  }
  if (kind === "write" && typeof input.content === "string") {
    const all = splitLines(input.content);
    const lines: PatchLine[] = all.slice(0, WRITE_SHOWN).map((text, i) => ({ kind: "add", text, new: i + 1 }));
    if (all.length > WRITE_SHOWN) lines.push({ kind: "hunk", text: `${all.length - WRITE_SHOWN} more lines` });
    return [{ path: shortPath(path, cwd), full: path, status: "A", added, removed, lines }];
  }
  if (kind === "patch") {
    return patchFiles(patchText(input)).map((f) => {
      let o = 1, n = 1;
      const known = f.op !== "update"; // a hunk of an update names its place by its context, not by a line number
      const lines: PatchLine[] = f.lines.map((l) =>
        l.startsWith("@@") ? { kind: "hunk", text: l }
          : l[0] === "+" ? { kind: "add", text: l.slice(1), new: known ? n++ : undefined }
          : l[0] === "-" ? { kind: "del", text: l.slice(1), old: known ? o++ : undefined }
          : { kind: "ctx", text: l.slice(1), old: known ? o++ : undefined, new: known ? n++ : undefined });
      return {
        path: f.moveTo ? `${shortPath(f.path, cwd)} → ${shortPath(f.moveTo, cwd)}` : shortPath(f.path, cwd), full: f.moveTo ?? f.path, status: f.op === "add" ? "A" : f.op === "delete" ? "D" : "M",
        added: lines.filter((l) => l.kind === "add").length, removed: lines.filter((l) => l.kind === "del").length, lines,
      };
    });
  }
  return null;
}

// Where a result was cut to fit: the command's whole output is in its log.
const TOO_LARGE = /^Output too large \(([\d.]+ ?KB)\)\. Full output saved to: [^\r\n]+\n\nPreview \(first ([\d.]+ ?KB)\):\n([\s\S]*?)\n\.\.\.\n?([\s\S]*)$/;
const CUT = /\n\n\[\.\.\. (\d+) (characters|chars|bytes) cut[^\r\n]*\]\n\n/;

// The output of a command, in the program's own colors (a test run's red and green): a failed
// command's passing lines are not red. The command stands above it where the call's line does not
// hold it: several lines, a long one, or a line that says the model's words for it (`onLine` false).
// `held`: the command ran with its card open, has ended, and the card stays as it stood until it has
// left the view: the tail of the output it was following.
// (Not a command that was moved to the background: its result says so, and that is what its card shows.)
// A command that has not run has no output to be missing: it says why instead of "No output.".
const WAITS_FOR_YOU = "Not run: waits for your approval";
// `quiet`: what the output says when the call has ended and printed nothing (who stopped it, if anyone did).
// `failed`: the command failed: its output opens at the first line that says the error, not at its start or its end.
const movable = (name: string, input: any) => MOVABLE.has(name) && !input?.run_in_background && !input?.is_background;

function Terminal({ name, input, command, onLine, out, running, movable: canMove, held, failed, sessionId, callId, quiet = "No output." }: { name: string; input: any; command: string; onLine: boolean; out: string; running?: boolean; movable?: boolean; held?: boolean; failed?: boolean; sessionId?: string; callId?: string; quiet?: string }) {
  const body = shellBody(name, out).trimEnd();
  const preview = useMemo(() => readShellPreview(body), [body]);
  const big = preview ? null : TOO_LARGE.exec(body);
  const cut = preview || big ? null : CUT.exec(body);
  const [edge, setEdge] = useState<"beginning" | "end">("end");
  const shown = preview ? preview[edge] : big ? big[3]! : body;
  const note = preview?.note ?? big?.[4];
  const [whole, setWhole] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  const following = running || (held && !!callId && !!tails.get(callId)?.text);
  const showEdges = !whole && !(following && sessionId && callId) ? preview : null;
  useLayoutEffect(() => {
    const pre = box.current;
    if (!pre || !showEdges) return;
    const position = () => { pre.scrollTop = edge === "end" ? pre.scrollHeight : 0; };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(pre);
    return () => observer.disconnect();
  }, [showEdges, edge, shown]);
  // The row under a running command that can move keeps its place while the call is held open after it ends: it says so
  // there, so the lines above do not drop by its height at the moment the command ends (lib/held.ts keeps a held call as it stood).
  const barred = useRef(false);
  if (running && canMove) barred.current = true;
  useLayoutEffect(() => { if (failed && box.current) scrollToError(box.current); }, [failed, shown]);
  const above = !!command && (!onLine || command.includes("\n") || command.length > LINE_COMMAND);
  return (
    <div className="k-terminal k-copyable overflow-hidden rounded-md border border-line bg-code font-mono text-caption leading-relaxed" data-testid="terminal">
      {above && (
        <Copyable text={command} label="Copy the command" testid="copy-command">
          <pre className="border-b border-line px-2.5 py-2 pr-9 whitespace-pre-wrap break-all text-fg" data-testid="terminal-command">
            <span className="select-none text-accent-ink">$ </span>{command}
          </pre>
        </Copyable>
      )}
      {name === "write_stdin" && input.chars && <pre className="border-b border-line px-2.5 py-1.5 text-accent-ink">{JSON.stringify(input.chars)}</pre>}
      {/* A held call goes on showing what its follower showed; one whose follower never got a line shows its result. */}
      {following && sessionId && callId ? <CallLog sessionId={sessionId} callId={callId} follow ended={!running} failed={failed} quiet={quiet} />
        : whole && sessionId && callId ? <CallLog sessionId={sessionId} callId={callId} endAt={edge === "end" ? preview?.bytes : undefined} onLeave={() => setWhole(false)} />
        : shown ? (
          <Copyable text={() => stripAnsiText(shown)} label={showEdges ? `Copy the ${edge} of the output` : "Copy the output"} testid="copy-output">
            {cut ? (
              <pre ref={box} className="max-h-80 overflow-auto px-2.5 py-2 pr-16 whitespace-pre-wrap break-all text-muted">
                <Ansi text={shown.slice(0, cut.index)} />
                <span className="k-out-gap" data-testid="output-gap">{Number(cut[1]).toLocaleString("en-US")} {cut[2] === "bytes" ? "bytes" : "characters"} not shown here</span>
                <Ansi text={shown.slice(cut.index + cut[0].length)} />
              </pre>
            ) : <pre ref={box} className={cn(showEdges ? "max-h-48 break-words" : "max-h-80 break-all", "overflow-auto px-2.5 py-2 pr-16 whitespace-pre-wrap text-muted")}><Ansi text={shown} /></pre>}
          </Copyable>
        ) : !running && <p className="px-2.5 py-2 pr-16 font-sans text-faint" data-testid="no-output">{quiet}</p>}
      {running && canMove && sessionId && callId ? (
        <div className="k-out-more" data-testid="move-bar">
          {/* Its key is in its tooltip, where the owner looks for it: no key caps standing beside every running command. */}
          <button type="button" data-testid="move-to-background" className="k-out-link" onClick={(ev) => void moveToBackground(sessionId, { call: callId }, ev.currentTarget)}
            aria-keyshortcuts={BACKGROUND_COMMAND_KEYS} title={`The command goes on behind the call and you are told when it ends${matchMedia("(pointer: coarse)").matches ? "" : ` (${keyLabel(BACKGROUND_COMMAND_KEYS).join(" ")})`}`}>
            <ArrowDownToLine className="size-3.5" />Move to the background
          </button>
        </div>
      ) : !running && held && barred.current && (
        <div className="k-out-more" data-testid="move-ended"><span className="k-out-link text-faint">The command ended.</span></div>
      )}
      {/* The command is on the call's line: its copy button stands with the output's. */}
      {!above && command && <CopyButton text={command} label="Copy the command" testid="copy-command" icon={<SquareTerminal />} className="k-copy-corner k-copy-second" />}
      {(showEdges || ((big || cut) && !whole && !running && !held)) && (
        <div className="k-out-more" data-testid="output-more">
          {showEdges ? <>
            <div className="k-out-edges" role="group" aria-label="Output excerpt">
              <button type="button" aria-pressed={edge === "beginning"} onClick={() => setEdge("beginning")}>Beginning</button>
              <button type="button" aria-pressed={edge === "end"} onClick={() => setEdge("end")}>End</button>
            </div>
            <span title={`${showEdges.bytes.toLocaleString()} bytes`}>{fmtSize(showEdges.bytes)}</span>
          </> : <span>{big ? `The first ${big[2]} of ${big[1]} of output.` : "The start and the end of a long output."}</span>}
          {sessionId && callId && <button type="button" data-testid="output-whole" onClick={() => setWhole(true)} className="k-out-link">{showEdges ? "Open full log" : "Show the whole output"}</button>}
        </div>
      )}
      {note?.trim() && <pre className="border-t border-line px-2.5 py-1.5 whitespace-pre-wrap break-all text-faint">{note.trim()}</pre>}
    </div>
  );
}

// The output of a call's command from its log: followed while it runs (the
// newest part, as the Terminal pane keeps it), or read from its start a part
// at a time. Followed only while the page is in view: a log that is not there
// yet, or a link that dropped, is asked for less and less often, and any other
// failure is said once and ends the following (the result has the output when the command ends).
// `none`: no command of the call has started yet (a follower's answer).
type LogPart = { text: string; from: number; to: number; size: number; running?: boolean; job?: string; none?: boolean };
const POLL_MS = 1000, POLL_MAX_MS = 15_000;
// What a follower has shown of a call's output, and how far it has read, by call.
const tails = new Map<string, { text: string; at: number }>();
// `ended`: the command a follower follows has ended: it reads what is left once and asks no more.
// `quiet`: what a follower says once the command has ended with nothing printed.
// `failed`: the command it followed has failed: the box goes from the end to the first line that says the error, when one does.
function CallLog({ sessionId, callId, endAt, follow, ended, failed, onLeave, quiet }: { sessionId: string; callId: string; endAt?: number; follow?: boolean; ended?: boolean; failed?: boolean; onLeave?: () => void; quiet?: string }) {
  const over = useRef(false);
  over.current = !!ended;
  // (A follower starts from what was followed of this call before: the call is drawn by more than one
  // component in its life, a step of one call and then of several, and its card must not stand empty between.)
  const [text, setText] = useState(follow ? tails.get(callId)?.text ?? "" : "");
  const [part, setPart] = useState<LogPart | null>(null);
  const [cursor, setCursor] = useState<{ from: number } | { before: number }>(() => endAt === undefined ? { from: 0 } : { before: endAt });
  const [gone, setGone] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const job = useRef<string | null>(null);
  const read = (from: number, before?: number) => {
    const jobPath = job.current ?? `call/${encodeURIComponent(callId)}`;
    const extra = before !== undefined ? `&before=${before}` : follow ? "&follow=1" : "";
    return api<LogPart>(`/api/sessions/${sessionId}/terminal/${jobPath}/log?from=${from}${extra}`)
      .then((r) => { if (r.job) job.current = r.job; return r; });
  };
  useEffect(() => {
    let stop = false;
    let t: Timer | undefined;
    if (!follow) {
      // Older peers only read forwards. Send their starting offset alongside the exclusive end.
      const page = "before" in cursor ? read(Math.max(0, cursor.before - 64 * 1024), cursor.before) : read(cursor.from);
      page.then((r) => { if (!stop) { setText(r.text); setPart(r); } }).catch((e) => {
        if (!stop) { if (e.status === 404) setGone(true); else reportError(e, { at: "call log" }); }
      });
      return () => { stop = true; };
    }
    let at = tails.get(callId)?.at ?? 0, wait = POLL_MS;
    const pull = async () => {
      t = undefined;
      // Not while the page is hidden: it goes on when the page shows again.
      if (document.hidden) return;
      // A pull that began after the end and reached the log's end is the last.
      let more = !over.current, skipped = false;
      try {
        // Caught up in a few reads; far behind, the newest part is what a follower shows.
        for (let n = 0; !stop && n < 8; n++) {
          const r = await read(at);
          // No command of this call yet: asked again later, each time later.
          if (r.none) { wait = Math.min(wait * 2, POLL_MAX_MS); break; }
          wait = POLL_MS;
          if (r.to > at) {
            const add = r.text, to = r.to, fresh = skipped;
            skipped = false;
            setText((m) => { const next = bounded(fresh ? add : m + add, 64 * 1024).text; if (tails.size > 24) tails.clear(); tails.set(callId, { text: next, at: to }); return next; });
            at = r.to;
          }
          if (r.to >= r.size) break;
          if (n === 6 && r.size - 32 * 1024 > at) { at = r.size - 32 * 1024; skipped = true; }
          if (n === 7) more = true;
        }
      } catch (e) {
        // No command of this call yet (it has not started, or it is not a command of this machine): asked again later, each time later.
        // (No status: the link dropped under the read, and the log is there when it is back, after the command's end too.)
        const { status } = e as { status?: number };
        if (status !== 404) reportError(e, { at: "call log" });
        if (status !== undefined && status !== 404) return;
        if (status === undefined) more = true;
        wait = Math.min(wait * 2, POLL_MAX_MS);
      }
      if (!stop && more) t = setTimeout(pull, wait);
    };
    const shown = () => { if (!document.hidden && !stop && t === undefined) t = setTimeout(pull, 0); };
    document.addEventListener("visibilitychange", shown);
    t = setTimeout(pull, 150);
    return () => { stop = true; clearTimeout(t); document.removeEventListener("visibilitychange", shown); };
  }, [sessionId, callId, follow, cursor]);
  useLayoutEffect(() => {
    const p = pre.current;
    if (!p) return;
    if (follow && ended && failed && scrollToError(p)) return;
    p.scrollTop = follow || "before" in cursor ? p.scrollHeight : 0;
  }, [text, part, follow, ended, failed, cursor]);
  if (gone) return <p className="k-out-more" data-testid="output-gone"><span>The command's log is no longer kept.</span>{onLeave && <button type="button" onClick={onLeave} className="k-out-link">Back</button>}</p>;
  return (
    <>
      {part && (
        <div className="k-out-more" data-testid="output-log-bar">
          <span className="tabular-nums">The whole output, {part.from.toLocaleString("en-US")} to {part.to.toLocaleString("en-US")} of {part.size.toLocaleString("en-US")} bytes</span>
          {part.from > 0 && <button type="button" data-testid="output-prev" className="k-out-link" onClick={() => setCursor({ before: part.from })}>Earlier part</button>}
          {part.to < part.size && <button type="button" data-testid="output-next" className="k-out-link" onClick={() => setCursor({ from: part.to })}>Next part</button>}
          {onLeave && <button type="button" data-testid="output-leave" className="k-out-link" onClick={onLeave}>Show less</button>}
        </div>
      )}
      {/* A command that has printed nothing yet is one quiet line, not an empty box. */}
      {follow && !ended && !text && !part ? <p data-testid="live-output" data-silent="" className="k-out-silent">No output yet</p> : <pre ref={pre} data-testid={follow ? "live-output" : "whole-output"} aria-live={follow ? "off" : undefined} className={cn("overflow-auto px-2.5 py-2 pr-9 whitespace-pre-wrap break-all text-muted", follow ? "max-h-56" : "max-h-96")}>
        {text ? <Ansi text={text} /> : <span className="text-faint">{follow ? (ended ? quiet ?? "No output." : "No output yet.") : part ? "Nothing here." : "Reading the log."}</span>}
      </pre>}
    </>
  );
}

// The steps of a plan, as a list: under a plan update's line in the conversation, and in the strip above the message box.
// `live`: the list is the plan as it stands now (the strip): the step in progress pulses.
export function PlanCard({ items, explanation, live }: { items: PlanItem[]; explanation?: string; live?: boolean }) {
  return (
    <div className="k-plan px-3 py-2" data-testid="plan">
      {explanation && <p className="mb-2 text-caption text-muted">{explanation}</p>}
      <ul className="flex flex-col gap-1">
        {items.map((it, i) => (
          <li key={i} className="flex items-start gap-2 text-ui leading-snug" data-status={it.status}>
            <span className="mt-0.5 shrink-0">
              {it.status === "completed" ? <Check className="size-3.5 text-ok" />
                : it.status === "in_progress" ? <CircleDot className={cn("size-3.5 text-accent-ink", live && "animate-pulse-dot")} />
                : it.status === "cancelled" ? <X className="size-3.5 text-faint" />
                : <Circle className="size-3.5 text-faint" />}
            </span>
            <span className={cn(
              it.status === "completed" && "text-muted line-through decoration-line-strong",
              it.status === "in_progress" && "font-medium text-fg",
              it.status === "cancelled" && "text-faint line-through",
              it.status === "pending" && "text-fg/85",
            )}>{it.status === "in_progress" && it.active ? it.active : it.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
