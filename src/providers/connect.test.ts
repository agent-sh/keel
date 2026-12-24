// The words a failed connection test shows, the check that keeps a credential
// out of an endpoint file, and the file round trip: pure logic the e2e only
// reaches one case of.
import { expect, test } from "bun:test";
import { checkEndpoint, endpointToml, type EndpointConfig } from "./config.ts";
import { explain, testEndpoint, wireOfPackage } from "./connect.ts";
import { EndpointProvider, wireBase } from "./endpoint.ts";

const listing = { url: "http://127.0.0.1:8000/models", wire: "chat_completions" as const, step: "listing" as const };

test("a failed test names the problem and the change that fixes it", () => {
  expect(explain({ code: "ConnectionRefused", message: "Unable to connect." }, listing).problem).toBe("Nothing answers at 127.0.0.1:8000.");
  expect(explain({ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND x" }, listing).fix).toContain("spelling");
  // A base URL without its version: the fix says /v1.
  expect(explain({ status: 404, message: "Not Found" }, listing).fix).toContain("/v1");
  expect(explain({ status: 200, message: "not JSON", contentType: "text/html", body: "<!doctype html>" }, { ...listing, url: "https://x.dev/v1/models" }).problem).toContain("web page");
  expect(explain({ status: 401, message: "bad key" }, { ...listing, credential: "the key from $X_KEY" }).problem).toContain("$X_KEY");
  expect(explain({ status: 401, message: "no key" }, listing).fix).toContain("environment variable or a keyring entry");
  expect(explain({ status: 403, message: "forbidden" }, listing).problem).toContain("denied permission to list models");
  expect(explain({ status: 403, message: "forbidden" }, { ...listing, step: "model", model: "m1", credential: "the key entered for this check" }).problem).toContain("denied permission to use m1");
  expect(explain({ status: 404, message: "model not found" }, { ...listing, step: "model", model: "m1" }).problem).toContain("m1");
  expect(explain({ status: 503, message: "Loading model" }, { ...listing, step: "model" }).problem).toContain("loading");
});

test("an endpoint names its key and never holds one", () => {
  const ok: EndpointConfig = { id: "lab", base_url: "http://127.0.0.1:8000/v1", key_env: "LAB_KEY", headers: { "x-title": "Keel", authorization: "Bearer {keyring:lab-key}" } };
  expect(checkEndpoint(ok)).toEqual([]);
  expect(checkEndpoint({ ...ok, headers: { authorization: "Bearer sk-abcdefghijklmnopqrstuvwxyz" } }).join(" ")).toContain("plain text");
  expect(checkEndpoint({ ...ok, headers: { "x-api-key": "hunter2hunter2" } }).join(" ")).toContain("plain text");
  expect(checkEndpoint({ ...ok, base_url: "https://u:p@h.dev/v1" }).join(" ")).toContain("user and password");
  expect(checkEndpoint({ ...ok, base_url: "https://h.dev/v1?api_key=abc" }).join(" ")).toContain("credential");
  expect(checkEndpoint({ ...ok, key_env: "sk-abcdefghijklmnopqrstuvwxyz0123" }).length).toBeGreaterThan(0);
  expect(checkEndpoint({ ...ok, id: "Bad Id" }).length).toBe(1);
});

test("an endpoint file reads back as written", () => {
  const e: EndpointConfig = {
    id: "lab", label: "Lab \"one\"", wire: "anthropic_messages", base_url: "https://h.dev", key_cred: "lab-key", billing: "free",
    headers: { "x-title": "Keel" }, models: ["a/b"], price: { input: 0, output: 0 },
    model: { "a/b:latest": { context: 32768, tools: true, price: { input: 0.2, output: 0.8 } } },
  };
  const { id: _id, ...rest } = e;
  expect(Bun.TOML.parse(endpointToml(e))).toEqual(rest as any);
});

test("bases and wires", () => {
  expect(wireBase("anthropic_messages", "https://api.minimax.io/anthropic/v1/")).toBe("https://api.minimax.io/anthropic");
  expect(wireBase("gemini_generate_content", "https://g.dev/v1beta")).toBe("https://g.dev");
  expect(wireBase("chat_completions", "http://127.0.0.1:8000/v1/")).toBe("http://127.0.0.1:8000/v1");
  expect(wireOfPackage("@ai-sdk/openai-compatible")).toBe("chat_completions");
  expect(wireOfPackage("@ai-sdk/anthropic")).toBe("anthropic_messages");
  expect(wireOfPackage("@ai-sdk/amazon-bedrock")).toBeNull();
});

// As a model request does: only a redirect within the API's own origin carries the key.
test("the connection test and the metadata reads send no key to another origin", async () => {
  const reached: string[] = [];
  const other = Bun.serve({ port: 0, fetch(req) { reached.push(new URL(req.url).pathname); return Response.json({ data: [{ id: "m1" }] }); } });
  let listing = false;
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    if (listing && path === "/v1/models") return Response.json({ data: [{ id: "m1", owned_by: "llamacpp", meta: { n_ctx_train: 4096 } }] });
    return Response.redirect(`http://localhost:${other.port}${path}`, 302);
  } });
  const cfg: EndpointConfig = { id: "lab", base_url: `http://127.0.0.1:${api.port}/v1`, auth: "x-api-key" };
  try {
    const r = await testEndpoint(cfg, { pastedKey: "fixture-key" });
    expect(r.ok).toBe(false);
    expect(r.steps.at(-1)).toMatchObject({ id: "listing", problem: expect.stringContaining(`redirects to http://localhost:${other.port} (HTTP 302)`) });
    listing = true;
    expect(await new EndpointProvider(cfg, "fixture-key").list()).toMatchObject([{ model: "m1", context: 4096 }]);
    expect(reached).toEqual([]);
  } finally { api.stop(true); other.stop(true); }
});

test("llama.cpp's running window is listed before the one its model was trained for", async () => {
  for (const [props, context] of [[{ default_generation_settings: { n_ctx: 8192 } }, 8192], [{ default_generation_settings: { n_ctx: 0 } }, 131072], [undefined, 131072]] as const) {
    const srv = Bun.serve({ port: 0, fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/v1/models") return Response.json({ data: [{ id: "m1", owned_by: "llamacpp", meta: { n_ctx_train: 131072 } }] });
      return path === "/props" && props ? Response.json(props) : new Response("no", { status: 404 });
    } });
    try {
      expect(await new EndpointProvider({ id: "lab", base_url: `http://127.0.0.1:${srv.port}/v1` }).list()).toMatchObject([{ model: "m1", context }]);
    } finally { srv.stop(true); }
  }
});
