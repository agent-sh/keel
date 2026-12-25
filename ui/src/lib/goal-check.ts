// What a goal's card says of its independent check. Without a verdict of the verifier (it failed, ran out of time,
// or the owner paused the goal) the goal still holds the judge's "met" and the checks' results: nothing was found missing.
import type { Goal } from "../../../src/automation/goals.ts";

export const CHECK_WORDS = {
  running: "An independent check of the work is running",
  met: "Confirmed by an independent check of the work",
  not_met: "The independent check found work missing",
  none: "The independent check gave no verdict",
};
export const checkState = (g: Pick<Goal, "verifying" | "verified" | "last_verdict">): keyof typeof CHECK_WORDS =>
  g.verifying ? "running" : g.verified ? "met" : g.last_verdict === "not_met" ? "not_met" : "none";
