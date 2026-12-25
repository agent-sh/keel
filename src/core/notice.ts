// Input of the harness's own that is not the work going on: a
// continue after a restart or a cut is (it follows a turn that did not end
// as it should), and so is a wake the session asked for (a wait
// that fired or timed out). A monitor's batch, a failure notice or any other
// notice is not. Read by an agent's rounds (src/automation/agents.ts roundsOf)
// and by what is still owed an answer (src/engine/no-answer.ts owesAnswer).
import type { StoredEvent } from "./types.ts";

export function isNotice(e: StoredEvent): boolean {
  const d = e.data;
  if (d.kind === "wait") return d.outcome === "event";
  return d.kind === "harness" || d.kind === "failures" || d.origin === "harness" || /^\[harness\]/.test(String(d.text ?? ""));
}
