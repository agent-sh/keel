// What a dev server gets from the portal: the page's request, without the
// owner's credentials for Keel.
import { expect, test } from "bun:test";
import { present, upHeaders, withoutOwn } from "./portal-proxy.ts";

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
