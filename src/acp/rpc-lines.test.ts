import { expect, test } from "bun:test";
import { pumpLines } from "../core/proc.ts";
import { AcpConnection, LINE_MAX, responseId } from "./rpc.ts";

const pipe = (...parts: string[]) => new ReadableStream<Uint8Array>({ start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); } });

test("a line over the limit is dropped up to its newline, however it is cut into pieces, and the lines around it are kept", async () => {
  const got: string[] = [];
  const over: number[] = [];
  await pumpLines(pipe("a\nbb", "bbbbbbbbbb", "bbbbb\nc\n", "dddddddddddddddddddd", "\ne"), (l) => got.push(l), "t", { max: 12, over: (n) => over.push(n) });
  expect(got).toEqual(["a", "c", "e"]);
  expect(over).toEqual([17, 20]);
});

test("a line over the limit at the end of the stream is told, and a limit changes nothing for lines within it", async () => {
  const got: string[] = [], over: number[] = [];
  await pumpLines(pipe("x\n", "y".repeat(30)), (l) => got.push(l), "t", { max: 10, over: (n) => over.push(n) });
  expect(got).toEqual(["x"]);
  expect(over).toEqual([30]);
  const all: string[] = [];
  await pumpLines(pipe("p\nq", "r\n"), (l) => all.push(l), "t", { max: 10, over: () => {} });
  expect(all).toEqual(["p", "qr"]);
});

test("a line of an agent over the most Keel reads is not parsed, the agent's next messages are, and the owner's hook hears of it", async () => {
  const code = `const big = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { x: "z".repeat(${LINE_MAX + 10}) } });
process.stdout.write(big + "\\n" + JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { ok: 1 } }) + "\\n");`;
  const c = new AcpConnection([process.execPath, "-e", code], { cwd: "/" }, () => {});
  const seen: any[] = [], sizes: number[] = [];
  c.onNotification = (_m, p) => seen.push(p);
  c.onOversize = (n) => sizes.push(n);
  await c.exited;
  await Bun.sleep(50);
  expect(seen).toEqual([{ ok: 1 }]);
  expect(sizes).toHaveLength(1);
  expect(sizes[0]).toBeGreaterThan(LINE_MAX);
});

test("the id of a response is read from the head of a line before it is dropped, and nothing else is guessed", () => {
  expect(responseId('{"jsonrpc":"2.0","id":7,"result":{"x":"zzzz')).toBe(7);
  expect(responseId('{"id": 12, "jsonrpc": "2.0", "error": {"code":1')).toBe(12);
  expect(responseId('{"jsonrpc":"2.0","id":7,"method":"fs/read_text_file","params":{"p":"z')).toBeUndefined();
  expect(responseId('{"jsonrpc":"2.0","method":"session/update","id":7,"params":{"x":"z')).toBeUndefined();
  expect(responseId('{"jsonrpc":"2.0","result":{"x":"zzzz')).toBeUndefined();
  expect(responseId('{"result":{"x":"z"},"id":7}')).toBeUndefined();
  expect(responseId('{"jsonrpc":"2.0","id":"abc","result":{"x":"z')).toBeUndefined();
  expect(responseId('{"jsonrpc":"2.0","id":123')).toBeUndefined();
  expect(responseId("")).toBeUndefined();
});

test("a response over the limit fails the request it answers at once, and a line with no readable id fails nothing", async () => {
  const code = `process.stdin.on("data", (d) => {
  for (const l of String(d).split("\\n").filter(Boolean)) {
    const m = JSON.parse(l);
    if (m.id === 1) process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"pad":"' + "z".repeat(${LINE_MAX + 10}) + '"}}\\n');
    if (m.id === 2) process.stdout.write('{"result":{"pad":"' + "z".repeat(${LINE_MAX + 10}) + '"},"id":2,"jsonrpc":"2.0"}\\n');
    if (m.id === 3) process.stdout.write('{"jsonrpc":"2.0","id":3,"result":"ok"}\\n');
  }
});`;
  const logs: string[] = [];
  const c = new AcpConnection([process.execPath, "-e", code], { cwd: "/" }, (m) => logs.push(m));
  const r1 = c.request("a", {});
  await expect(r1).rejects.toThrow(/more than the \d+ Keel reads/);
  const r2 = c.request("b", {});
  const raced = await Promise.race([r2.then(() => "answered", () => "failed"), Bun.sleep(500).then(() => "waiting")]);
  expect(raced).toBe("waiting");
  expect(logs.some((l) => l.includes("dropped") && !l.includes("answered request"))).toBe(true);
  expect(await c.request("c", {})).toBe("ok");
  c.close();
});

test("a line that is no message, or one its reader throws on, costs only itself: the lines after it are read", async () => {
  const code = `const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.on("data", () => { out(null); out(7); out([]); out({ method: "bad", params: {} }); out({ method: "good", params: {} }); out({ id: 1, result: "ok" }); });`;
  const logs: string[] = [], seen: string[] = [];
  const c = new AcpConnection([process.execPath, "-e", code], { cwd: "/" }, (m) => logs.push(m));
  c.onNotification = (m) => { if (m === "bad") throw new Error("no such field"); seen.push(m); };
  const answer = c.request("a", {});
  expect(await Promise.race([answer, Bun.sleep(3000).then(() => "no answer")])).toBe("ok");
  expect(seen).toEqual(["good"]);
  expect(logs.filter((l) => l.startsWith("not a message from the agent"))).toHaveLength(3);
  expect(logs.some((l) => l.includes("no such field"))).toBe(true);
  c.close();
});
