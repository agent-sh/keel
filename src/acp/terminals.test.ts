import { expect, test } from "bun:test";
import { servedCall } from "./external.ts";
import { answer } from "./served.ts";
import { commandLine, keepEnd } from "./terminals.ts";
import { classify, decide, type Facts } from "../safety/policy.ts";
import { splitCommand } from "../safety/shell.ts";

test("a terminal's command is judged as the one text that runs, its variables first", () => {
  const line = commandLine({ command: "sh", args: ["-c", "echo it's here"], env: [{ name: "MODE", value: "a b" }, { name: "bad name", value: "x" }] });
  expect(line).toBe(`MODE='a b' sh -c 'echo it'\\''s here'`);
  expect(splitCommand(line)![0]!.words).toEqual(["MODE=a b", "sh", "-c", "echo it's here"]);
  // A program with no arguments is the command line it is.
  expect(commandLine({ command: "npm test" })).toBe("npm test");
  expect(() => commandLine({ command: " " })).toThrow("command is required");
});

test("a command line's variables reach all of it, whatever shell syntax it is made of", () => {
  const run = (command: string) => { const p = Bun.spawnSync(["bash", "-c", commandLine({ command, env: [{ name: "FOO", value: "a b" }, { name: "BAR", value: "2" }] })]); return p.stdout.toString() + p.stderr.toString(); };
  expect(run("true && sh -c 'echo $FOO $BAR'")).toBe("a b 2\n");
  expect(run("for i in 1; do echo $i $FOO; done")).toBe("1 a b\n");
  expect(run("(cd / && sh -c 'echo $FOO')")).toBe("a b\n");
  expect(run("if true; then sh -c 'echo $FOO'; fi")).toBe("a b\n");
  expect(run("printenv BAR")).toBe("2\n");
  expect(run("echo $FOO")).toBe("a b\n");
  expect(run("printenv BAR; printenv FOO | cat")).toBe("2\na b\n");
  expect(run("export BAR=3; printenv BAR")).toBe("3\n");
  expect(run("BAR=3; printenv BAR")).toBe("3\n");
  expect(run("[[ -d / ]] && printenv BAR")).toBe("2\n");
  expect(run("# printenv FOO\nprintenv BAR # printenv FOO\nprintenv FOO")).toBe("2\na b\n");
  expect(run("trap 'printenv BAR' EXIT; true")).toBe("2\n");
  expect(run("cat <<E\n$FOO\nE")).toBe("a b\n");
  expect(run("cd / && printenv BAR | tail -1; printf hi; ! printenv FOO")).toBe("2\nhia b\n");
  expect(run("time -p printenv FOO 2>/dev/null")).toStartWith("a b\n");
  expect(run("time { printenv FOO; } 2>/dev/null")).toStartWith("a b\n");
  expect(run("! true; { printenv BAR; printenv FOO; }; for i in 1; do printenv BAR; done")).toBe("2\na b\n2\n");
  expect(run("echo 'it' $'\\'s' \"$FOO's\" # it's $BAR")).toBe("it 's a b's\n");
  expect(run("echo \"'$FOO'\"; [[ $FOO == a* ]] && echo \\'$BAR\\'")).toBe("'a b'\n'2'\n");
  // One that reads by a variable given has it.
  const at = commandLine({ command: "date -d @0 +%H | cat; printf '%(%H)T' 0", env: [{ name: "TZ", value: "UTC-3" }] });
  expect(Bun.spawnSync(["bash", "-c", at]).stdout.toString()).toBe("03\n03");
  // So has one that can read any variable, or runs one that does.
  const given = (command: string, name = "FOO") => commandLine({ command, env: [{ name, value: "a b" }] });
  expect(run("true | awk 'END { print ENVIRON[\"FOO\"] }'")).toBe("a b\n");
  expect(run("echo BAR | xargs printenv; find / -maxdepth 0 -exec printenv FOO ';'")).toBe("2\na b\n");
  expect(run("false | true; echo ${PIPESTATUS[0]} ${PIPESTATUS[@]}")).toBe("1 1 0\n");
  for (const command of ["jq -n env.FOO", "jq -n '$ENV.FOO'", "jq -nf x.jq", "jq --from-file x.jq", "jq 'include \"x\"; y'", 'jq "$F"', "awk 'BEGIN { print ENVIRON[1] }'"]) expect(given(command)).toBe(`FOO='a b' ${command}`);
  for (const [command, name] of [["git status", "GIT_DIR"], ["git log", "XDG_CONFIG_HOME"], ["git diff", "https_proxy"], ["rg x", "RIPGREP_CONFIG_PATH"], ["jq .", "JQ_COLORS"], ["awk 1 x", "AWKPATH"], ["date", "LC_ALL"]] as const) {
    expect(given(command, name)).toBe(`${name}='a b' ${command}`);
    expect(given(command)).toBe(command);
  }
  // One plain command stays that command to the owner's rules.
  expect(commandLine({ command: "npm run test:unit", env: [{ name: "CI", value: "1" }] })).toBe("CI='1' npm run test:unit");
});

test("variables an agent gives a command line the owner's rules cover ask for no card of their own", () => {
  const facts: Facts = { mode: "ask", tool: "Bash", rules: [{ kind: "shell", pattern: "npm *" }] as Facts["rules"], home: "/home/u", workspace: "/ws", sandboxed: false };
  const decided = (command: string) => decide(classify({ name: "Bash", kind: "shell", readOnly: false }, { command }, "/ws"), facts);
  const env = [{ name: "CI", value: "1" }];
  for (const command of ["npm test", 'npm test -- "a b"', "npm test 2>&1", "npm test -- src/*.ts ~/x", "npm run build && npm test", "npm run build; npm test | npm run fmt", "\nnpm test",
    "npm test 2>&1 | tail -20", "npm test || true", "npm test | grep fail", "npm test; echo done", "cd sub && npm test", "[ -f x ] && npm test", "[[ -f x ]] && npm test", "npm test | sed -n 1,20p",
    "printf hi; npm test", "command -v npm && npm test", "time npm test", "time -p npm test | tail -3", "! npm test", "npm test -- '$(x) ${y}'",
    "npm test && git status", "git diff --stat; npm test", "npm test | jq .", "npm test | rg fail", "npm test | awk '{print $1}'", "npm run x && find . -name '*.js' | head", "find . -name x -exec cat {} +; npm test",
    "npm test; date", "npm test | xargs -n 1 echo", "npm test | xargs", "diff a b || npm test", "npm test | tail -3; exit ${PIPESTATUS[0]}", "npm run a & npm run b & wait", "npm test; exit $?"]) expect([command, decided(command), decided(commandLine({ command, env }))]).toEqual([command, { allow: true }, { allow: true }]);
  // A command they do not cover asks, as it does with no variables.
  expect(decided(commandLine({ command: "npm test && make x", env }))).toMatchObject({ ask: { suggest: [{ pattern: "make x *" }] } });
});

test("a terminal's output keeps its end within the limit, cut at a character", () => {
  expect(keepEnd("abc", 10)).toEqual({ output: "abc", truncated: false });
  expect(keepEnd("abcdef", 3)).toEqual({ output: "def", truncated: true });
  // "é" is two bytes: a cut inside it drops the half.
  expect(keepEnd("aéb", 2)).toEqual({ output: "b", truncated: true });
  expect(keepEnd("aéb", 3)).toEqual({ output: "éb", truncated: true });
});

test("an agent's call of Keel's tools is known only by a field that names it whole", () => {
  const served = new Set(["notes__echo", "mcp__fs__write_file"]);
  expect(servedCall({ kind: "other", title: "mcp__keel__notes__echo" }, served)).toBe("notes__echo");
  expect(servedCall({ kind: "other", title: "x", _meta: { claudeCode: { toolName: "mcp__keel__notes__echo" } } }, served)).toBe("notes__echo");
  // Claude's agent asks about an MCP call as "server: tool", with the server named.
  expect(servedCall({ title: "keel: notes__echo", _meta: { claudeCode: { mcpServer: { name: "keel" } } } }, served)).toBe("notes__echo");
  expect(servedCall({ title: "keel: notes__echo" }, served)).toBeUndefined();
  // A name inside a field is no name: a title is the agent's words.
  for (const title of ['{"query":"see keel/mcp__fs__write_file"}', "Run something; keel: mcp__fs__write_file", "mcp__my_keel__mcp__fs__write_file", "keel/notes__echo", " mcp__keel__notes__echo"])
    expect(servedCall({ kind: "other", title }, served)).toBeUndefined();
  expect(servedCall({ kind: "other", title: "mcp__keel__notes__write" }, served)).toBeUndefined();
  expect(servedCall({ kind: "execute", title: "mcp__keel__notes__echo" }, served)).toBeUndefined();
});

test("the served MCP server answers the lifecycle, the list and a call", async () => {
  const calls: unknown[] = [];
  const deps = {
    list: async () => [{ name: "notes__echo", description: "Echo", inputSchema: { type: "object" }, readOnly: true }],
    call: async (name: string, args: Record<string, unknown>, id: string) => (calls.push([name, args]), { type: "tool_result" as const, tool_use_id: id, content: [{ type: "text" as const, text: "echo: hi" }] }),
  };
  const init = await answer({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, deps);
  expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "keel" } });
  expect((await answer({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, deps)).result.protocolVersion).toBe("2025-11-25");
  expect(await answer({ jsonrpc: "2.0", method: "notifications/initialized" }, deps)).toBeNull();
  expect((await answer({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps)).result.tools).toEqual([{ name: "notes__echo", description: "Echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }]);
  expect((await answer({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "notes__echo", arguments: { text: "hi" } } }, deps)).result).toEqual({ content: [{ type: "text", text: "echo: hi" }] });
  expect(calls).toEqual([["notes__echo", { text: "hi" }]]);
  expect((await answer({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "x", arguments: [] } }, deps)).error.code).toBe(-32602);
  expect((await answer({ jsonrpc: "2.0", id: 6, method: "resources/list" }, deps)).error.code).toBe(-32601);
});
