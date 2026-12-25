import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { tempTree } from "../../test/env.ts";
import { RUNNING_MAX, runningOf, runningText } from "./running.ts";

test("the list holds at most twenty entries, agents first, and counts the rest", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE agents (id TEXT, parent_id TEXT, title TEXT, status TEXT, created INTEGER)");
  for (let n = 0; n < 25; n++) db.run("INSERT INTO agents VALUES (?, 'p', ?, 'running', ?)", [`a${n}`, `task ${n}\nsecond line`, n]);
  const r = runningOf({ db } as any, "p");
  expect(r.agents.length).toBe(RUNNING_MAX);
  expect(r.more).toBe(5);
  const text = runningText(r);
  expect(text).toContain("- a0 running: task 0 second line");
  expect(text).not.toContain("a20 ");
  expect(text).toContain("(5 more not listed)");
  expect(runningText(runningOf({ db: new Database(":memory:") } as any, "p"))).toBe("");
});

// The model was told a session ID, which is what write_stdin takes; the job is no background job.
test("an exec session that outlived its call's wait is listed by its session ID", async () => {
  const { startJob, stopJob } = await import("../tools/jobs.ts");
  const dir = tempTree("running-exec-");
  const job = startJob({ sessionId: "gpt", command: "sleep 30", cwd: dir, logDir: dir, handle: "num" });
  const store = { db: new Database(":memory:") } as any;
  try {
    expect(runningText(runningOf(store, "gpt"))).toContain(`- session ID ${job.num} since`);
  } finally { stopJob(job); await job.exited; }
  expect(runningText(runningOf(store, "gpt"))).toBe("");
});
