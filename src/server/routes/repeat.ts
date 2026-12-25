// The same call answering the same way again and again (engine/repeat.ts):
// a note on the third answer, a refusal on the sixth call. Steps that go round
// (engine/cycle.ts): a note at the third round and, where the owner turned
// stops on (`sessions.repeats`), a refusal and then the turn's end. And a wait
// polled again in a shell (engine/wait-poll.ts): a line naming the wait tool.
import type { ToolResultBlock, ToolUseBlock } from "../../core/types.ts";
import { stopsRepeats } from "../../engine/agent-defaults.ts";
import { after, callOf, CLOSING, noteShort, noteText, refusalText, refuses, START, stepOf, waits, type Call, type Cycle, type State, type Step } from "../../engine/cycle.ts";
import { registerHooks } from "../../engine/hooks.ts";
import { keyOf, observe, refuse, reset } from "../../engine/repeat.ts";
import { observeWait, resetWait, stepWait } from "../../engine/wait-poll.ts";
import type { RouteModule } from "../app.ts";

// The step a session's turn is on: its calls as the reply made them, each with its result once it has one.
// `refuse`: the whole step is refused, and enters the history as the step it repeats. `single`: the calls the
// rule for one call refused. `noted`: that rule put its note on a result of this step.
type Open = { calls: Map<string, { use: ToolUseBlock; done?: Call }>; refuse?: { step: Step; period: number }; single: Set<string>; noted: boolean };
// `said`: what the last step came to, until the next reply.
type Track = { state: State; open?: Open; said?: { note?: Cycle; stop: boolean } };

export const repeatRoutes: RouteModule = ({ providers, engine }) => {
  // The wait tools this session's family has, by name (Claude Code's names unless GPT or Gemini).
  const waitTools = (model: string) => {
    const f = providers.current().find((m) => m.id === model)?.family;
    return f === "gpt" || f === "gemini" ? "wait_for (or monitor for a log)" : "WaitFor (or Monitor for a log)";
  };
  const tracks = new Map<string, Track>();
  const clear = (id: string) => { reset(id); tracks.delete(id); };
  // The call of the open step by its id (not one a program or an app made), before its result is known.
  const waiting = (id: string, callId: string) => { const c = tracks.get(id)?.open?.calls.get(callId); return c?.done ? undefined : c; };
  // (Before any note is put on the result. `name`: the tool that ran, where the model called it by another name.)
  const record = (id: string, call: { id: string; tool: { name: string }; ctx: { spillDir: string } }, result: ToolResultBlock) => {
    const c = waiting(id, call.id);
    if (c) c.done = { ...callOf(call.tool.name, c.use.input, result, call.ctx.spillDir), key: keyOfUse(c.use) };
  };
  registerHooks({
    // The reply's calls, and whether the step they make is refused. (Asked again when the step is taken again: it replaces the open one.)
    afterResponse(s, res) {
      const t = tracks.get(s.id) ?? { state: START };
      tracks.set(s.id, t);
      t.open = t.said = undefined;
      if (res.stop === "refusal" || res.stop === "model_context_window_exceeded") return;
      const uses = res.blocks.filter((b, i): b is ToolUseBlock => b.type === "tool_use" && !(res.stop === "max_tokens" && i === res.blocks.length - 1));
      if (!uses.length) return;
      const no = stopsRepeats() ? refuses(t.state, uses.map(keyOfUse)) : null;
      t.open = { calls: new Map(uses.map((use) => [use.id, { use }])), ...(no ? { refuse: no } : {}), single: new Set(), noted: false };
    },
    beforeTool(s, call) {
      const open = call.ctx.nestedIn ? undefined : tracks.get(s.id)?.open;
      // (A call a program makes is not the model asking again: what it picks out of the same answer is not in the input.)
      const why = call.ctx.nestedIn ? null : refuse(s.id, call.tool.name, call.input);
      if (why) open?.single.add(call.id);
      if (why) return { deny: why };
      return open?.refuse && open.calls.has(call.id) ? { deny: refusalText(open.refuse.period) } : undefined;
    },
    afterTool(s, call, result) {
      record(s.id, call, result);
      const repeated = call.ctx.nestedIn ? null : observe(s.id, call.tool.name, call.input, result, waitTools(s.model), call.ctx.spillDir);
      const open = tracks.get(s.id)?.open;
      if (repeated && open) open.noted = true;
      // The wait tool by the name this session's tool set has it, if it has one.
      const polled = observeWait(s.id, call.tool.name, call.input, ["WaitFor", "wait_for"].find((n) => call.ctx.offers?.(n)));
      // (A repeat's note already names the wait tool.)
      const note = repeated ?? polled;
      if (!note) return;
      if (typeof result.content === "string") result.content = `${result.content}\n\n${note}`;
      else result.content = [...result.content, { type: "text", text: note }];
    },
    toolFailed: (s, call, result) => record(s.id, call, result),
    // The results no hook above saw: a call a gate denied, one that was not the tool's, one answered without running.
    resultStored(s, results) {
      const t = tracks.get(s.id);
      for (const r of results) {
        const c = waiting(s.id, r.tool_use_id);
        if (!t?.open || !c) continue;
        // One the rule for one call refused would have answered as it did the last time.
        const last = t.open.single.has(r.tool_use_id) ? t.state.steps.flatMap((x) => x.calls).findLast((x) => x.key === keyOfUse(c.use)) : undefined;
        c.done = last ?? { ...callOf(c.use.name, c.use.input, r, "", { denied: !t.open.single.has(r.tool_use_id) && engine.verdictOf(r) === "denied" }), key: keyOfUse(c.use) };
      }
    },
    stepDone(s) {
      stepWait(s.id);
      const t = tracks.get(s.id), open = t?.open;
      if (!t || !open) return;
      t.open = undefined;
      const calls = [...open.calls.values()], done = calls.flatMap((c) => c.done ?? []);
      if (done.length < calls.length) return;
      if (waits(calls.map((c) => c.use.name))) return void (t.state = START);
      const next = after(t.state, open.refuse?.step ?? stepOf(done), open.single.size === calls.length);
      t.state = next.state;
      t.said = { ...(next.note && !open.noted ? { note: next.note } : {}), stop: next.stop };
    },
    looping(s, news) {
      // What came in may change what the same calls answer: the history starts again.
      if (news) return void clear(s.id);
      const said = tracks.get(s.id)?.said;
      if (said?.stop && stopsRepeats()) return { stop: CLOSING };
      return said?.note ? { note: noteText(said.note, waitTools(s.model)), short: noteShort(said.note), ...said.note } : undefined;
    },
    // A summary may have dropped what the model now reads again.
    afterCompact: (s) => clear(s.id),
    turnEnd: (s) => { clear(s.id); resetWait(s.id); },
  });
  return {};
};
// A call as the model wrote it. One whose arguments were not JSON is known by their text.
const keyOfUse = (u: ToolUseBlock) => keyOf(u.name, u.json ? u.json.raw : u.input);
