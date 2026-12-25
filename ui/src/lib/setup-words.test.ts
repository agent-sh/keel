import { expect, test } from "bun:test";
import { setupWords } from "./setup-words.ts";

test("a setup that runs, waits for a trusted head, waits for a pin, or was cut short each has its own words", () => {
  const at = { ms: 0, steps: 0 };
  expect(setupWords({ ...at, state: "running", pending: true })).toBe("Setup is running");
  expect(setupWords({ ...at, state: "held", pending: true })).toBe("Setup held until you trust the head");
  expect(setupWords({ ...at, state: "held" })).toBe("Setup held until you pin it");
  expect(setupWords({ ...at, state: "failed" })).toBe("Setup failed");
  expect(setupWords({ ...at, state: "failed", ms: 1500 })).toBe("Setup failed after 1.5 s");
});
