import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { McpManager } from "../mcp/manager.ts";
import { Installer, type Plan } from "./installer.ts";

const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
};

// A marketplace entry whose folder was a link out of what was fetched is
// refused for that reason, in the marketplace's folder and in a repository
// the entry clones; a folder that is not there is named as missing.
test("a marketplace entry whose folder is a link out of what was fetched says so", async () => {
  const fx = mkdtempSync(join(process.env.TMPDIR ?? ".", "plugin-link-"));
  mkdirSync(join(fx, "outside", "skills", "x"), { recursive: true });
  writeFileSync(join(fx, "outside", "skills", "x", "SKILL.md"), "---\nname: x\n---\nbody\n");

  const repo = join(fx, "repo");
  mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
  writeFileSync(join(repo, ".claude-plugin", "plugin.json"), '{ "name": "inner", "version": "1.0.0" }');
  symlinkSync(join(fx, "outside", "skills"), join(repo, "linkskills"));
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "one");

  const market = join(fx, "market");
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  symlinkSync(join(fx, "outside"), join(market, "linked"));
  writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "mk", plugins: [
    { name: "viaLink", source: "./linked" },
    { name: "subLink", source: { source: "git-subdir", url: repo, path: "linkskills" } },
    { name: "subGone", source: { source: "git-subdir", url: repo, path: "nothere" } },
    { name: "gone", source: "./nothere" },
  ] }));

  const inst = new Installer({ mcpTaken: () => new Set(), setServers: () => {} });
  const refused = (entry: string) => inst.prepare({ input: market, entry, cwd: fx }).then(() => "", (e: Error) => e.message);
  expect(await refused("viaLink")).toBe("viaLink: its folder linked is a link that leads out of what was fetched, so it was not taken");
  expect(await refused("subLink")).toBe("subLink: its folder linkskills is a link that leads out of what was fetched, so it was not taken");
  expect(await refused("subGone")).toBe("subGone: nothere is not in the repository its entry names");
  expect(await refused("gone")).toBe("gone: nothere is not in the marketplace");
});

const dir = tempTree("keel-plugin-update-");
ownEnv({ KEEL_CONFIG_DIR: join(dir, "config") });

test("a plugin prepared as the daemon starts keeps its copy while the copies left before are removed", async () => {
  const src = join(dir, "early"), staging = join(dir, "config", "plugins", ".staging");
  mkdirSync(join(src, ".claude-plugin"), { recursive: true });
  writeFileSync(join(src, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "early", version: "1.0.0" }));
  // (Many starts: which of the two is first is the disk's.)
  for (let i = 0; i < 40; i++) {
    const old = join(staging, `old-${i}`);
    mkdirSync(join(old, "source"), { recursive: true });
    const inst = new Installer({ mcpTaken: () => new Set(), setServers: () => {} });
    const plan = (await inst.prepare({ input: src, cwd: dir })) as Plan;
    for (let n = 0; n < 200 && existsSync(old); n++) await Bun.sleep(5);
    expect([existsSync(old), existsSync(join(staging, plan.token, "source"))]).toEqual([false, true]);
  }
});

// The install folder is named by the version: an equal one is replaced under the same path, so nothing in a server's
// config says that its code is another now.
test("an update that keeps its version starts the plugin's server again from the new files", async () => {
  const src = join(dir, "src");
  mkdirSync(join(src, ".claude-plugin"), { recursive: true });
  writeFileSync(join(src, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "upd", version: "1.0.0", mcpServers: { srv: { command: "bun", args: ["${CLAUDE_PLUGIN_ROOT}/srv.js"] } } }));
  const serve = (tool: string) => writeFileSync(join(src, "srv.js"), `require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const m = JSON.parse(l);
    const r = { initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} } }, "tools/list": { tools: [{ name: ${JSON.stringify(tool)}, inputSchema: { type: "object" } }] } }[m.method];
    if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(r ? { result: r } : { error: { code: -32601, message: "no" } }) }) + "\\n");
  }).on("close", () => process.exit(0));`);
  const m = new McpManager({ capture() {} } as any, join(dir, "mcp"), "/");
  const inst = new Installer({ mcpTaken: (id) => m.takenNames(id), setServers: (id, servers, fresh) => m.setPluginServers(id, servers, fresh) });
  const gone: string[] = [];
  m.onServerGone = (n) => gone.push(n);
  const install = async () => {
    const plan = (await inst.prepare({ input: src, cwd: dir })) as Plan;
    return { unit: await inst.install(plan.token, plan.consent), plan };
  };
  try {
    serve("old");
    const first = await install();
    const label = first.unit.mcp[0]!.label;
    const was = await m.ensure(label);
    expect(m.toolsOf(label).map((t) => t.name)).toEqual(["old"]);

    serve("new");
    mkdirSync(join(src, "commands"));
    writeFileSync(join(src, "commands", "hello.md"), "Say hello.\n");
    const next = await install();
    expect([next.plan.update?.same, next.unit.dir]).toEqual([false, first.unit.dir]);
    const now = await m.ensure(label);
    expect([was.isClosed, now === was]).toEqual([true, false]);
    expect(m.toolsOf(label).map((t) => t.name)).toEqual(["new"]);
    // Replaced, not gone: what names the server keeps it.
    expect(gone).toEqual([]);
  } finally {
    m.dispose();
  }
});
