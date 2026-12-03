import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { expect, test } from "./isolate.ts";
import { emptyKeel } from "./peer.ts";
import { bareEnv } from "./own-daemon.ts";
import { endsAre, SCRIPTED, shoot } from "./shots.ts";

test("Grok workspace calls keep their native format on a paired machine", async ({ page, request }, info) => {
  test.skip(!SCRIPTED, "uses a scripted Grok session on a second daemon");
  const rg = spawnSync("which", ["rg"], { encoding: "utf8" }).stdout?.trim();
  test.skip(!rg, "the paired machine's grep needs ripgrep");
  const dir = mkdtempSync(info.outputPath() + "-peer-");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(rg!, join(bin, "rg"));
  const peer = await emptyKeel(dir, { PATH: [bin, bareEnv(dir).PATH].join(delimiter) });
  const server = `grokpeer${Date.now()}`;
  let machine: string | undefined, session: string | undefined;
  try {
    const root = join(dir, "work");
    writeFileSync(join(root, "shore.txt"), "gannet\nheron\n");
    const added = await request.post("/api/fleet/machines", { data: { name: "Grok peer", daemon_url: peer.url, workspace_root: root } });
    expect(added.ok()).toBe(true);
    machine = (await added.json()).id;
    const placed = await request.post("/api/fleet/sessions", { data: { machine, model: "scripted:grok-stand-in", title: "Grok on a paired machine" } });
    expect(placed.ok()).toBe(true);
    session = (await placed.json()).session.id;
    const base = `/api/sessions/${session}`;
    expect((await request.put(`${base}/permissions`, { data: { mode: "full-auto", sandbox: "off" } })).ok()).toBe(true);
    await page.goto(`/s/${session}`);
    const send = async (name: string, input: object, turn: number) => {
      await page.getByTestId("composer").fill(`script:calls ${JSON.stringify([{ name, input }])}`);
      await page.keyboard.press("Enter");
      await endsAre(page, turn);
      const row = page.locator(`[data-testid="tool-call"][data-tool="${name}"]`).last();
      if (name !== "use_tool") await expect(row.getByTestId("tool-machine")).toHaveText("Grok peer");
      return (await (await request.get(base)).json()).events.filter((e: any) => e.kind === "tool_result").at(-1).data.results[0];
    };
    expect((await send("read_file", { target_file: "shore.txt", offset: 2, limit: 1 }, 1)).content).toContain("2→heron");
    expect((await send("run_terminal_command", { command: "pwd", description: "Show the workspace" }, 2)).content).toContain(root);
    expect((await send("grep", { pattern: "gannet", path: "shore.txt" }, 3)).content).toContain("gannet");
    expect((await send("write", { file_path: "note.txt", content: "one" }, 4)).is_error).toBeFalsy();
    expect((await send("search_replace", { file_path: "note.txt", old_string: "one", new_string: "two" }, 5)).is_error).toBeFalsy();
    expect(readFileSync(join(root, "note.txt"), "utf8")).toBe("two");
    const task = await send("run_terminal_command", { command: "sleep 30", description: "Wait for the stop call", block_until_ms: 0 }, 6);
    const id = /Task (\S+) is running/.exec(task.content)?.[1];
    expect(id).toBeTruthy();
    expect((await send("get_command_or_subagent_output", { task_ids: [id] }, 7)).content).toContain(`Task ${id}: running`);
    expect((await send("kill_command_or_subagent", { task_id: id }, 8)).is_error).toBeFalsy();
    await shoot(page, "grok-paired-workspace");
    expect((await request.post("/api/mcp/servers", { data: { name: server, command: "bun", args: [join(import.meta.dirname, "fixtures/echo-mcp.ts")] } })).ok()).toBe(true);
    const args = { tool_name: `${server}__echo`, tool_input: { text: "paired argument file" } };
    writeFileSync(join(root, "call.json"), JSON.stringify(args));
    writeFileSync(join(dir, "private.json"), JSON.stringify(args));
    expect((await send("use_tool", { file: "call.json" }, 9)).content).toContain("echo: paired argument file");
    const outside = await send("use_tool", { file: "../private.json" }, 10);
    expect(outside).toMatchObject({ is_error: true, content: expect.stringContaining("outside the directory granted") });
  } finally {
    try {
      if (session) await request.delete(`/api/sessions/${session}`);
      await request.delete(`/api/mcp/servers/${server}`);
      if (machine) await request.delete(`/api/fleet/machines/${machine}`);
    } finally {
      await peer.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
