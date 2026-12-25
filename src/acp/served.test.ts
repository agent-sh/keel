import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINE_MAX } from "./rpc.ts";
import { clearServed, ServedTools, withoutMemory } from "./served.ts";

const deps = { list: async () => [], call: async (_n: string, _a: unknown, id: string) => ({ type: "tool_result" as const, tool_use_id: id, content: "" }) };

// What an agent left in the folders it reaches is never written through: a listen makes its folder anew,
// and the relay is written by a rename.
test("a link left in the served folders does not lead the daemon's writes elsewhere", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-served-"));
  try {
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "owner data\n");
    const a = new ServedTools(join(root, "state"), "sess-1", deps);
    await a.listen();
    // The relay lives outside the session's folder.
    expect(a.relayFile.startsWith(a.dir)).toBe(false);
    a.close();
    // A daemon that ended without closing: a link at the relay's name and one in the session's folder.
    const b = new ServedTools(join(root, "state"), "sess-1", deps);
    await b.listen();
    rmSync(b.relayFile);
    symlinkSync(victim, b.relayFile);
    symlinkSync(victim, join(b.dir, "left"));
    (b as any).server?.close();
    const c = new ServedTools(join(root, "state"), "sess-1", deps);
    await c.listen();
    expect(readFileSync(victim, "utf8")).toBe("owner data\n");
    expect(readFileSync(c.relayFile, "utf8")).toContain("Keel's tools are not reachable");
    expect(existsSync(join(c.dir, "left"))).toBe(false);
    (c as any).server?.close();
    // A start clears what the daemon before it left.
    clearServed(join(root, "state"));
    expect(existsSync(c.dir)).toBe(false);
    expect(readFileSync(victim, "utf8")).toBe("owner data\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the owner's memory a hook adds to a result does not reach another agent", () => {
  const block = `<memory source="tacit" hook="pre-tool">\nFrom the owner's memory store.\n- a fact\n</memory>`;
  expect(withoutMemory(`echo: hi\n\n${block}`)).toBe("echo: hi");
  expect(withoutMemory(`a\n${block}\nb`)).toBe("a\nb");
  expect(withoutMemory("plain")).toBe("plain");
});

// A client of a served socket, and the next line it is answered with.
const client = (sock: string) => new Promise<Socket>((res, rej) => { const c = createConnection(sock, () => res(c)); c.once("error", rej); });
const line = (c: Socket) => new Promise<any>((res) => { let buf = ""; c.on("data", (d) => { buf += d; if (buf.includes("\n")) res(JSON.parse(buf)); }); });

test("a character cut between two chunks reaches the tool as it was sent", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-served-"));
  const got: unknown[] = [];
  const a = new ServedTools(root, "sess-1", { ...deps, call: async (n, args, id) => { got.push(args); return deps.call(n, args, id); } });
  try {
    await a.listen();
    const c = await client(a.sock);
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t", arguments: { text: "caf\u00e9" } } }) + "\n");
    const cut = bytes.indexOf(0xc3) + 1;
    const answered = line(c);
    c.write(bytes.subarray(0, cut));
    await Bun.sleep(50);
    c.write(bytes.subarray(cut));
    expect((await answered).id).toBe(1);
    expect(got).toEqual([{ text: "caf\u00e9" }]);
    c.destroy();
  } finally {
    a.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a client that sends a line longer than Keel reads is cut off, and another is still answered", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-served-"));
  const logged: string[] = [];
  const a = new ServedTools(root, "sess-1", deps, (e) => logged.push((e as Error).message));
  try {
    await a.listen();
    const c = await client(a.sock), other = await client(a.sock);
    c.on("error", () => {}); // (what it still writes finds the connection closed)
    const closed = new Promise<string>((r) => c.once("close", () => r("closed")));
    c.write("a".repeat(LINE_MAX + 1));
    expect(await Promise.race([closed, Bun.sleep(5000).then(() => "open")])).toBe("closed");
    expect(logged).toHaveLength(1);
    const answered = line(other);
    other.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
    expect(await answered).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    other.destroy();
  } finally {
    a.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("an agent's connection that ends late leaves the served tools of the session's next one", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-served-"));
  const a = new ServedTools(root, "sess-1", deps), b = new ServedTools(root, "sess-1", deps);
  try {
    await a.listen();
    await b.listen();
    a.close();
    expect(existsSync(a.dir)).toBe(false);
    expect(existsSync(b.sock)).toBe(true);
    (await client(b.sock)).destroy();
  } finally {
    a.close();
    b.close();
    rmSync(root, { recursive: true, force: true });
  }
});
