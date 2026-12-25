// A session's state as the daemon tells it (the pages, the session tools, the
// helper, the phone, the command line, the alerts): the one fact of
// src/core/watch.ts, worked out from what the daemon knows now. This file
// gathers that knowledge: what waits on the owner in the session or in an
// agent under it (approvals, questions, plans), the agents still at work, and
// what the session waits on (its waits, the commands it left running, its
// agents that wait), a turn a restart cut that was not continued, and whether
// the running step has made progress (src/core/stuck.ts). A parent whose own
// turn ended reads as working while an agent it started still runs, and as
// waiting while all that is left waits.
import { countBelow } from "../core/agent-tree.ts";
import type { Store } from "../core/store.ts";
import type { Session, StoredEvent, TurnStatus } from "../core/types.ts";
import { statSync } from "node:fs";
import { STUCK_AFTER, stuckOf, type After, type Progress } from "../core/stuck.ts";
import { agentWorks, oneLine, treeWaiting, stateOf, watchWord, type AgentFact, type Ask, type Pending, type SessionState as State, type Watch, type WatchFacts } from "../core/watch.ts";
import { stopSays } from "../core/stoppers.ts";
import { COMMAND_IN_BACKGROUND, COMMAND_RUNNING_LONG, UNREACHABLE_WORD, stateLabel, stateWords } from "../core/state-words.ts";
import { zonedClock } from "../core/clock.ts";
import { settings } from "../admin/settings.ts";
import * as perm from "../server/routes/permissions.ts";
import { plansWaiting } from "../server/routes/plan.ts";
import { secretsWaiting } from "../server/routes/secrets.ts";
import { allPendingQuestions } from "../tools/interact.ts";
import { jobsOf, liveJobs, running } from "../tools/jobs.ts";
import { pool } from "../tools/heavy.ts";
import { waitsLong } from "./machine-waits.ts";
import { errorClass } from "../admin/classes.ts";
import { toolLine } from "../../ui/src/lib/tools.ts";
import { D, slotGate } from "./core.ts";
import { countedSince, countedTree } from "../core/agent-count.ts";
import { resultOf } from "./results.ts";

// The fact with its words: `label` as a page shows it, `word` as a tool says it.
export type SessionState = State & { label: string; word: string };
// What the state is read from: the daemon's store and engine (the automation's by default).
export type From = {
  store: Store;
  engine: {
    isRunning(id: string): boolean; statusOf?(id: string): TurnStatus; turnOf?(id: string): string | undefined;
    outputOf?(id: string): number | undefined; aliveOf?(id: string): number | undefined; isHeld?(id: string): boolean;
    waitsOnOwner?(id: string): boolean;
    // The outage of its provider the session's turn waits in (src/providers/outage.ts).
    outageOf?(id: string): { since: number; message: string } | undefined;
  };
};
const from = (): From => D();

// A table another module makes (agents, waits): absent in a store that module never opened.
const tables = new WeakMap<Store, Set<string>>();
function hasTable(store: Store, name: string): boolean {
  const seen = tables.get(store) ?? tables.set(store, new Set()).get(store)!;
  if (seen.has(name)) return true;
  const has = !!store.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (has) seen.add(name);
  return has;
}

// Live agents below each session, its own and theirs at any depth, in one read.
export function agentCounts(d: Pick<From, "store"> = from()): Map<string, number> {
  if (!hasTable(d.store, "agents")) return new Map();
  return countBelow(d.store.db.query<{ parent_id: string; session_id: string }, []>("SELECT parent_id, session_id FROM agents WHERE status IN ('running', 'waiting')").all());
}

export const liveAgents = (sessionId: string, d: Pick<From, "store"> = from()) =>
  hasTable(d.store, "agents") ? d.store.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM agents WHERE parent_id = ? AND status IN ('running', 'waiting')").get(sessionId)!.n : 0;

// The words of a question, read once from the call that asked it.
const asked = new Map<string, { text: string; since: number }>();
function questionOf(store: Store, sessionId: string, callId: string): { text: string; since?: number } {
  const key = `${sessionId}:${callId}`;
  const hit = asked.get(key);
  if (hit) return hit;
  const e = store.db.query<{ data: string; ts: number }, [string, string]>("SELECT data, ts FROM events WHERE session_id = ? AND kind = 'assistant' AND instr(data, ?) > 0 ORDER BY seq DESC LIMIT 1").get(sessionId, JSON.stringify(callId));
  if (!e) return { text: "" };
  let text = "";
  try {
    const use = (JSON.parse(e.data).blocks ?? []).find((b: any) => b.type === "tool_use" && b.id === callId);
    const q = (use?.input?.questions ?? [])[0];
    text = String(q?.question ?? use?.input?.question ?? use?.input?.prompt ?? "");
  } catch {}
  const out = { text, since: e.ts };
  if (asked.size > 500) asked.clear();
  asked.set(key, out);
  return out;
}

// The failure a session's last turn ended in: its class and its first line,
// read once per failure from the error the turn recorded.
const failures = new Map<string, { cls?: string; text?: string; at: number }>();
function failureOf(store: Store, s: Session): { cls?: string; text?: string; at?: number } | undefined {
  const at = s.settings.failed_ms;
  if (!at) return undefined;
  const key = `${s.id}:${at}`;
  const hit = failures.get(key);
  if (hit) return hit;
  const e = store.db.query<{ data: string }, [string]>("SELECT data FROM events WHERE session_id = ? AND kind = 'error' ORDER BY seq DESC LIMIT 1").get(s.id);
  let message = "", kind: unknown, status: unknown;
  try { ({ message = "", kind, status } = JSON.parse(e?.data ?? "{}")); message = String(message); } catch {}
  // With the driver's kind and status the turn kept: its class is the one the failure box reads.
  const cls = message ? errorClass({ message, ...(typeof kind === "string" ? { kind } : {}), ...(typeof status === "number" ? { status } : {}) }) ?? undefined : undefined;
  const out = { ...(cls && cls !== "other" ? { cls } : {}), ...(message ? { text: message.split("\n")[0]! } : {}), at };
  if (failures.size > 2000) failures.clear();
  failures.set(key, out);
  return out;
}

// A turn a daemon restart cut that was not continued (the engine leaves a
// note saying why): it waits for the owner to continue it. Read only for a
// session whose last turn ended that way.
function heldOf(d: From, s: Session): { text?: string; since?: number } | undefined {
  if (s.settings.last_end !== "restart" || d.engine.isRunning(s.id)) return undefined;
  const notes = d.store.db.query<{ data: string; ts: number }, [string]>(
    "SELECT data, ts FROM events WHERE session_id = ?1 AND kind = 'note' AND seq > COALESCE((SELECT MAX(seq) FROM events WHERE session_id = ?1 AND kind = 'turn_end'), 0) ORDER BY seq DESC LIMIT 8").all(s.id);
  for (const n of notes) {
    try { const data = JSON.parse(n.data); if (data.kind === "restart") return { text: String(data.text ?? ""), since: n.ts }; } catch {}
  }
  return undefined;
}

// What is read once for many sessions: everything that waits on the owner,
// everything a session waits on, the live agents of each parent, and (worked
// out once, when something waits on the owner) which asking sessions are under which.
type Kid = { session_id: string; title: string; status: string; type: string };
// `tally`: the agents a session started and how many of them failed, read for a session when it is told.
export type Lens = { d: From; asks: Map<string, Ask[]>; counts: Map<string, number>; pending: Map<string, Pending[]>; kids: Map<string, Kid[]>; under?: Map<string, { id: string; title: string }[]>; tally?: Map<string, { n: number; failed: number } | null>; self?: Map<string, Kid> };
// The agents a session's counts name (src/core/agent-count.ts): its tree's, live or of the last
// day, and of them the failed ones that ended after the owner last looked (?3). Seeks on the
// parent's index, one a counted agent: never a pass over every agent ever stored (a state is
// read at each flush and for each timeline's "now"), and an agent past the day is not followed.
export const TALLY = `${countedTree("?1", "?2")}
SELECT COUNT(*) AS n, SUM(status = 'failed' AND ended > ?3) AS failed FROM counted`;
function tallyOf(l: Lens, s: Session): { n: number; failed: number } | undefined {
  const seen = (l.tally ??= new Map());
  if (!seen.has(s.id)) {
    const r = hasTable(l.d.store, "agents")
      ? l.d.store.db.query<{ n: number; failed: number | null }, [string, number, number]>(TALLY).get(s.id, countedSince(), s.settings.agents_fail_seen_ms ?? 0)
      : null;
    seen.set(s.id, r?.n ? { n: r.n, failed: r.failed ?? 0 } : null);
  }
  return seen.get(s.id) ?? undefined;
}
// The sessions with something that waits on the owner, by each session above them: a walk up
// from the few that ask, never a search down from every session.
function askingUnder(l: Lens): Map<string, { id: string; title: string }[]> {
  if (l.under) return l.under;
  const out = new Map<string, { id: string; title: string }[]>();
  for (const id of l.asks.keys()) {
    const s = l.d.store.session(id);
    let up = s?.parent_id;
    for (let n = 0; up && n < 32; n++) {
      push(out, up, { id, title: s!.title });
      up = l.d.store.session(up)?.parent_id;
    }
  }
  return (l.under = out);
}
const push = <T>(m: Map<string, T[]>, k: string, v: T) => void (m.get(k) ?? m.set(k, []).get(k)!).push(v);
export function lens(d: From = from(), counts?: Map<string, number>): Lens {
  const asks = new Map<string, Ask[]>();
  for (const a of perm.gate?.approvals({ pending: true }) ?? []) push(asks, a.session_id, { kind: "approval", text: `${a.tool}: ${a.summary}`, since: a.created });
  for (const q of allPendingQuestions()) push(asks, q.session_id, { kind: "question", ...questionOf(d.store, q.session_id, q.call_id) });
  for (const p of plansWaiting()) push(asks, p.session_id, { kind: "plan", text: p.title ?? "", since: p.created });
  for (const c of secretsWaiting()) push(asks, c.session_id, { kind: "secret", text: c.name, since: c.created });
  // What will start a session's next turn: its active waits (a timer is due at its wake time) and the commands it left running.
  const pending = new Map<string, Pending[]>();
  if (hasTable(d.store, "waits")) {
    for (const w of d.store.db.query<{ session_id: string; kind: string; spec: string; note: string; created: number; deadline: number }, []>("SELECT session_id, kind, spec, note, created, deadline FROM waits WHERE status = 'active' ORDER BY created").all()) {
      let until: number | undefined;
      if (w.kind === "timer") try { until = Number(JSON.parse(w.spec).at_ms) || undefined; } catch {}
      // (A condition's wait gives up at its deadline: when the session hears of it by then at the latest.)
      push(pending, w.session_id, { kind: w.kind, text: w.note, since: w.created, ...(until ? { until } : w.deadline > 0 ? { deadline: w.deadline } : {}) });
    }
  }
  for (const j of liveJobs()) if (j.background && running(j)) push(pending, j.sessionId, { kind: "command", text: j.description || j.command, ...(j.description ? {} : { raw: true }), since: j.started });
  const kids = new Map<string, Kid[]>();
  if (hasTable(d.store, "agents")) {
    for (const a of d.store.db.query<Kid & { parent_id: string }, []>("SELECT parent_id, session_id, title, status, type FROM agents WHERE status IN ('running', 'waiting') ORDER BY created").all()) push(kids, a.parent_id, a);
  }
  return { d, asks, pending, kids, counts: counts ?? countBelow([...kids].flatMap(([parent_id, v]) => v.map((k) => ({ parent_id, session_id: k.session_id })))) };
}

// The tool step a turn is on, in the words the transcript uses for the call:
// the command, the file, the pattern. With several calls in one step, the first and a count.
// A state is read at every change of a running session (each page, each frame), and the reply that
// holds the calls can be tens of KB: its line is kept by the reply's id and read again only for a new
// reply (or other tools named), never the reply's body at every read.
const steps = new Map<string, { id: string; names: string; line: string | undefined }>();
// A call in the heavy-command line waits for the machine once it has waited QUIET_MS (the rail's line counts it
// from then too): most slots free in seconds, and a step that turned grey and back for each short wait (and left
// the tray's working count) would say the machine where the owner sees only work. The state board's sweep reads a
// working session every few seconds, so the change is told within that of the mark.
export function machineWait(id: string, now = Date.now()): boolean {
  return waitsLong(pool.waitingSince(id), now);
}

function stepOf(store: Store, s: Session, names: string[]): string | undefined {
  const head = store.db.query<{ id: string }, [string]>("SELECT id FROM events WHERE session_id = ? AND kind = 'assistant' ORDER BY seq DESC LIMIT 1").get(s.id);
  if (!head) return undefined;
  const key = names.join("\n");
  const was = steps.get(s.id);
  if (was && was.id === head.id && was.names === key) return was.line;
  let line: string | undefined;
  try {
    const e = store.db.query<{ data: string }, [string]>("SELECT data FROM events WHERE id = ?").get(head.id);
    const uses = ((e ? JSON.parse(e.data).blocks ?? [] : []) as any[]).filter((b) => b.type === "tool_use" && names.includes(b.name));
    if (uses.length) {
      const first = oneLine(toolLine(uses[0].name, uses[0].input ?? {}, s.workspace), 160);
      line = uses.length > 1 ? `${first}, and ${uses.length - 1} more` : first;
    }
  } catch { line = undefined; }
  steps.delete(s.id);
  steps.set(s.id, { id: head.id, names: key, line });
  if (steps.size > 512) steps.delete(steps.keys().next().value!);
  return line;
}

// What the daemon knows of one session.
export function factsOf(s: Session, l: Lens): WatchFacts {
  const asks: Ask[] = [...(l.asks.get(s.id) ?? [])];
  // An agent's card is its parent's to answer too: named with the agent it waits in.
  for (const k of l.asks.size ? askingUnder(l).get(s.id) ?? [] : []) {
    const theirs = l.asks.get(k.id);
    if (theirs) for (const a of theirs) asks.push({ ...a, child: k.id, agent: k.title });
  }
  // Its own waits and commands, then what each of its waiting agents waits on.
  const pending: Pending[] = [...(l.pending.get(s.id) ?? [])];
  // An agent whose turn waits for a provider that cannot be reached waits too: it is not at work.
  const e = l.d.engine;
  const downOf = (k: Kid) => (k.status === "running" ? e.outageOf?.(k.session_id) : undefined);
  // Which agents work, by the one rule (src/core/watch.ts agentWorks): a command an agent left
  // running, or an agent of its own at work, keeps it working; only a wait parks it.
  const fact = (id: string) => agentFact(l, id);
  const parked = (l.kids.get(s.id) ?? []).filter((k) => !agentWorks(k.session_id, fact));
  // The agents of its whole tree that wait: the rest of `agents` work, as each one's own state says.
  const waitingBelow = treeWaiting((l.kids.get(s.id) ?? []).map((k) => k.session_id), fact);
  for (const k of parked) {
    const down = downOf(k);
    const theirs = l.pending.get(k.session_id);
    if (down) pending.push({ kind: "unreachable", agent: k.title, since: down.since });
    // Its wake came (or it was never started) and every slot works: it waits for one, first in line.
    else if (slotGate.inLine?.(k.session_id)) pending.push({ kind: "slot", agent: k.title });
    else if (theirs?.length) for (const p of theirs) pending.push({ ...p, agent: k.title });
    else pending.push({ kind: "wake", agent: k.title });
  }
  // A running turn: what it waits on now, when it started, whether its reply is streaming.
  const turn = e.isRunning(s.id) ? e.turnOf?.(s.id) : undefined;
  const status = turn ? e.statusOf?.(s.id) : undefined;
  // Its own request waits for the provider; or its step only waits for its agents and each of them does.
  const own = turn ? e.outageOf?.(s.id) : undefined;
  const down = pending.filter((p) => p.kind === "unreachable");
  const blocked = !own && status?.kind === "tool" && status.names.every((n) => WAITING_TOOLS.has(n)) && down.length > 0 && down.length === (l.kids.get(s.id)?.length ?? 0);
  const outage = own ? { since: own.since, message: own.message } : blocked ? { since: Math.min(...down.map((p) => p.since ?? Date.now())), agents: down.length } : undefined;
  const live = turn ? { status, turn: l.d.store.event(turn)?.ts, output: e.outputOf?.(s.id), ...(status?.kind === "tool" ? { step: pool.lineOf(s.id) ?? stepOf(l.d.store, s, status.names), ...(machineWait(s.id) ? { machine: true } : {}) } : {}), ...(outage ? { outage } : {}) } : {};
  // Its agents that run, when one of them says more than a count: a goal's check.
  const runs = (l.kids.get(s.id) ?? []).filter((k) => k.status === "running");
  const running = runs.length && runs.every((k) => k.type === "verifier") ? { running: "Checking that the goal is met" } : {};
  // A stopped session's queue: what waits until the owner resumes.
  const queue = !turn && e.isHeld?.(s.id) ? { queue: { held: true, queued: l.d.store.queue(s.id).filter((q) => !q.steer).length } } : {};
  const held = heldOf(l.d, s);
  // A running turn whose every call waits on the owner with no card this file knows by name
  // (a program's inner card, a call blocked on agents that ask): the engine's one answer.
  const owner = turn && !asks.length && e.waitsOnOwner?.(s.id) ? { asking: true, owner: true } : {};
  // A question its last unattended turn ended asking the owner in prose, owed until he writes or a later unattended
  // turn ends asking nothing (src/server/routes/marks.ts). While a turn runs the session is at work: the turn may
  // answer it, and its end says.
  const said = !s.parent_id && !turn && s.settings.asks_owner ? { said: { text: s.settings.asks_owner.text, since: s.settings.asks_owner.ts } } : {};
  return { ...owner, asks, agents: l.counts.get(s.id) ?? 0, parked: waitingBelow, pending, ...live, ...running, ...queue, ...(held ? { held } : {}), ...said, failure: failureOf(l.d.store, s) };
}

// An agent's facts for the rule: its record, whether its turn waits for its provider or it waits
// for a slot, the commands it left running and its own live agents. Read from the lens: no query.
function agentFact(l: Lens, id: string): AgentFact | undefined {
  const k = l.self?.get(id) ?? (l.self = selfOf(l)).get(id);
  if (!k) return undefined;
  const e = l.d.engine;
  return {
    status: k.status,
    down: k.status === "running" && !!e.outageOf?.(id),
    inLine: k.status === "waiting" && !!slotGate.inLine?.(id),
    commands: (l.pending.get(id) ?? []).filter((p) => p.kind === "command").length,
    kids: (l.kids.get(id) ?? []).map((c) => c.session_id),
  };
}
const selfOf = (l: Lens) => new Map([...l.kids.values()].flat().map((k) => [k.session_id, k]));

// A step that only waits (on an agent, on the owner's answer): its time is the agent's or the owner's, not its own.
// (What waits on the owner is the engine's answer, Engine.waitsOnOwner; these wait on an agent.)
const WAITING_TOOLS = new Set(["wait_agent", "Agent", "Task", "spawn_agent", "send_input"]);
const wrote = (log: string) => { try { return statSync(log).mtimeMs; } catch { return 0; } };

// The running step and when it last made progress (src/core/stuck.ts); null for a step that waits or a turn between steps.
export function progressOf(s: Session, l: Lens, f: WatchFacts): Progress | null {
  const st = f.status;
  if (!st) return l.d.engine.isRunning(s.id) ? null : commandProgress(s.id, f);
  if (f.asks?.length || f.owner || l.d.engine.waitsOnOwner?.(s.id)) return null;
  if (st.kind === "model") {
    if (st.preparing) return null;
    if (st.quiet) return { what: "stream", text: "The model is answering, no output", since: st.quiet };
    // No output yet: the request's start, or the last bytes the provider sent (a keep-alive).
    return { what: "model", text: "No answer from the model", since: Math.max(st.since, st.connected ?? 0, l.d.engine.aliveOf?.(s.id) ?? 0) };
  }
  if (st.kind !== "tool") return null;
  if ((f.agents ?? 0) > 0 || st.names.every((n) => WAITING_TOOLS.has(n))) return null;
  // A call that waits in the heavy-command line waits for the machine: not stuck. A slot whose command went
  // quiet goes back by itself (src/tools/heavy-pool.ts, nextQuiet), and the commands that hold the slots have
  // their own progress; the wait is said on the session's row and the rail's machine line.
  if (pool.waits(s.id)) return null;
  const text = f.step || `Running ${st.names.slice(0, 3).join(", ")}`;
  // A command says it is alive by writing: its log's last change is its last progress.
  const jobs = jobsOf(s.id).filter((j) => !j.background && running(j) && j.started >= st.since - 1000);
  if (jobs.length) return { what: "tool", text, since: Math.max(st.since, ...jobs.map((j) => wrote(j.log))) };
  return { what: "step", text, since: st.since };
}

// A session whose turn ended while commands of it run works while they do (src/core/watch.ts): a command
// that has not written for the tool's limit is called stuck, as a silent command of a running step is, and
// its end still starts the next turn. Its progress is the last write of any of them. A session that set a
// wait of its own (a log line, a file, a process, a timer) or has agents at work is not stuck: its silent
// command is what that wait watches, and a check on another machine can say nothing for a long stage. The
// wait's own time limit and its end say when it is over; a command with no wait set has only its output.
function commandProgress(id: string, f: WatchFacts): Progress | null {
  if (f.asks?.length) return null;
  if ((f.agents ?? 0) > 0 || (f.pending ?? []).some((p) => p.kind !== "command" && !p.agent)) return null;
  const cmds = jobsOf(id).filter((j) => j.background && running(j));
  if (!cmds.length) return null;
  return { what: "tool", text: cap(COMMAND_RUNNING_LONG), since: Math.max(...cmds.map((j) => Math.max(j.started, wrote(j.log)))) };
}
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// The owner's limits (the `stuck` section of the daemon settings, seconds), else the defaults.
export function stuckAfter(): After {
  const set = settings().stuck as { model_s?: number; tool_s?: number } | undefined;
  return set?.model_s && set.tool_s ? { model: set.model_s * 1000, tool: set.tool_s * 1000 } : STUCK_AFTER;
}

// The state in a tool's words: the vocabulary's (src/core/state-words.ts), in lower case.
// What a session waits for is named by its kind only: a wait's note or a command line may
// hold what another session's model should not read.
export function stateWord(st: State): string {
  const said = stateWords(st);
  if (st.watch === "need") return `needs you${said.what ? ` (${said.what})` : ""}`;
  if (st.watch === "wait" && st.why === "unreachable") return `${UNREACHABLE_WORD}${st.since ? ` since ${zonedClock(st.since)}` : ""}; Keel tries again by itself`;
  if (st.watch === "wait") return st.why === "resume" ? "waiting for the provider, and resumes by itself" : `waiting ${said.what || "for a condition it set"}`;
  if (st.watch === "work" && st.why === "command") return watchWord("work", st.agents, `working (${said.what})`);
  if (st.watch === "fail" && said.what) return `failed (${said.what})`;
  if (st.watch === "declined") return "declined by the model";
  if (st.watch === "stop" && st.why === "max_steps") return "stopped at the step budget";
  if (st.watch === "stop" && st.why === "budget") return "stopped at its budget";
  if (st.watch === "stop" && st.why === "looping") return "stopped for repeating the same steps";
  if (st.watch === "stop" && st.by) return stopSays(st.by);
  return watchWord(st.watch, st.agents);
}

// `counts`: agentCounts() when many sessions are told at once; `lens`: lens() the same way.
// A caller that tells many sessions at once passes one `counts` map for all of them: what waits
// on the owner and what is waited on is then read once for that map, not once a session.
const lenses = new WeakMap<Map<string, number>, Lens>();
function sharedLens(d: From, counts?: Map<string, number>): Lens {
  if (!counts) return lens(d);
  const hit = lenses.get(counts);
  if (hit && hit.d.store === d.store) return hit;
  const made = lens(d, counts);
  lenses.set(counts, made);
  return made;
}

// `events`: the end of the session's shown branch, for a caller that reads how the last turn ended
// from the events themselves (the phone's list) instead of the marks kept on the session.
export function sessionState(s: Session, o: { counts?: Map<string, number>; from?: From; lens?: Lens; after?: After; events?: StoredEvent[] } = {}): SessionState {
  const l = o.lens ?? sharedLens(o.from ?? from(), o.counts);
  const running = l.d.engine.isRunning(s.id);
  // (An agent another program runs works while the agent says so: no turn of Keel's runs in its session.)
  const kid = !running && s.phase !== "working" ? (l.self ??= selfOf(l)).get(s.id) : undefined;
  const outside = kid?.type === "acp" && kid.status === "running";
  const row = (running || outside) && s.phase !== "working" ? { ...s, phase: "working" as const } : s;
  const facts = factsOf(s, l);
  const st = stateOf(row, o.events, facts);
  // A running step that has made no progress past its limit is marked: the one answer to "is anything stuck".
  const stuck = st.watch === "work" ? stuckOf(progressOf(s, l, facts), Date.now(), o.after ?? stuckAfter()) : null;
  if (stuck) st.stuck = stuck;
  // A command that has written nothing for the limit: its reason says so in the same place ("Command running long: make test").
  if (stuck && st.why === "command") {
    const long = (t?: string) => t?.replace(cap(COMMAND_IN_BACKGROUND), cap(COMMAND_RUNNING_LONG));
    if (st.text) st.text = long(st.text);
    if (st.brief) st.brief = long(st.brief);
  }
  // Its agents in numbers, the ended ones of the last day too: a failed agent stays on its parent's row.
  const all = tallyOf(l, s);
  if (all) {
    st.agents_total = all.n;
    if (all.failed) st.agents_failed = all.failed;
    if (facts.parked) st.agents_waiting = facts.parked;
  }
  // Its last result, for the line a top row says of where it stands (src/core/stand.ts).
  const result = resultOf(l.d.store, s);
  if (result) st.result = result;
  return { ...st, label: stateLabel(st), word: stateWord(st) };
}

export type { Watch };
