import { expect, test } from "bun:test";
import { checkState } from "./goal-check.ts";

test("a goal's check says work is missing only when a verifier said so", () => {
  expect(checkState({ verifying: true, last_verdict: "met" })).toBe("running");
  expect(checkState({ verifying: false, verified: true, last_verdict: "met" })).toBe("met");
  expect(checkState({ verifying: false, last_verdict: "not_met" })).toBe("not_met");
  // The judge said met and the verifier ended with no verdict, or the goal was paused meanwhile.
  expect(checkState({ verifying: false, last_verdict: "met" })).toBe("none");
});
