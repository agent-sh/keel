#!/usr/bin/env bun
// Replays the turns of a store through the rule for steps that repeat (src/engine/cycle.ts), to see what it would
// have done before its stop is turned on: how often a cycle comes up, what an early end would have saved, and how
// often a refusal or a stop would have been wrong. Reads a COPY of a store, read-only. Prints counts and event ids
// and nothing else: no words of a session, no names of models, folders or sessions.
//
//   bun scripts/bench/repeat-replay.ts COPY/keel.db [--spill COPY/spill] [--since MS]
//
// --spill: the copy's folder of saved outputs, beside the store in the state folder. Without it a long output that
// succeeded never counts as the same again, as when its file is gone.
//
// A stored result holds what the harness wrote after the tool ran (a note on a repeat, a poll or a run of reads);
// those lines are taken out first. What another hook added (a server's findings, the owner's hook) is not, and can
// make two equal results differ: the results that hold such a part are counted, so the replay under-counts there.
// A turn where a call was already refused as a repeat is cut short by that, and is counted apart.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { StoredEvent, ToolResultBlock, ToolUseBlock } from "../../src/core/types.ts";
import { toolKind } from "../../src/core/tool-line.ts";
import { after, callOf, cycleOf, isRefusal, refuses, START, stepOf, waits, type State, type Step } from "../../src/engine/cycle.ts";

const REACHED = [3, 6, 8] as const;
// The harness's own line at the end of a result, and a part another hook added after it.
const OWN_TAIL = /\n\n\[harness\] [^\n]*$/;
const ADDED = /\n\n(?:\[harness\] |<[a-z][\w-]*[ >])/;
const FAMILY: Record<string, string> = { Bash: "claude", exec_command: "gpt", run_shell_command: "gemini", run_terminal_command: "grok" };
const EDITS = ["edit", "write", "patch", "notebook"];

type Taken = { id: string; step: Step; keys: string[]; cost: number; edited: boolean; waits: boolean };
type Tally = {
  reached: Map<string, number>; notes: number; refused: number; refusedTurns: number; changed: number;
  stops: number; stopEdited: number; stopFinished: number; requests: number; dollars: number; hits: { id: string; requests: number; dollars: number }[];
};
const tally = (): Tally => ({ reached: new Map(), notes: 0, refused: 0, refusedTurns: 0, changed: 0, stops: 0, stopEdited: 0, stopFinished: 0, requests: 0, dollars: 0, hits: [] });
export type Report = { turns: number; steps: number; cutShort: number; results: number; added: number; on: Tally; off: Tally };

const bare = (r: ToolResultBlock): ToolResultBlock => {
  const own = (text: string) => { let t = text; while (OWN_TAIL.test(t)) t = t.replace(OWN_TAIL, ""); return t; };
  if (typeof r.content === "string") return { ...r, content: own(r.content) };
  return { ...r, content: r.content.filter((b) => b.type !== "text" || !/^\[harness\] [^\n]*$/.test(b.text)).map((b) => (b.type === "text" ? { ...b, text: own(b.text) } : b)) };
};
const hasAdded = (r: ToolResultBlock) => (typeof r.content === "string" ? ADDED.test(r.content) : r.content.some((b) => b.type === "text" && ADDED.test(b.text)));

const usesOf = (e: StoredEvent): ToolUseBlock[] => (e.kind === "assistant" ? ((e.data.blocks ?? []) as any[]).filter((b) => b.type === "tool_use") : []);
const resultsOf = (e: StoredEvent): ToolResultBlock[] => (e.kind === "tool_result" ? e.data.results ?? [] : []);

// The steps of a turn that called tools, each with what it cost up to the next one.
function stepsOf(span: StoredEvent[], spill: string, clean: boolean): Taken[] {
  const results = new Map(span.flatMap((e) => resultsOf(e).map((r) => [r.tool_use_id, { r, denied: e.data.verdict === "denied" }] as const)));
  const out: Taken[] = [];
  for (const e of span) {
    if (e.kind !== "assistant") continue;
    const cost = Number(e.data.usage?.cost) || 0;
    const uses = usesOf(e).filter((u) => results.has(u.id));
    if (!uses.length) { if (out.length) out.at(-1)!.cost += cost; continue; }
    const calls = uses.map((u) => { const { r, denied } = results.get(u.id)!; return callOf(u.name, u.input, bare(r), spill, { denied, clean }); });
    out.push({
      id: e.id, step: stepOf(calls), keys: calls.map((c) => c.key), cost, waits: waits(uses.map((u) => u.name)),
      edited: uses.some((u, i) => EDITS.includes(toolKind(u.name)) && !calls[i]!.failed),
    });
  }
  return out;
}

// One turn under the rule with its stops on. A step it would have refused is known by what the turn really got.
function replay(t: Tally, steps: Taken[], who: string, finished: boolean) {
  let state: State = START, history: Step[] = [], refusedHere = false, stopped = false;
  const best = new Map<number, number>();
  for (const [i, s] of steps.entries()) {
    if (s.waits) { state = START; history = []; continue; }
    history.push(s.step);
    const c = cycleOf(history);
    if (c) best.set(c.period, Math.max(best.get(c.period) ?? 0, c.rounds));
    if (stopped) continue;
    const no = refuses(state, s.keys);
    if (no) { t.refused++; refusedHere = true; if (no.step.sig !== s.step.sig) t.changed++; }
    const next = after(state, no?.step ?? s.step);
    state = next.state;
    if (next.note) t.notes++;
    if (!next.stop) continue;
    stopped = true;
    // (The closing step is one more request, so the first one after the stop is not saved.)
    const rest = steps.slice(i + 1), saved = rest.slice(1), dollars = saved.reduce((n, x) => n + x.cost, 0);
    t.stops++; t.requests += saved.length; t.dollars += dollars;
    if (rest.some((x) => x.edited)) t.stopEdited++;
    if (finished) t.stopFinished++;
    t.hits.push({ id: s.id, requests: saved.length, dollars });
  }
  if (refusedHere) t.refusedTurns++;
  for (const [period, rounds] of best) for (const n of REACHED) if (rounds >= n) { const k = `${who}\t${period}\t${n}`; t.reached.set(k, (t.reached.get(k) ?? 0) + 1); }
}

export function replayStore(db: Database, o: { spill?: string; since?: number } = {}): Report {
  const report: Report = { turns: 0, steps: 0, cutShort: 0, results: 0, added: 0, on: tally(), off: tally() };
  type Row = { id: string; parent: string | null; kind: string; data: string; ts: number };
  for (const s of db.query<{ id: string; parent_id: string | null }, []>("SELECT id, parent_id FROM sessions").all()) {
    // (One session at a time: a store can be larger than memory.)
    const events = db.query<Row, [string]>("SELECT id, parent, kind, data, ts FROM events WHERE session_id = ? ORDER BY seq").all(s.id);
    const byId = new Map(events.map((e) => [e.id, e]));
    for (const end of events) {
      if (end.kind !== "turn_end" || end.ts < (o.since ?? 0)) continue;
      const span: StoredEvent[] = [];
      for (let e: Row | undefined = end; e; e = e.parent ? byId.get(e.parent) : undefined) {
        span.push({ ...e, data: JSON.parse(e.data) } as unknown as StoredEvent);
        if (e.kind === "turn_start") break;
      }
      span.reverse();
      const results = span.flatMap(resultsOf);
      if (!results.length) continue;
      report.turns++; report.results += results.length; report.added += results.filter((r) => hasAdded(bare(r))).length;
      if (results.some(isRefusal)) { report.cutShort++; continue; }
      const who = `${span.flatMap(usesOf).map((u) => FAMILY[u.name]).find(Boolean) ?? "other"}\t${s.parent_id ? "agent" : "owner"}`;
      const finished = span.at(-1)!.data.reason === "end_turn";
      const spill = o.spill ? join(o.spill, s.id) : "";
      const steps = stepsOf(span, spill, true);
      report.steps += steps.length;
      replay(report.on, steps, who, finished);
      replay(report.off, stepsOf(span, spill, false), who, finished);
    }
  }
  return report;
}

export function printed(r: Report): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const part = (name: string, t: Tally) => [
    `\n${name}`,
    `notes\t${t.notes}`, `refused steps\t${t.refused}\tin turns\t${t.refusedTurns}`, `  of them, the stored result had changed\t${t.changed}`,
    `stops\t${t.stops}`, `  an edit followed that did not fail\t${t.stopEdited}`, `  the turn ended normally\t${t.stopFinished}`,
    `requests after a stop\t${t.requests}\tdollars\t${usd(t.dollars)}`,
    "family\tsession\tperiod\trounds\tturns", ...[...t.reached].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k}+\t${n}`),
  ];
  return [
    `turns with tool calls\t${r.turns}`, `  left out: a call was already refused in them\t${r.cutShort}`, `steps replayed\t${r.steps}`,
    `results\t${r.results}\twith a part another hook added\t${r.added}`,
    ...part("Times, process ids and temporary names left out of the comparison (the rule)", r.on), ...part("Results compared as they are", r.off),
    "\nThe largest stops of the rule, by the event of the step that would have ended the turn: read these by hand",
    "event\trequests after\tdollars", ...[...r.on.hits].sort((a, b) => b.requests - a.requests).slice(0, 20).map((h) => `${h.id}\t${h.requests}\t${usd(h.dollars)}`),
  ].join("\n");
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { spill: { type: "string" }, since: { type: "string" } } });
  if (positionals.length !== 1) { console.error("usage: repeat-replay.ts COPY/keel.db [--spill COPY/spill] [--since MS]"); process.exit(2); }
  const db = new Database(positionals[0]!, { readonly: true });
  console.log(printed(replayStore(db, { spill: values.spill, since: values.since ? Number(values.since) : undefined })));
  db.close();
}
