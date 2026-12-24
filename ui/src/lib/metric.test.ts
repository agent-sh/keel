import { expect, test } from "bun:test";
import { fmtReps } from "./metric.ts";

test("a stopped experiment that stored no repetitions is not given today's default", () => {
  expect(fmtReps("stopped", 3)).toBe("3 repetitions per task and arm");
  expect(fmtReps("draft")).toBe("5 repetitions per task and arm");
  expect(fmtReps("stopped")).toBe("the repetitions per task and arm its runner was given");
});
