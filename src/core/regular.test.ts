// A named pipe where a command, an agent or a memory file is read: an open that waits for its writer never
// comes back, so each reader runs in a process of its own, with a limit.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "keel-pipes-"));
const home = join(root, "home"), repo = join(root, "repo");
const src = (p: string) => JSON.stringify(join(import.meta.dir, "..", p));
const run = (code: string) => {
  const p = Bun.spawnSync([process.execPath, "-e", code], { cwd: repo, timeout: 20_000, stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), KEEL_CONFIG_DIR: join(root, "config"), KEEL_STATE_DIR: join(root, "state") } });
  if (p.exitCode !== 0) throw new Error(`${p.signalCode ?? p.exitCode}: ${p.stderr.toString().slice(-500)}`);
  return JSON.parse(p.stdout.toString().trim().split("\n").at(-1)!);
};
const pipe = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  return path;
};

test("a named pipe among the definitions of a repository, or in an agent's memory, is not waited on", () => {
  try {
    mkdirSync(home);
    mkdirSync(join(repo, ".git"), { recursive: true });
    const pipes = [".claude/commands/c.md", ".claude/agents/a.md", ".codex/agents/x.toml"].map((f) => pipe(join(repo, f)));
    writeFileSync(join(repo, ".claude/agents/fine.md"), "---\nname: fine\ndescription: d\n---\nPrompt");
    writeFileSync(join(repo, ".codex/agents/good.toml"), 'name = "good"\ndescription = "d"\ndeveloper_instructions = "x"\n');
    pipe(join(repo, ".claude/agent-memory/fine/MEMORY.md"));

    const folders = [["commands", "command", ".claude"], ["agents", "agent", ".claude"], ["agents", "codex agent", ".codex"]].map(([d, kind, at]) => ({ dir: join(repo, at!, d!), kind, layer: "project" }));
    const scan = run(`const { scanFiles } = await import(${src("admin/health-files.ts")}); console.log(JSON.stringify(scanFiles({ folders: ${JSON.stringify(folders)}, plugins: [], builtins: [] })))`);
    expect(scan.findings.map((f: any) => [f.path, f.level, f.why])).toEqual(pipes.map((p) => [p, "broken", "it cannot be read: not a regular file"]));
    expect(scan.counts).toMatchObject({ command: 0, agent: 2 });

    const { names, said } = run(`const said = []; (await import(${src("automation/core.ts")})).setDeps({ errors: { capture: (_, e) => said.push(e.message) } });
      const { definitions } = await import(${src("automation/agents.ts")}); console.log(JSON.stringify({ names: definitions(${JSON.stringify(repo)}).map((d) => d.name), said }))`);
    expect(names).toContain("fine");
    expect(names).toContain("good");
    // (Passed over, as a definition past the size bound is: no error of Keel's.)
    expect(said).toEqual([]);

    const memory = run(`const { agentMemory } = await import(${src("automation/agent-memory.ts")}); console.log(JSON.stringify(agentMemory("project", "fine", ${JSON.stringify(repo)})))`);
    expect(memory.block).toContain("MEMORY.md does not exist yet.");
    // Claude Code's own memory of the folder.
    const native = run(`const m = await import(${src("engine/native-memory.ts")}); const { mkdirSync } = await import("node:fs");
      const at = m.nativeMemory("claude", ${JSON.stringify(repo)}, { top: true }).dir; mkdirSync(at, { recursive: true }); Bun.spawnSync(["mkfifo", at + "/MEMORY.md"]);
      console.log(JSON.stringify(m.nativeMemory("claude", ${JSON.stringify(repo)}, { top: true })))`);
    expect(native.files).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
