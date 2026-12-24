import { expect, test } from "./isolate.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endsAre, shoot } from "./shots.ts";

const STAND_IN = "scripted:stand-in";

// Feature: tool arguments that are not JSON. The call does not run and nothing of it is repaired; the model is told the
// fault and goes on, and the owner can read what it sent under the call.
test("a call whose arguments are not JSON does not run, says why, and the next one works", async ({ page, request }) => {
  const models = (await (await request.get("/api/models")).json()).models as { id: string }[];
  test.skip(!models.some((m) => m.id === STAND_IN), "needs the scripted provider: the daemon runs without KEEL_SCRIPTED_PROVIDER=1");
  const scratch = join(process.env.HOME!, ".cache/keel-work/bun/e2e-ws");
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, "bad-arguments-"));
  try {
    const file = join(work, "a.txt"), marker = join(work, "marker");
    writeFileSync(file, "one\ntwo\n");
    const { session } = await (await request.post("/api/sessions", { data: { workspace: work, model: STAND_IN, title: "Bad arguments" } })).json();
    const base = `/api/sessions/${session.id}`;
    await request.put(`${base}/permissions`, { data: { mode: "full-auto" } });
    const quote = `{"command":"touch ${marker} && echo "hi""}`;
    const calls = [
      { name: "Edit", args: `{"file_path":"${file}","old_string":"one\ntwo","new_string":"three"}` },
      { name: "Bash", args: quote },
      { name: "Bash", args: '{"command":"echo the-next-call-ran"}' },
    ];
    await page.goto(`/s/${session.id}`);
    await request.post(`${base}/messages`, { data: { text: `script:calls ${JSON.stringify(calls)}` } });
    await endsAre(page, 1);

    const events = (await (await request.get(`${base}/events`)).json()).events as any[];
    const results = events.filter((e) => e.kind === "tool_result").flatMap((e) => e.data.results);
    expect(results.map((r) => !!r.is_error)).toEqual([true, true, false]);
    expect(results[0].content).toContain("a raw line break inside a string, write it as `\\n`");
    expect(results[1].content).toContain("is a `\"` inside a string not escaped?");
    expect(JSON.stringify(results[2].content)).toContain("the-next-call-ran");
    expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
    expect(existsSync(marker)).toBe(false);

    // The line says why it failed; opened, the call shows the text as it came.
    const card = page.locator('[data-testid="tool-call"][data-tool="Bash"]').first();
    await expect(card.getByTestId("tool-why")).toContainText("not valid JSON");
    await card.getByRole("button").first().click();
    await expect(card.getByTestId("tool-sent")).toContainText(quote);
    await shoot(page, "bad-arguments");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
