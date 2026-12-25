// A call that keeps coming back the same: the same tool, the same input and
// the same result, several times in a row within a turn. Asking again will not
// change the answer, and in a long unattended session such a loop burns the
// turn's budget on nothing. On the third identical answer the result carries a
// note saying so (and which wait tool waits for a change without asking); on
// the sixth such call it is refused before it runs. Any other call, or a
// changed result, resets the count. What Keel itself writes anew in each result
// (a run's id and time, the wait for a slot, the name of the file with the whole
// output) is no change; what that file holds is compared with the rest, so a
// change in the part that was cut resets the count too. Factory's Droid nudges at
// three identical calls and stops at six; OpenCode asks the owner on a repeated call.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gptShellStatus, withoutRunLines } from "../core/tool-line.ts";
import type { ToolResultBlock } from "../core/types.ts";
import { SAVED_NAME } from "../tools/spill-note.ts";

export const NUDGE_AT = 3;
export const REFUSE_AT = 6;
// The note and the refusal of this rule, by the words a stored result has them in (src/engine/cycle.ts repeatsOf).
export const NOTED = /\n\n\[harness\] This call returned the same result \d+ times in a row\. [^\n]*$/;
export const REFUSED = /^Not run: this exact \S+ call returned the same result \d+ times in a row this turn/;

// Tools whose job is to wait: a repeat is how they work.
export const WAITS = new Set(["WaitFor", "wait_for", "ScheduleWakeup", "schedule_wakeup", "Monitor", "monitor", "wait_agent", "write_stdin", "TaskOutput"]);

type Run = { key: string; result: string; count: number };
const runs = new Map<string, Run>();

export const digest = (v: unknown) => createHash("sha1").update(typeof v === "string" || v instanceof Uint8Array ? v : JSON.stringify(v) ?? "").digest("hex");
export const keyOf = (name: string, input: unknown) => `${name}\0${digest(input)}`;

// A saved output larger than this is not read back to be compared.
const COMPARE_MAX = 16 << 20;
// Nor is one larger than this cleaned of its noise first (the pass is a few milliseconds here, and runs on the loop).
const CLEAN_MAX = 256 << 10;
type Clean = (text: string) => string;
// What a file of the session's spill folder holds, as a digest of `read` of its text. (A result can print any name: only a plain file is read.)
function savedDigest(dir: string, name: string, read?: (text: string) => string): string | undefined {
  try {
    const path = join(dir, name), st = statSync(path);
    if (!dir || !st.isFile() || st.size > COMPARE_MAX) return undefined;
    const held = readFileSync(path);
    return digest(read ? read(held.toString()) : held);
  } catch { return undefined; }   // removed, or on another machine
}

// Where the file cannot be compared, a failure counts by the part it shows; a success keeps the file's name, which
// is another each run, so it never counts as the same. `clean`: what else to take out of the text before it is
// compared (the times of src/engine/cycle.ts).
export function resultOf(r: ToolResultBlock, spillDir: string, clean?: Clean) {
  // (A GPT shell sets no error flag: its text says the exit.)
  const failed = r.is_error || !!(typeof r.content === "string" && gptShellStatus(r.content)?.exit);
  const held = new Map<string, string>(); // each file is read once
  // A saved result is itself a result, and can name the run's log where it was cut (takeUnread). A log is the program's own.
  const tidy = (text: string) => (clean && text.length <= CLEAN_MAX ? clean(text) : text);
  const own = (text: string, saved = false): string => tidy(withoutRunLines(text)).replace(SAVED_NAME, (all, before: string, name: string) => {
    const log = name.startsWith("jobs/");
    if (saved && !log) return all;
    let is = held.get(name);
    if (is === undefined) held.set(name, (is = savedDigest(spillDir, name, log ? clean && tidy : (t) => own(t, true)) ?? (failed ? "<file>" : name)));
    return before + is;
  });
  return digest([r.is_error ?? false, typeof r.content === "string" ? own(r.content) : r.content.map((b) => (b.type === "text" ? { ...b, text: own(b.text) } : b))]);
}

// Before a call: refused when it is the same call that returned the same
// result REFUSE_AT - 1 times in a row.
export function refuse(sessionId: string, name: string, input: unknown): string | null {
  if (WAITS.has(name)) return null;
  const r = runs.get(sessionId);
  if (!r || r.key !== keyOf(name, input) || r.count < REFUSE_AT - 1) return null;
  return `Not run: this exact ${name} call returned the same result ${r.count} times in a row this turn, and asking again will not change it. Change the approach, or wait for the change with a wait tool instead of asking again.`;
}

// After a call: the note to append when this answer repeats NUDGE_AT times.
// `spillDir`: the session's folder of saved outputs.
export function observe(sessionId: string, name: string, input: unknown, result: ToolResultBlock, waitTools: string, spillDir: string): string | null {
  if (WAITS.has(name)) return void runs.delete(sessionId), null;
  const key = keyOf(name, input);
  const res = resultOf(result, spillDir);
  const r = runs.get(sessionId);
  const count = r && r.key === key && r.result === res ? r.count + 1 : 1;
  runs.set(sessionId, { key, result: res, count });
  if (count !== NUDGE_AT) return null;
  return `[harness] This call returned the same result ${count} times in a row. Repeating it will not change the answer: change the approach${waitTools ? `, or wait for the change with ${waitTools}` : ""}.`;
}

export const reset = (sessionId: string) => void runs.delete(sessionId);
