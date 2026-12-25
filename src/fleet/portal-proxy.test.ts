// What a dev server gets from the portal: the page's request, without the
// owner's credentials for Keel.
import { expect, spyOn, test } from "bun:test";
import { listenersIn, portsOf, redirectTo } from "./portal.ts";
import { present, upHeaders, upstream, withoutOwn } from "./portal-proxy.ts";

test("a dev server behind the portal never gets the daemon's own credentials: the sign-in cookie, the API key, the authorization", () => {
  const req = new Request("http://127.0.0.1:1/portal/s/3000/k/", {
    headers: { cookie: "theme=dark; keel_token=SECRET-TOKEN; sid=abc", "x-api-key": "SECRET-KEY", authorization: "Bearer SECRET", "user-agent": "t", accept: "text/html" },
  });
  const h = upHeaders(req);
  expect(h.get("cookie")).toBe("theme=dark; sid=abc");
  expect([h.get("x-api-key"), h.get("authorization")]).toEqual([null, null]);
  expect([h.get("user-agent"), h.get("accept")]).toEqual(["t", "text/html"]);
  expect(JSON.stringify([...h])).not.toContain("SECRET");
  // The cookie alone, as a socket's headers take it: nothing when only the daemon's own was there.
  expect(withoutOwn("keel_token=SECRET-TOKEN")).toBeUndefined();
  expect(withoutOwn("KEEL_TOKEN = x;a=1")).toBe("a=1");
  expect(withoutOwn("a=1; keel_token=x; b=keel_token=y")).toBe("a=1; b=keel_token=y");
  expect(withoutOwn(null)).toBeUndefined();
  expect(upHeaders(new Request("http://127.0.0.1:1/", { headers: { cookie: "keel_token=x" } })).has("cookie")).toBe(false);
});

test("what a dev server sets for its whole origin stays out of the daemon's: its cookies are the portal's, the sign-in cookie is never set", async () => {
  const headers = new Headers({ "clear-site-data": '"*"', "strict-transport-security": "max-age=9", "alt-svc": 'h3=":1"', "x-own": "kept" });
  for (const c of ["keel_token=x; Path=/", "=keel_token=x; Path=/", "KEEL_TOKEN = x", "sid=1; Path=/; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT", "a=2; Domain=localhost; path = /app", 'b=; Path="/"', "my_keel_token=3; Path=/; PATH=/last"]) headers.append("set-cookie", c);
  const h = (await present(new Response("hi", { headers }), 3000, "/portal/s/3000/k", false)).headers;
  expect(h.getSetCookie()).toEqual([
    "sid=1; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/portal/s/3000/k/", "a=2; Path=/portal/s/3000/k/app",
    "b=; Path=/portal/s/3000/k/", "my_keel_token=3; Path=/portal/s/3000/k/last",
  ]);
  expect(["clear-site-data", "strict-transport-security", "alt-svc", "x-own"].map((k) => h.get(k))).toEqual([null, null, null, "kept"]);
});

test("a dev server that listens on [::1] alone is known as such and asked there", async () => {
  // As /proc/net/tcp and tcp6 write them: loopback, every address, ::1, a mapped 127.0.0.1, another machine's address.
  const row = (addr: string, port: number, inode: number) => `   0: ${addr}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 ${inode} 1`;
  const table = ["  sl  local_address", row("0100007F", 3000, 1), row("00000000", 3001, 2), row("00000000000000000000000001000000", 5173, 3),
    row("00000000000000000000000000000000", 3002, 4), row("0000000000000000FFFF00000100007F", 3003, 5), row("0A00000A", 3004, 6)].join("\n");
  expect(listenersIn(table)).toEqual([{ port: 3000, inode: "1" }, { port: 3001, inode: "2" }, { port: 5173, inode: "3", v6: true }, { port: 3002, inode: "4" }, { port: 3003, inode: "5" }]);
  const asked = spyOn(globalThis, "fetch").mockImplementation((async () => new Response("up")) as unknown as typeof fetch);
  try {
    await upstream(new Request("http://127.0.0.1:1/"), "[::1]:5173", "a?b=1");
    expect(asked.mock.calls[0]![0]).toBe("http://[::1]:5173/a?b=1");
  } finally { asked.mockRestore(); }
  expect(redirectTo("http://[::1]:5173/next", 5173, "/portal/s/5173/k")).toBe("/portal/s/5173/k/next");
});

const six = (() => { try { Bun.listen({ hostname: "::1", port: 0, socket: { data() {} } }).stop(true); return process.platform === "linux"; } catch { return false; } })();
test.skipIf(!six)("a server on [::1] alone is listed and answers the portal", async () => {
  const srv = Bun.serve({ hostname: "::1", port: 0, fetch: () => new Response("six") });
  try {
    const at = portsOf(new Map([["s", [process.pid]]])).get("s")!.find((p) => p.port === srv.port)!;
    expect(at.v6).toBe(true);
    expect(await (await upstream(new Request("http://127.0.0.1:1/"), `[::1]:${at.port}`, "")).text()).toBe("six");
  } finally { srv.stop(true); }
});
