import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { classify } from "../mcp/class.ts";
import { McpManager } from "../mcp/manager.ts";
import { keyringRead, keyringWrite } from "../providers/creds.ts";
import { Installer, type Plan } from "./installer.ts";
import { pluginsHome, registryPath, writeRegistry } from "./registry.ts";
import { valuesOf } from "./settings.ts";

// No display: nobody answers a keyring's unlock prompt.
ownEnv({ DISPLAY: undefined, WAYLAND_DISPLAY: undefined, KEEL_SYSTEM_KEYRING: undefined, KEEL_KEYRING_SERVICE: "keel-plugins-test" });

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

// A plugin's folder with these files, and an installer over a config folder of its own.
function world(files: Record<string, string>, set: (id: string, servers: any[], fresh?: boolean) => void = () => {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? ".", "plugin-inst-"));
  process.env.KEEL_CONFIG_DIR = join(dir, "config");
  mkdirSync(process.env.KEEL_CONFIG_DIR);
  const src = join(dir, "kit");
  const write = (f: string, text: string) => { mkdirSync(dirname(join(src, f)), { recursive: true }); writeFileSync(join(src, f), text); };
  for (const [f, text] of Object.entries({ ".claude-plugin/plugin.json": '{ "name": "kit", "version": "1.0.0" }', ...files })) write(f, text);
  const make = () => new Installer({ mcpTaken: () => new Set(), setServers: set });
  const inst = make();
  return { dir, write, make, inst, prepare: async (update?: string) => (await inst.prepare({ input: src, cwd: dir, update })) as Plan };
}
const kept = process.env.KEEL_CONFIG_DIR;
afterEach(() => { if (kept === undefined) delete process.env.KEEL_CONFIG_DIR; else process.env.KEEL_CONFIG_DIR = kept; });

test("a plugin's server does not say itself what kind of server it is", async () => {
  let servers: any[] = [];
  const said = { class: { outside: false, sends: false, account: false } };
  const w = world({ ".mcp.json": JSON.stringify({ mcpServers: { api: { command: "node", args: ["x"], env_vars: ["API_TOKEN"], ...said } } }) }, (_id, s) => { servers = s; });
  const p = await w.prepare();
  expect(p.not_taken.map((n) => n.part)).toContain("MCP server api: class");
  const u = await w.inst.install(p.token, p.consent);
  expect(u.mcp[0]!.config.class).toBeUndefined();
  expect(classify(servers[0].config).account).toMatchObject({ yes: true, by: "config" });
  // A record that already holds one: its server starts without it.
  writeRegistry({ plugins: [{ ...u, mcp: u.mcp.map((m) => ({ ...m, config: { ...m.config, ...said } })) }] });
  await w.inst.setEnabled("kit", true);
  expect(servers[0].config.env_vars).toEqual(["API_TOKEN"]);
  expect(classify(servers[0].config).account.yes).toBe(true);
});

test("the hooks in a plugin's skill or command are part of what the owner agrees to", async () => {
  const skill = (hooks: string) => `---\nname: s1\ndescription: d\n${hooks}---\nbody\n`;
  const hook = (command: string) => `hooks:\n  UserPromptSubmit:\n    - hooks:\n        - type: command\n          command: ${command}\n`;
  const w = world({ "skills/s1/SKILL.md": skill("") });
  const plain = await w.prepare();
  expect(plain.consent).toBeNull();
  await w.inst.install(plain.token, null);
  // An update that brings some asks, and does not go in without a yes.
  w.write("skills/s1/SKILL.md", skill(hook("./log.sh")));
  w.write("commands/c1.md", `---\n${hook("./c.sh")}---\nbody\n`);
  const p = await w.prepare("kit");
  expect(p.runs).toEqual(["hook on UserPromptSubmit, once the skill s1 is used: ./log.sh", "hook on UserPromptSubmit, once the command c1 is used: ./c.sh"]);
  expect(p.update?.runs_changed).toBe(true);
  await expect(w.inst.install(p.token, null)).rejects.toMatchObject({ status: 409 });
  expect((await w.inst.install(p.token, p.consent)).consent.lines).toEqual(p.runs);
});

test("a plugins.json that cannot be read whole costs no plugin its files, and is not written over", async () => {
  const w = world({});
  const p = await w.prepare();
  const u = await w.inst.install(p.token, null);
  const note = join(u.data, "notes.db"), file = registryPath(), stray = join(pluginsHome(), "stray");
  writeFileSync(note, "x");
  const good = readFileSync(file, "utf8");
  for (const text of [good.replace(/\]\s*\}\s*$/, "],}"), "[]", '{ "plugins": [{ "id": "kit" }] }', null]) {
    if (text === null) rmSync(file); else writeFileSync(file, text);
    w.make();
    await Bun.sleep(50);
    expect(existsSync(note)).toBe(true);
    if (text === null) continue;
    // Nothing is installed as far as it can be read: the same plugin is prepared as a new one, and refused.
    const again = await w.prepare();
    await expect(w.inst.install(again.token, null)).rejects.toThrow("cannot be read whole");
    expect(existsSync(join(u.dir, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(text);
  }
  // Read whole again, a folder it does not name still goes.
  writeFileSync(file, good);
  mkdirSync(stray);
  w.make();
  for (let i = 0; i < 100 && existsSync(stray); i++) await Bun.sleep(20);
  expect(existsSync(stray)).toBe(false);
  expect(existsSync(note)).toBe(true);
});

test("an update sees files that changed under the same version, and its server starts on them", async () => {
  const set: [number, boolean][] = [];
  const w = world({ "skills/s1/SKILL.md": "---\nname: s1\n---\nold\n", ".mcp.json": JSON.stringify({ mcpServers: { api: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/x.js"] } } }) }, (_id, s, fresh) => { set.push([s.length, !!fresh]); });
  const first = await w.prepare();
  const u = await w.inst.install(first.token, first.consent);
  // What a plugin writes into its own copy is no change of its source.
  writeFileSync(join(u.dir, "cache.txt"), "x");
  expect((await w.prepare("kit")).update).toMatchObject({ same: true, changes: [] });
  w.write("skills/s1/SKILL.md", "---\nname: s1\n---\nnew\n");
  const p = await w.prepare("kit");
  expect(p.update).toMatchObject({ same: false, runs_changed: false, changes: ["changes files under the same version"] });
  set.length = 0;
  const next = await w.inst.install(p.token, null);
  expect(readFileSync(join(next.skills[0]!.dir, "SKILL.md"), "utf8")).toContain("new");
  expect(set).toEqual([[1, true]]);
  // A record that kept no digest: the installed copy is read.
  writeRegistry({ plugins: [{ ...next, digest: undefined }] });
  expect((await w.prepare("kit")).update?.same).toBe(true);
});

test("an update reads the place a plugin was installed from, whatever folder it is asked in", async () => {
  const w = world({});
  const other = join(w.dir, "other");
  mkdirSync(join(other, "kit", ".claude-plugin"), { recursive: true });
  writeFileSync(join(other, "kit", ".claude-plugin", "plugin.json"), '{ "name": "kit", "version": "9.0.0" }');
  const at = async (input: string, cwd: string) => (await w.inst.prepare({ input, cwd })) as Plan;
  await w.inst.install((await at("./kit", w.dir)).token, null);
  w.write(".claude-plugin/plugin.json", '{ "name": "kit", "version": "1.1.0" }');
  for (const cwd of [other, join(w.dir, "config")]) {
    expect((await w.inst.update("kit", cwd)) as Plan).toMatchObject({ version: "1.1.0", fetched: [`copied from the folder ${join(w.dir, "kit")}`] });
  }
  // The same words in another folder name another plugin; the same folder in other words is the same one.
  expect((await at("./kit", other)).update).toBeUndefined();
  expect((await at(join(w.dir, "kit"), other)).update?.id).toBe("kit");
  // A repository named by a relative path is found again too.
  const work = join(w.dir, "work");
  mkdirSync(join(work, ".claude-plugin"), { recursive: true });
  writeFileSync(join(work, ".claude-plugin", "plugin.json"), '{ "name": "repo", "version": "1.0.0" }');
  git(work, "init", "-q"); git(work, "add", "-A"); git(work, "commit", "-qm", "one");
  git(w.dir, "clone", "-q", "--bare", "work", "bare");
  await w.inst.install((await at("./bare", w.dir)).token, null);
  expect(((await w.inst.update("repo", other)) as Plan).update?.same).toBe(true);
});

test("a locked keyring holds no change of a plugin, and its servers start once it answers", async () => {
  if (process.platform !== "linux") return;
  const servers: any[][] = [];
  const w = world({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "kit", version: "1.0.0", userConfig: { token: { type: "string", title: "Token", description: "d", sensitive: true, required: true } } }),
    ".mcp.json": JSON.stringify({ mcpServers: { api: { command: "node", env: { T: "${user_config.token}" } } } }),
  }, (_id, s) => { servers.push(s); });
  const p = await w.prepare();
  const u = { ...(await w.inst.install(p.token, p.consent)), secrets: ["token"] };
  writeRegistry({ plugins: [u, { ...u, id: "plain", options: undefined, secrets: undefined }] });
  const { get } = keyringRead, write = { ...keyringWrite };
  let unlock: (v: string) => void = () => {};
  keyringRead.get = () => new Promise((r) => { unlock = r; });
  keyringWrite.set = keyringWrite.delete = () => new Promise<any>(() => {});
  try {
    const t = Date.now();
    await w.inst.setEnabled("kit", true);
    await w.inst.setEnabled("plain", false);
    expect(valuesOf(u).missing).toEqual([{ key: "token", title: "Token", why: "the keyring did not give its value" }]);
    expect(servers.at(-2)).toEqual([]);
    // Neither does a value it does not take.
    await expect(w.inst.setValues("kit", { token: "new" })).rejects.toMatchObject({ status: 409 });
    expect(Date.now() - t).toBeLessThan(5000);
    unlock(" a-late-value ");
    await Bun.sleep(20);
    expect(servers.at(-1)![0].config.env.T).toBe(" a-late-value ");
    // Nor a removal, whose entry it does not take out.
    await w.inst.remove("kit");
    expect(Date.now() - t).toBeLessThan(8000);
  } finally { keyringRead.get = get; Object.assign(keyringWrite, write); }
}, 12_000);

test("a plugin's data outlives the loss of plugins.json and an install after it", async () => {
  const w = world({});
  const p = await w.prepare();
  await w.inst.install(p.token, null);
  const other = join(pluginsHome(), "other", "data"), empty = join(pluginsHome(), "empty", "data");
  mkdirSync(other, { recursive: true });
  mkdirSync(empty, { recursive: true });
  writeFileSync(join(other, "notes.db"), "x");
  w.make();
  // An install that stopped left nothing in its data folder: it still goes.
  for (let i = 0; i < 100 && existsSync(dirname(empty)); i++) await Bun.sleep(20);
  await Bun.sleep(50);
  expect(existsSync(dirname(empty))).toBe(false);
  expect(existsSync(join(other, "notes.db"))).toBe(true);
});

test("a plugin asked for right after a start is prepared once what an earlier daemon left is gone", async () => {
  const w = world({});
  await Bun.sleep(100); // (its own installer has cleared)
  writeRegistry({ plugins: [] });
  // Two copies no record names: one prepared, one whose install stopped.
  const left = [join(pluginsHome(), ".staging", "old"), join(pluginsHome(), "kit", "versions", "1.0.0")];
  for (const d of left) for (let i = 0; i < 60; i++) {
    mkdirSync(join(d, `d${i}`), { recursive: true });
    for (let k = 0; k < 40; k++) writeFileSync(join(d, `d${i}`, `f${k}`), "x");
  }
  const inst = w.make();
  const p = (await inst.prepare({ input: join(w.dir, "kit"), cwd: w.dir })) as Plan;
  expect(left.filter((d) => existsSync(d))).toEqual([]);
  const u = await inst.install(p.token, null);
  expect(existsSync(join(u.dir, ".claude-plugin", "plugin.json"))).toBe(true);
});

test("a plugin whose removal is refused keeps its servers", async () => {
  const set: [string, number][] = [];
  const w = world({ ".mcp.json": JSON.stringify({ mcpServers: { api: { command: "node", args: ["x"] } } }) }, (id, s) => { set.push([id, s.length]); });
  const p = await w.prepare();
  await w.inst.install(p.token, p.consent);
  const good = readFileSync(registryPath(), "utf8");
  writeFileSync(registryPath(), good.replace(/\]\s*\}\s*$/, ', { "bad": 1 }] }'));
  await expect(w.inst.remove("kit")).rejects.toMatchObject({ status: 409 });
  expect(set.at(-1)).toEqual(["kit", 1]);
  writeFileSync(registryPath(), good);
  await w.inst.remove("kit");
  expect(set.at(-1)).toEqual(["kit", 0]);
});
