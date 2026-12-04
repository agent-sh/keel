// UI asset encodings are made on first request and kept with the bundle.
// JSON answers above a size threshold are compressed per request.
// Streams (SSE), WebSocket frames and already encoded bodies pass untouched.
//
// Measured on a 1.37 MB session GET (200 rounds of tool reads): zstd 3 gives
// 24% of the bytes in 3 ms, brotli 4 24% in 9 ms, gzip 4 26% in 15 ms, so a
// request gets the cheapest codec it accepts.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { brotliCompress, brotliCompressSync, constants, gzip, zstdCompress } from "node:zlib";

export type Enc = "zstd" | "br" | "gzip";

// A body under one TCP segment (about 1.4 KB) arrives in one packet either way:
// compressing it saves no round trip and costs CPU, so the floor sits below that.
export const MIN_BYTES = 1024;

// The first of `offered` (in server preference) that the Accept-Encoding header
// allows. `q=0` refuses a coding; `*` stands for every coding not named.
export function pick<T extends Enc>(accept: string | null, offered: readonly T[]): T | null {
  if (!accept) return null;
  const q = new Map<string, number>();
  for (const part of accept.toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    q.set(name.trim(), qp ? Number(qp.slice(2)) || 0 : 1);
  }
  return offered.find((e) => (q.get(e) ?? q.get("*") ?? 0) > 0) ?? null;
}

const vary = (h: Headers) => {
  const v = h.get("vary");
  if (!v) h.set("vary", "Accept-Encoding");
  else if (!/accept-encoding|\*/i.test(v)) h.set("vary", `${v}, Accept-Encoding`);
};

const DYNAMIC: readonly Enc[] = ["zstd", "br", "gzip"];
// The coding a JSON answer to this request is compressed with, null for none.
export const codingOf = (req: Request): Enc | null => (req.method === "HEAD" ? null : pick(req.headers.get("accept-encoding"), DYNAMIC));
export const encode = (raw: Uint8Array<ArrayBuffer>, e: Enc) =>
  (e === "zstd" ? Bun.zstdCompressSync(raw, { level: 3 })
  : e === "br" ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } })
  : Bun.gzipSync(raw, { level: 4 })) as Uint8Array<ArrayBuffer>;

// From this size a body is compressed on the runtime's thread pool, not on the loop: a few megabytes of JSON
// take tens of milliseconds to compress, and every other session waits for them.
export const ASYNC_BYTES = 512 * 1024;
export function encodeAsync(raw: Uint8Array<ArrayBuffer>, e: Enc): Promise<Uint8Array<ArrayBuffer>> {
  if (raw.length < ASYNC_BYTES) return Promise.resolve(encode(raw, e));
  const done = (ok: (b: Uint8Array<ArrayBuffer>) => void, no: (err: Error) => void) => (err: Error | null, out: Buffer) => (err ? no(err) : ok(new Uint8Array(out.buffer, out.byteOffset, out.length) as Uint8Array<ArrayBuffer>));
  return new Promise((ok, no) => {
    if (e === "zstd") zstdCompress(raw, { params: { [constants.ZSTD_c_compressionLevel]: 3 } }, done(ok, no));
    else if (e === "br") brotliCompress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, done(ok, no));
    else gzip(raw, { level: 4 }, done(ok, no));
  });
}

// A JSON answer at or above MIN_BYTES, compressed with the cheapest coding the
// request accepts. Anything else comes back as it was.
export async function compressJson(req: Request, res: Response): Promise<Response> {
  // A handler that upgraded the request to a WebSocket answers nothing.
  if (!res?.body || req.method === "HEAD" || res.headers.has("content-encoding")) return res;
  if (!(res.headers.get("content-type") ?? "").startsWith("application/json")) return res;
  const e = pick(req.headers.get("accept-encoding"), DYNAMIC);
  const headers = new Headers(res.headers);
  const init = () => ({ status: res.status, statusText: res.statusText, headers });
  if (!e) {
    // No coding to compress with: the answer goes as it is, its body unread
    // here. It still says that another request may get it encoded.
    try { vary(res.headers); return res; } catch {}
    // Headers that cannot be changed (an answer passed on from a fetch): the same body under a copy of them.
    vary(headers);
    return new Response(res.body, init());
  }
  const raw = new Uint8Array(await res.arrayBuffer());
  if (raw.length < MIN_BYTES) return new Response(raw, init());
  vary(headers);
  headers.set("content-encoding", e);
  headers.delete("content-length");
  return new Response(await encodeAsync(raw, e), init());
}

// Types worth compressing; images and fonts come compressed already.
const TEXT = /^(text\/|application\/(javascript|json|manifest\+json|wasm)|image\/svg\+xml)/;

// Every output file but the page is named by its content hash (/_ui/index-<hash>.js,
// /_ui/index-<hash>.css, at the address scripts/build.ts gives each file of the binary's
// page): it never changes under its name. The page is asked again each load (its etag
// makes that a 304), so a new build is picked up at once.
const IMMUTABLE = "public, max-age=31536000, immutable";
const PAGE = "no-cache";
const STATIC_LEVEL = { br: 5, gzip: 6 } as const;

// Concurrent requests share the encoder's result. Unopened pages and old bundles
// consume no encoder time or workspace when the daemon starts.
export function fileRoute(src: string | Uint8Array, type: string, tag: string, cache = IMMUTABLE, onError: (e: Error) => void = () => {}) {
  const raw = typeof src === "string" ? new Uint8Array(readFileSync(src)) : new Uint8Array(src);
  const compressible = TEXT.test(type) && raw.length >= MIN_BYTES;
  const encodings: Partial<Record<"br" | "gzip", Promise<Buffer<ArrayBuffer> | null>>> = {};
  function encoded(e: "br" | "gzip") {
    return encodings[e] ??= new Promise((resolve) => {
      const done = (error: Error | null, bytes: Buffer<ArrayBuffer>) => {
        if (error) onError(error);
        resolve(error ? null : bytes);
      };
      if (e === "br") brotliCompress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: STATIC_LEVEL.br, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, done);
      else gzip(raw, { level: STATIC_LEVEL.gzip }, done);
    });
  }
  return async (req: Request) => {
    const accept = req.headers.get("accept-encoding");
    const matches = req.headers.get("if-none-match")?.split(",").map((t) => t.trim().replace(/^W\//, ""));
    const headers = new Headers({ "content-type": type, "cache-control": cache });
    if (compressible) headers.set("vary", "Accept-Encoding");
    let coding = compressible ? pick(accept, ["br", "gzip"]) : null;
    for (;;) {
      const etag = `"${tag}${coding ? `-${coding}${STATIC_LEVEL[coding]}` : ""}"`;
      headers.set("etag", etag);
      if (matches?.includes(etag)) return new Response(null, { status: 304, headers });
      if (!coding) return new Response(raw, { headers });
      const bytes = await encoded(coding);
      if (bytes) {
        headers.set("content-encoding", coding);
        return new Response(bytes, { headers });
      }
      coding = coding === "br" ? pick(accept, ["gzip"]) : null;
    }
  };
}

// Routes serving a bundle built ahead of time (the compiled binary): the HTML at
// each of `pages` (with `stampPage` applied), every output file at its path under the bundle's root.
// `undefined` when the bundle was not built ahead (the dev
// server bundles on request, with HMR, and serves the files itself).
export function bundleRoutes(bundle: Bun.HTMLBundle, pages: string[], onError: (e: Error) => void, stampPage: (html: string) => string = (h) => h): Record<string, ReturnType<typeof fileRoute>> | undefined {
  if (!bundle.files?.length) return undefined;
  const root = dirname(bundle.index);
  const routes: Record<string, ReturnType<typeof fileRoute>> = {};
  for (const f of bundle.files) {
    if (f.path === bundle.index) continue;
    // The binary's page names the address of each file (scripts/build.ts); Bun's own bundle serves it at its path.
    routes[(f as { route?: string }).route ?? f.path.slice(root.length)] = fileRoute(f.path, f.headers["content-type"], f.headers.etag, IMMUTABLE, onError);
  }
  const html = bundle.files.find((f) => f.path === bundle.index);
  const text = stampPage(readFileSync(bundle.index, "utf8"));
  const page = fileRoute(new TextEncoder().encode(text), html?.headers["content-type"] ?? "text/html;charset=utf-8", String(Bun.hash(text)), PAGE, onError);
  for (const p of pages) routes[p] = page;
  return routes;
}
