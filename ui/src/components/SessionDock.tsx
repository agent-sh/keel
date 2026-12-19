// Above the composer, two lines. The first: the session's plan, its agents and its background commands. The second
// (DockNow.tsx): what the turn does now, its folder and project, and what it changed (with the landing when its
// branch is ready).
import { Collapsible } from "@base-ui/react/collapsible";
import { Popover } from "@base-ui/react/popover";
import { ChevronRight, FileDiff, Hourglass, ListChecks, ListTodo, Plug, Square, SquareTerminal } from "lucide-react";
import { clockOf, usePace } from "../lib/pace.ts";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "../../../src/core/types.ts";
import { readyToLand, toLand } from "../../../src/board/rules.ts";
import { rootOf } from "../lib/agent-tree.ts";
import { useBoard, useTreeMark } from "../lib/board.ts";
import { useChanged, type Changed } from "../lib/session-changes.ts";
import { branchLine } from "../lib/branch.ts";
import { actions, api, liveNow, onFeature, readAtOpen, reportError, reportUnlessGone, useStore, whileLinked, type JobView } from "../lib/store.ts";
import { every } from "../lib/clock.ts";
import { splitId } from "../lib/fleet-ids.ts";
import { stopKind } from "../../../src/core/stops.ts";
import { loadSkillCommands } from "../lib/tools-ui.ts";
import { planLine, planState, turnsSince, useMinute } from "../lib/plan-age.ts";
import { PLAN_TOOLS, planItems, toolKind } from "../lib/tools.ts";
import { useUI } from "../lib/ui.ts";
import { hasAsks } from "../lib/asks-eligible.ts";
import { PlanCard } from "./ToolCall.tsx";
import { openPanel } from "./SidePanel.tsx";
import { DockNow } from "./DockNow.tsx";
import { Mark } from "./Mark.tsx";
import { countWord, STATE_WORD } from "../../../src/core/state-words.ts";
import { goToAsk, useQueue } from "./AnswerQueue.tsx";
import { useCalm } from "../lib/focus.ts";
import { PHONE_QUERY } from "../lib/phone.ts";

// The tree review (land, send back or drop each area), the one action the work board offers for landing.
const TreeReviewDialog = lazy(() => import("./TreeReview.tsx").then((m) => ({ default: m.TreeReviewDialog })));
import { AgentsDock, useAgentsTally } from "./automation/AgentsDock.tsx";
import { auto, useAuto, type WaitRecord } from "../lib/automation.ts";

const since = (t: number) => {
  const s = Math.max(0, Math.round((liveNow() - t) / 1000)); // stopped while the daemon is unreachable
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

const recentJobsSince = () => Date.now() - 60_000;

// The session's background commands. For a session of this daemon the list
// is read when the session is shown, when the daemon says it changed (a
// command started, went on in the background or ended: the "jobs" frame) and
// at a reconnect. The popup follows a running command's last line while it is shown.
// A session on another machine may be on a daemon that does not send the frame:
// keep checking its running commands, and read as its turn starts and ends.
function useJobs(sessionId: string, working: boolean) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [open, setOpen] = useState(false);
  const refresh = useRef<((opening: boolean) => void) | null>(null);
  const remote = !!splitId(sessionId);
  const turn = remote && working;
  useEffect(() => {
    let stop = false;
    let active = false;
    let reading = false;
    let changed = false;
    let failed = false;
    const load = async () => {
      if (stop) return;
      if (reading) {
        changed = true;
        return;
      }
      reading = true;
      changed = false;
      try {
        const r = await actions.jobs(sessionId, recentJobsSince());
        if (stop) return;
        // A session placed on another machine answers from there, perhaps without the list.
        // Snapshots arrive in order, so an active session can show progress even as more changes arrive.
        const list = r.jobs ?? [];
        active = list.some((j) => j.running && j.background);
        failed = false;
        setJobs(list);
      } catch (e) {
        failed = true;
        if (!stop) reportError(e, { at: "jobs" });
      } finally {
        reading = false;
        // A burst of starts and finishes during the read takes one fresh snapshot.
        if (changed && !stop) void load();
      }
    };
    refresh.current = (opening) => {
      if (active && whileLinked() && (opening || (!reading && !failed))) void load();
    };
    const again = readAtOpen(load);
    const off = onFeature({ frame: (f) => { if (f.name === "jobs" && f.session_id === sessionId) void load(); }, reconnect: again });
    return () => { stop = true; refresh.current = null; off(); };
  }, [sessionId, turn]);
  const showOutput = useCallback((visible: boolean) => {
    setOpen(visible);
    if (visible) refresh.current?.(true);
  }, []);
  // An exited command can leave live children. Their disappearance is discovered on a read.
  const follow = jobs.some((j) => j.running && j.background && (open || remote || j.ended !== undefined));
  useEffect(() => follow ? every(2000, () => refresh.current?.(false)) : undefined, [follow, sessionId]);
  // Age completed commands out between reads, including on older daemons that send the full list.
  const since = recentJobsSince();
  return { jobs: jobs.filter((j) => j.background && (j.running || (j.ended ?? 0) > since)), showOutput };
}


// What the session changed, as the last part of the bottom line: its files and lines, which open the Changes panel.
// Where the session is in a tree with agents and its branch has nothing left but the landing (its own, or every branch of a
// coordinator's tree that waits to land), it says so and offers the board's own action: the tree review.
function ChangesPart({ changed, ready, land }: { changed: Changed | null; ready: boolean; land?: Session }) {
  const [landing, setLanding] = useState(false);
  if (!changed && !ready) return null;
  return (
    <span className="k-now-changes" data-testid="dock-changes" data-ready={ready || undefined}>
      {changed && (
        <button type="button" className="k-now-seg" data-testid="dock-changes-open" title="The files this session changed, with a revert for each" aria-label={`${changed.files} ${changed.files === 1 ? "file" : "files"} changed, ${changed.added} lines added, ${changed.removed} removed: open the changes`} onClick={() => openPanel("changes")}>
          <FileDiff className="k-docket-glyph" aria-hidden="true" />
          <span className="k-now-count" data-testid="dock-changes-count">
            <span className="k-now-files">{changed.files} {changed.files === 1 ? "file" : "files"}</span>
            <span className="font-mono text-micro text-ok">+{changed.added}</span>
            <span className="font-mono text-micro text-danger">-{changed.removed}</span>
          </span>
        </button>
      )}
      {ready && <span className="k-now-ready" data-testid="dock-ready">Ready to land</span>}
      {ready && land && <button type="button" className="k-docket-act" data-testid="dock-land" title="Every agent's branch as one diff by area: land, send back or drop each area" onClick={() => setLanding(true)}>Land</button>}
      {landing && land && <Suspense fallback={null}><TreeReviewDialog session={land} onClose={() => setLanding(false)} /></Suspense>}
    </span>
  );
}

// The work board's say, read only where the session has agents in its tree (or is one), as the Board panel reads
// it, so a session with none costs no board.
function BoardChangesPart({ sessionId, root, changed }: { sessionId: string; root: string; changed: Changed | null }) {
  const b = useBoard(root);
  const rootSession = useStore((s) => s.sessions[root]);
  // An agent's own branch; a coordinator's whole tree (what is left to land, and all of it ready).
  const rows = b ? (root === sessionId ? b.rows.filter((r) => toLand(r)) : b.rows.filter((r) => r.session_id === sessionId)) : [];
  const ready = rows.length > 0 && rows.every((r) => readyToLand(r));
  return <ChangesPart changed={changed} ready={ready} land={rootSession} />;
}

// The session's background commands: one chip in the line of the plan and the agents that opens each command, its
// last line and its end, with Stop for one that runs.
function JobsChip({ sessionId, jobs, calls, cut, showOutput }: { sessionId: string; jobs: JobView[]; calls: WaitRecord[]; cut: Set<string>; showOutput: (visible: boolean) => void }) {
  const popup = useRef<HTMLDivElement>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    popup.current = node;
    showOutput(!!node);
  }, [showOutput]);
  const n = jobs.length + calls.length;
  const running = jobs.filter((j) => j.running).length + calls.length;
  // Commands, MCP calls that went on in the background, or both under one word.
  const word = !calls.length ? (n === 1 ? "command" : "commands") : !jobs.length ? (n === 1 ? "call" : "calls") : "in the background";
  const words = `${n} ${word}`;
  return (
    <Popover.Root>
      <Popover.Trigger className="k-docket-line k-docket-jobs" data-testid="dock-jobs" data-running={running > 0 || undefined} aria-label={`${words}${running ? `, ${running} running` : ""}`} title={words}>
        <SquareTerminal className="k-docket-glyph" aria-hidden="true" />
        <span className="k-docket-jobs-n k-face-figure">{n}</span>
        <span className="k-docket-jobs-word">{word}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={8} align="end" side="top" className="z-50 outline-none">
          <Popover.Popup ref={attach} initialFocus={popup} tabIndex={-1} aria-label="Background work" data-testid="dock-jobs-popup" className="w-[min(30rem,calc(100vw-1rem))] max-h-[70vh] overflow-y-auto rounded-lg border border-line bg-raised py-1 shadow-3">
            {jobs.map((j) => <JobRow key={j.id} sessionId={sessionId} j={j} cut={cut} />)}
            {calls.map((w) => <McpCallRow key={w.id} w={w} />)}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function JobRow({ sessionId, j, cut }: { sessionId: string; j: JobView; cut: Set<string> }) {
  return (
    <div className="k-docket-line k-docket-job" data-testid="dock-job" data-running={j.running || undefined}>
      {/* A command at work is drawn in work's color; one that ended steps back. */}
      <SquareTerminal className="k-docket-glyph" />
      <span className="min-w-0 max-w-[40%] shrink-0 truncate text-fg max-md:max-w-none max-md:shrink max-md:flex-1 max-md:whitespace-normal max-md:break-words" title={j.id}>{j.description ?? j.command}</span>
      {/* On a phone what it last wrote, its id and its time are a line under its name. */}
      <span className="k-job-meta">
        <span className="min-w-0 flex-1 truncate font-mono text-micro text-faint max-md:whitespace-normal max-md:break-all" title={j.last} data-testid="dock-job-last">{j.last}</span>
        {/* Its id is the tooltip of its name at a desk; a phone opens no tooltip, so there it is a word. */}
        {j.external && <span className="shrink-0 text-micro text-faint" data-testid="dock-job-external">{j.external}</span>}
        <span className="shrink-0 font-mono text-micro text-faint md:hidden" data-testid="dock-job-id">{j.id}</span>
        <span className="k-face-figure shrink-0 text-micro text-faint">
          {j.running ? since(j.started) : j.stop_reason === "was stopped by the owner" ? "Stopped by you" : j.stop_reason ? j.stop_reason.replace(/^was /, "") : j.signal ? `killed by ${j.signal}`
            // Its call was cut by a restart and the command went on without it: said as that, not as a bare exit code beside "cut".
            : j.call_id && cut.has(j.call_id) ? (j.exit_code == null ? "went on after the restart, then ended" : j.exit_code === 0 ? "went on after the restart and finished" : `went on after the restart and failed (exit ${j.exit_code})`)
            : j.exit_code == null ? "ended, exit unknown" : `exit ${j.exit_code}`}
        </span>
      </span>
      {j.running && j.can_stop !== false && (
        <button
          type="button"
          title={`Stop ${j.external ?? j.id}`}
          data-testid="dock-job-stop"
          onClick={() => actions.stopJob(sessionId, j.id).catch(reportError)}
          className="k-job-stop -mr-1 grid size-ctl-sm place-items-center rounded-md text-faint hover:bg-danger-soft hover:text-danger"
        >
          <Square className="size-3" />
        </button>
      )}
    </div>
  );
}

// An MCP call that went on in the background is a wait of the session (src/automation/mcp-calls.ts): listed beside
// the commands with its server and tool, and stopping it cancels the wait.
function McpCallRow({ w }: { w: WaitRecord }) {
  const c = w.spec as Extract<WaitRecord["spec"], { kind: "mcp_call" }>;
  const server = c.server ?? c.label.slice(0, Math.max(0, c.label.length - c.tool.length - 2));
  return (
    <div className="k-docket-line k-docket-job" data-testid="dock-job" data-kind="mcp" data-running>
      <Plug className="k-docket-glyph" />
      <span className="min-w-0 max-w-[40%] shrink-0 truncate text-fg max-md:max-w-none max-md:shrink max-md:flex-1 max-md:whitespace-normal max-md:break-words" title={w.id} data-testid="dock-mcp-tool">{c.tool}</span>
      <span className="k-job-meta">
        <span className="min-w-0 flex-1 truncate font-mono text-micro text-faint" data-testid="dock-mcp-server">{server}</span>
        <span className="k-face-figure shrink-0 text-micro text-faint">{since(c.started)}</span>
      </span>
      <button
        type="button"
        title={`Stop ${c.label}`}
        data-testid="dock-job-stop"
        onClick={() => auto.cancelWait(w.id).catch(reportError)}
        className="k-job-stop -mr-1 grid size-ctl-sm place-items-center rounded-md text-faint hover:bg-danger-soft hover:text-danger"
      >
        <Square className="size-3" />
      </button>
    </div>
  );
}

// Who else waits on the owner while this pane's session asks nothing: one quiet item at the end of the dock's line,
// by name when it is one. A press goes there the answering sequence's way (AnswerQueue.tsx), so the answers lead
// back to this pane: reading one agent, the owner answers another without finding either in the list.
// The ids, the first to go to first ("" when none). Its own agents are not elsewhere (what they ask shows here), a
// session that asks has the chip above its cards, Focus has its line and a phone its bar.
function useNeedElsewhere(sessionId: string): string {
  const ids = useQueue((s) => (s.order.includes(sessionId) ? "" : s.order.filter((id) => !s.above[id]?.includes(sessionId)).join(" ")));
  return useCalm() || matchMedia(PHONE_QUERY).matches ? "" : ids;
}
function NeedElsewhere({ ids }: { ids: string }) {
  const list = ids.split(" ");
  const title = useStore((s) => s.sessions[list[0]!]?.title || "A session");
  const words = list.length === 1 ? `${title} ${STATE_WORD.need.toLowerCase()}` : countWord("need", list.length);
  return (
    <button type="button" className="k-docket-line k-docket-need" data-testid="dock-others" title={`${words}. Answer and come back here.`} onClick={() => goToAsk(list[0]!)}>
      <Mark w="need" className="!size-2" /><span className="min-w-0 truncate">{words}</span>
    </button>
  );
}

// `panel`: this pane has the side panel. While its Tasks tab is open the plan
// is read there, and the strip here gives way: the plan shows once.
export function SessionDock({ sessionId, panel }: { sessionId: string; panel?: boolean }) {
  const inPanel = useUI((s) => !!panel && s.panel === "tasks");
  const events = useStore((s) => s.events[sessionId]);
  const head = useStore((s) => s.sessions[sessionId]?.head);
  const working = useStore((s) => s.sessions[sessionId]?.phase === "working");
  const workspace = useStore((s) => s.sessions[sessionId]?.workspace);
  useEffect(() => { if (workspace) loadSkillCommands(workspace); }, [workspace]);
  // The calls a daemon restart cut: a command of one may have gone on by itself.
  const cut = useMemo(() => new Set((events ?? []).flatMap((e) => (e.kind === "tool_result" ? e.data.results.filter((r: { content: unknown }) => stopKind(r.content) === "cut").map((r: { tool_use_id: string }) => r.tool_use_id) : []))), [events]);
  // The newest plan the tool accepted on the branch the next reply goes to:
  // a rejected update (or one still on its way) leaves the one before standing.
  const held = useMemo(() => {
    if (!events) return null;
    const line = branchLine(sessionId, events, head ?? null);
    const accepted = new Set<string>();
    for (const e of line) if (e.kind === "tool_result") for (const r of e.data.results) if (!r.is_error) accepted.add(r.tool_use_id);
    for (let i = line.length - 1; i >= 0; i--) {
      const e = line[i]!;
      if (e.kind !== "assistant") continue;
      for (let k = e.data.blocks.length - 1; k >= 0; k--) {
        const b = e.data.blocks[k];
        if (b.type === "tool_use" && toolKind(b.name) === "plan" && accepted.has(b.id)) return { plan: planItems(b.name, b.input), at: e.ts, before: 0 };
      }
    }
    // The page holds the end of the branch: a plan accepted before that part is asked for.
    return { plan: null, at: 0, before: line.length && line[0]!.parent !== null ? line[0]!.seq : 0 };
  }, [events, head]);
  const [older, setOlder] = useState<{ key: string; plan: ReturnType<typeof planItems> | null; at: number; turns: number } | null>(null);
  const key = held?.before ? `${sessionId} ${held.before}` : "";
  useEffect(() => {
    if (!key) return;
    let stop = false;
    api<{ call: { name: string; input: unknown } | null; ts?: number; turns?: number }>(`/api/sessions/${sessionId}/last-call?names=${PLAN_TOOLS.join(",")}&before=${held!.before}`)
      .then((r) => { if (!stop) setOlder({ key, plan: r.call ? planItems(r.call.name, r.call.input) : null, at: r.ts ?? 0, turns: r.turns ?? 0 }); })
      .catch((e) => reportUnlessGone(e, { at: "dock plan" }));
    return () => { stop = true; };
  }, [key]);
  const plan = held?.plan ?? (older?.key === key ? older.plan : null);
  const { jobs, showOutput } = useJobs(sessionId, working);
  const allWaits = useAuto((s) => s.waits);
  const calls = useMemo(() => Object.values(allWaits).filter((w) => w.session_id === sessionId && w.kind === "mcp_call" && w.status === "active").sort((a, b) => (a.spec as any).started - (b.spec as any).started), [allWaits, sessionId]);
  const changed = useChanged(sessionId);
  const root = useStore((s) => rootOf((id) => s.sessions[id]?.parent_id, sessionId));
  const tree = useTreeMark(root);
  const agents = useAgentsTally(sessionId);
  // A plan the session left alone while it went on is one quiet line (lib/plan-age.ts); a finished or
  // marked-finished one is not shown. (An older plan whose age is not known yet is shown as it stands.)
  const clock = useMinute();
  const doneMs = useStore((s) => s.sessions[sessionId]?.settings.done_ms);
  const archived = useStore((s) => !!s.sessions[sessionId]?.archived);
  const known = held?.plan ? { at: held.at, turns: events ? turnsSince(events, held.at) : 0 } : older?.key === key && older.at ? { at: older.at, turns: older.turns + (events ? turnsSince(events, 0) : 0) } : null;
  const state = plan && known ? planState({ ...known, now: clock, working, items: plan, endedAt: archived ? Number.MAX_SAFE_INTEGER : doneMs }) : "live";
  const active = !inPanel && plan && plan.some((p) => p.status !== "completed" && p.status !== "cancelled") && state !== "ended";
  const done = plan?.filter((p) => p.status === "completed").length ?? 0;
  const now = plan?.find((p) => p.status === "in_progress");
  const planLineEl = active && plan ? (
    <Collapsible.Trigger className="k-docket-line k-docket-planline" data-testid="dock-plan">
      <ListChecks className="k-docket-glyph" />
      {state === "stale" && known ? (
        <span className="k-docket-step min-w-0 truncate text-faint" data-testid="dock-plan-stale">{planLine("stale", { ...known, now: clock, items: plan })}</span>
      ) : (
        <>
          <span className="k-face-figure k-docket-n">{done}/{plan.length}</span>
          <span className="k-docket-step min-w-0 truncate">{now ? (now.active ?? now.text) : "Plan"}</span>
        </>
      )}
      <ChevronRight className="k-docket-more transition-transform group-data-[open]/plan:rotate-90" />
    </Collapsible.Trigger>
  ) : null;
  const asksHere = useStore((s) => hasAsks(s.sessions[sessionId]));
  // Your asks (AsksPanel.tsx): one quiet word where the session works through agents; what each ask's state is opens in the panel.
  const asksOn = !inPanel && !!agents && asksHere;
  const asksEl = asksOn ? (
    <button type="button" className="k-docket-line k-docket-asks" onClick={() => openPanel("asks")} data-testid="dock-asks" title="What you asked for here, and where each ask is">
      <ListTodo className="k-docket-glyph" />
      <span>Your asks</span>
    </button>
  ) : null;
  // Inputs nobody sent that wait for the session's pace (src/automation/pace.ts): one quiet line while they wait,
  // which opens the pace's dialog. In the faint ink: it comes after nearly every report of a busy tree and asks
  // nothing of the owner, so it stays under the plan and the agents beside it.
  const paced = usePace(sessionId);
  const paceEl = paced && paced.waiting > 0 && paced.at ? (
    <button type="button" className="k-docket-line k-docket-pace" onClick={() => void import("./PaceDialog.tsx").then((m) => m.openPace(sessionId), reportError)} data-testid="dock-pace" title="Inputs nobody sent wait for the session's pace and go as one">
      <Hourglass className="k-docket-glyph" />
      <span>{paced.waiting === 1 ? "One input waits" : `${paced.waiting} inputs wait`} until {clockOf(paced.at)}</span>
    </button>
  ) : null;
  const elsewhere = useNeedElsewhere(sessionId);
  const row = (planLineEl || paceEl || agents || elsewhere || jobs.length > 0 || calls.length > 0) ? (
    <div className="k-docket-row">
      {planLineEl}
      {paceEl}
      {asksEl}
      {elsewhere && <NeedElsewhere ids={elsewhere} />}
      {agents && <AgentsDock sessionId={sessionId} />}
      {(jobs.length > 0 || calls.length > 0) && <JobsChip sessionId={sessionId} jobs={jobs} calls={calls} cut={cut} showOutput={showOutput} />}
    </div>
  ) : null;
  return (
    // A quiet ledger over the box, two lines set on the page with their words lined up with the box's: the plan and the
    // agents (and the commands that run on their own) above; below, what the turn does now, where, and what it changed.
    // Only the plan, opened, is a surface of its own (styles.css, .k-docket-top).
    <div className="k-docket" data-testid="session-dock">
      {active && plan ? (
        <Collapsible.Root className="k-docket-top group/plan" data-testid="dock-top">
          {row}
          <Collapsible.Panel className="k-docket-panel">
            <PlanCard items={plan} live />
          </Collapsible.Panel>
        </Collapsible.Root>
      ) : row && <div className="k-docket-top" data-testid="dock-top">{row}</div>}
      <DockNow sessionId={sessionId} changes={tree ? <BoardChangesPart sessionId={sessionId} root={root} changed={changed} /> : <ChangesPart changed={changed} ready={false} />} />
    </div>
  );
}
