// Steps that keep coming back the same. src/engine/repeat.ts sees one call made again and again; this rule sees a
// model that goes round: two calls in turn, an edit and the test it does not mend, a failing command whose
// output differs only in the time it took. Its unit is the step, every call of one reply, since those run side
// by side and finish in any order. A cycle is 1 to MAX_PERIOD steps made again with the same results. The model
// is told once at NOTE_ROUNDS rounds. Where the owner turned stops on (`sessions.repeats`), the step that would
// begin round REFUSE_ROUNDS is refused whole, and the turn ends after STRIKES such steps in a row.
//
// A result is compared twice: as it is (`raw`, without what Keel itself writes anew: repeat.ts), and without the
// times, process ids and temporary names a program prints (`quiet`). The quiet one finds the cycle. A refusal asks
// for more, since a poll that prints "3m 12s elapsed" is doing its work: the raw results are the same, or every
// call of the step failed. An edit is a step like any other: another edit breaks the cycle, the same one does not.
// Pure: the state goes in and comes out (kept per session in src/server/routes/repeat.ts).
import { gptShellStatus, toolKind, type ToolKind } from "../core/tool-line.ts";
import type { StoredEvent, ToolResultBlock } from "../core/types.ts";
import { digest, keyOf, NOTED, REFUSED, resultOf, WAITS } from "./repeat.ts";
import { waitKey } from "./wait-poll.ts";

export const MAX_PERIOD = 5;
export const NOTE_ROUNDS = 3;
export const REFUSE_ROUNDS = 6;
export const STRIKES = 3;
// The steps kept: the rounds of the longest cycle before one is refused.
export const KEEP = MAX_PERIOD * (REFUSE_ROUNDS - 1);

// `firm`: the call may be refused when it comes round (below). `denied`: a gate refused it: the owner may change the
// session's permissions while the turn runs, so it is asked again each time.
export type Call = { key: string; raw: string; quiet: string; failed: boolean; firm: boolean; denied: boolean };
// `sig`, `raw`, `keys`: the step's calls with their quiet results, with their raw ones and with none.
export type Step = { calls: Call[]; sig: string; raw: string; keys: string; failed: boolean; firm: boolean; denied: boolean };
// `told`: the cycle the model was told of, while it goes on.
export type State = { steps: Step[]; strikes: number; told: string | null };
export type Cycle = { period: number; rounds: number };
export const START: State = { steps: [], strikes: 0, told: null };

// What a program writes anew each run, out of its output: how long it took, the time of day, process ids and
// generated names right under a temporary folder. Every other number stays: "3 fail" after "4 fail" is
// progress. (Each repeat in the patterns is bounded or starts once a run of its characters: a hostile output is
// read in one pass.)
const TOOK = /(?<![\w.])\d+(?:\.\d+)?\s?(?:ns|[µμu]s|ms|secs?|seconds?|mins?|minutes?|s)\b|(?<![\w.])(?:\d+h\s?)?\d+m\s?\d+(?:\.\d+)?s\b/g;
const CLOCK = /\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?|\b\d{1,2}:\d\d:\d\d(?:[.,]\d+)?\b/g;
const PID = /\b(pid[ =:#]{0,4})\d+|\((node|bun|python\d?):\d+\)/gi;
const TEMP = /((?:\/private)?\/(?:tmp|var\/tmp|var\/folders\/[\w+]{1,64}\/[\w+]{1,64}\/T)\/)(tmp\.[A-Za-z0-9]{6,64}|[\w.+]{1,64}-(?=[A-Za-z0-9]{0,63}[A-Z0-9])[A-Za-z0-9]{6,64})(?![\w-])/g;
export const quiet = (text: string): string =>
  text.replace(TOOK, "<took>").replace(CLOCK, "<clock>").replace(PID, (_, pid?: string, name?: string) => (pid ? `${pid}<pid>` : `(${name}:<pid>)`)).replace(TEMP, "$1<temp>");

// The calls whose result shows the state they act on, so the same result means nothing changed. A click in a
// browser that answers "ok" each time may be getting somewhere.
const SHOWS = new Set<ToolKind>(["shell", "read", "search", "glob", "list", "edit", "write", "patch", "notebook", "web", "fetch"]);

// A GPT shell result says a failure in its own first lines only.
const failedOf = (name: string, r: ToolResultBlock) => !!r.is_error || (name === "exec_command" && typeof r.content === "string" && !!gptShellStatus(r.content)?.exit);

// One call with its result. `clean`: false compares the results as they are (the replay's other arm).
export function callOf(name: string, input: unknown, result: ToolResultBlock, spillDir: string, o: { denied?: boolean; clean?: boolean } = {}): Call {
  const failed = failedOf(name, result), raw = resultOf(result, spillDir);
  return { key: keyOf(name, input), raw, quiet: o.clean === false ? raw : resultOf(result, spillDir, quiet), failed, firm: (failed || SHOWS.has(toolKind(name))) && waitKey(name, input) === null, denied: !!o.denied };
}

const all = (parts: string[]) => digest(parts.sort().join("\n"));
export const stepOf = (calls: Call[]): Step => ({
  calls, keys: all(calls.map((c) => c.key)), sig: all(calls.map((c) => `${c.key}\0${c.quiet}`)), raw: all(calls.map((c) => `${c.key}\0${c.raw}`)),
  failed: calls.every((c) => c.failed), firm: calls.every((c) => c.firm), denied: calls.some((c) => c.denied),
});

// Whether a step holds a tool whose job is to wait: it is how that works, and the history starts again after it.
export const waits = (names: readonly string[]): boolean => names.some((n) => WAITS.has(n));

// The shortest cycle the history ends in, with its whole rounds.
export function cycleOf(steps: readonly Step[]): Cycle | null {
  for (let period = 1; period <= MAX_PERIOD; period++) {
    let same = 0;
    for (let i = steps.length - 1; i >= period && steps[i]!.sig === steps[i - period]!.sig; i--) same++;
    const rounds = Math.floor((same + period) / period);
    if (rounds >= NOTE_ROUNDS) return { period, rounds };
  }
  return null;
}

// The step that would begin round REFUSE_ROUNDS of a cycle whose steps may be refused, and the cycle's length.
export function due(state: State): { step: Step; period: number } | null {
  const c = cycleOf(state.steps);
  if (!c || c.rounds < REFUSE_ROUNDS - 1) return null;
  const tail = state.steps.slice(-c.period * (REFUSE_ROUNDS - 1));
  if (!tail.every((s, i) => s.firm && (s.failed || i < c.period || s.raw === tail[i - c.period]!.raw))) return null;
  return { step: tail.at(-c.period)!, period: c.period };
}

// Whether a reply's calls (by keyOf) are to be refused: exactly the ones the cycle has next, none of them one a gate denied.
export function refuses(state: State, keys: string[]): { step: Step; period: number } | null {
  const next = due(state);
  return next && !next.step.denied && next.step.keys === all([...keys]) ? next : null;
}

// The history after a step. `refused`: every call of it was refused by the rule for one call, whatever its tool.
// `note`: the cycle to tell the model of. `stop`: the steps in a row that came round past their refusal.
export function after(state: State, step: Step, refused = false): { state: State; note: Cycle | null; stop: boolean } {
  const strikes = refused || due(state)?.step.sig === step.sig ? state.strikes + 1 : 0;
  const steps = [...state.steps, step].slice(-KEEP);
  const cycle = cycleOf(steps);
  const told = cycle ? all(steps.slice(-cycle.period).map((s) => s.sig)) : null;
  return { state: { steps, strikes, told }, note: cycle && told !== state.told ? cycle : null, stop: strikes >= STRIKES };
}

// --- what the model reads ------------------------------------------------------

export const noteText = (c: Cycle, waitTools: string): string => {
  const same = c.period === 1 ? `The last ${c.rounds} steps made the same calls and got` : `The last ${c.period * c.rounds} steps repeat the same ${c.period} steps, with`;
  return `[harness] ${same} the same results (times and process ids aside). Repeating them will not change the answer: change the approach, or say what blocks you${waitTools ? `. To wait for a change, use ${waitTools}` : ""}.`;
};
// The line the owner sees the note by.
export const noteShort = (c: Cycle): string => `Told the model that its last ${c.period * c.rounds} steps repeat`;
export const refusalText = (period: number): string =>
  `Not run: this step repeats ${period === 1 ? "the step before it" : `a cycle of ${period} steps`} that returned the same results ${REFUSE_ROUNDS - 1} times. Change the approach. To run something many times on purpose, put the repeats in one command.`;
const CYCLE_REFUSED = /^Not run: this step repeats (?:the step before it|a cycle of \d+ steps) that returned the same results \d+ times\. /;
export const CLOSING = "[harness] This turn is ending because it kept repeating the same steps after they were refused. This is its last step: no tool call runs. Say what you did, what blocks you and what is left to do.";

const textOf = (r: ToolResultBlock) => (typeof r.content === "string" ? r.content : r.content.map((b) => (b.type === "text" ? b.text : "")).join("\n\n"));
// Whether a stored result is a refusal of either rule. A tool that prints the words has not failed, or its result starts otherwise.
export const isRefusal = (r: ToolResultBlock): boolean => { const t = r.is_error ? textOf(r) : ""; return REFUSED.test(t) || CYCLE_REFUSED.test(t); };

// What both rules did in a turn, read from its stored events: the notes, the calls refused and the longest cycle told of.
export function repeatsOf(span: readonly StoredEvent[]): { notes: number; refusals: number; period: number | null } {
  const told = span.filter((e) => e.kind === "note" && e.data?.kind === "repeat");
  const results = span.flatMap((e) => (e.kind === "tool_result" ? (e.data.results as ToolResultBlock[]) : []));
  const single = results.filter((r) => NOTED.test(textOf(r))).length;
  return { notes: told.length + single, refusals: results.filter(isRefusal).length, period: told.length ? Math.max(...told.map((e) => Number(e.data.period) || 1)) : single ? 1 : null };
}
