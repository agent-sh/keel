// Web search and fetch for every family. When the harness web CLIs are
// installed (agent-sh tools: harness-websearch-cli, harness-webfetch-cli) they
// do the work: readability extraction, SSRF guard, a keyless engine chain led
// by the hosted AI indexes, spill of long pages. Without them a small built-in
// path fetches the page itself and searches through Exa's keyless MCP index.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { registerCatalog, type CatalogTool } from "./catalog.ts";
import { sendShown } from "../safety/addresses.ts";
import { spill } from "./spill.ts";
import type { ToolContext } from "./types.ts";
import type { ImageBlock } from "../core/types.ts";
import { bodyKind, plain, saveBlob, sizeWords, type BodyKind, type SavedFile } from "./blob.ts";
import { READ_WHOLE_CHARS } from "../engine/reader.ts";
import { chunks, outputOf } from "../core/proc.ts";
import { privateHost } from "../core/hosts.ts";
import { keptFolder, savePlain } from "../core/plain-file.ts";
import { noteOutward } from "../safety/egress.ts";
import { vettedFetch, viaProxy } from "./pinned.ts";
import { endpointOf, requestBytes } from "../safety/egress-count.ts";
import { mayReadHome, ownerEnv, ownerHome } from "../core/paths";

// The web programs: the one the setting names, else (for a daemon that may read
// the owner's home) the PATH and ~/.local/bin. A scratch daemon on the owner's
// home finds none of his.
export const findBin = (name: string, env?: string) =>
  [env && process.env[env], mayReadHome() ? Bun.which(name, { PATH: process.env.PATH }) : null, join(ownerHome(), ".local/bin", name)].find((p): p is string => !!p && existsSync(p));

// Keys and a local SearXNG for the search chain: the process env first, then
// the harness web server's own .env when it sits in its usual place.
export function webEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const file = process.env.KEEL_WEB_ENV ?? join(ownerHome(), ".claude/mcp-servers/harness-web/.env");
  try {
    for (const raw of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
      if (m) out[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
    }
  } catch {}
  for (const k of ["BRAVE_API_KEY", "TAVILY_API_KEY", "SEARXNG_URL", "WEBSEARCH_ENGINE_ORDER"]) if (ownerEnv(k)) out[k] = ownerEnv(k)!;
  return out;
}

async function rpc(bin: string, method: string, params: unknown, session: unknown, signal?: AbortSignal): Promise<any> {
  const proc = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "pipe", signal, timeout: 90_000 });
  proc.stdin.write(JSON.stringify({ id: 1, method, params: { params, session } }) + "\n");
  proc.stdin.end();
  const { out, err } = await outputOf(proc);
  const line = out.split("\n").find((l) => l.trim());
  if (!line) throw new Error(`${method}: no answer from ${bin}: ${err.slice(0, 300)}`);
  const d = JSON.parse(line);
  return d.result ?? d;
}

export type SearchOpts = { count?: number; time_range?: string; allowed_domains?: string[]; blocked_domains?: string[] };

export async function webSearch(query: string, o: SearchOpts = {}, signal?: AbortSignal): Promise<{ text: string; error?: boolean }> {
  let q = query;
  // Domain scoping the way search engines take it.
  if (o.allowed_domains?.length) q += " " + o.allowed_domains.map((d) => `site:${d}`).join(" OR ");
  if (o.blocked_domains?.length) q += " " + o.blocked_domains.map((d) => `-site:${d}`).join(" ");
  const bin = findBin("harness-websearch-cli", "KEEL_WEBSEARCH_BIN");
  if (bin) {
    const e = webEnv();
    const session: any = { unsafe_allow_search_without_hook: true, search_timeout_ms: 28_000 };
    if (e.BRAVE_API_KEY) Object.assign(session, { brave_api_key: e.BRAVE_API_KEY, fallback_to_keyless: true });
    if (e.TAVILY_API_KEY) Object.assign(session, { tavily_api_key: e.TAVILY_API_KEY, fallback_to_keyless: true });
    if (e.SEARXNG_URL) {
      Object.assign(session, { searxng_url: e.SEARXNG_URL, fallback_to_keyless: true });
      if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(e.SEARXNG_URL)) session.allow_loopback = true;
    }
    session.engine_order = e.WEBSEARCH_ENGINE_ORDER
      ? e.WEBSEARCH_ENGINE_ORDER.split(",").map((s) => s.trim()).filter(Boolean)
      : ["exa", "parallel", ...(session.searxng_url ? ["searxng"] : []), ...(session.brave_api_key ? ["brave"] : []),
         ...(session.tavily_api_key ? ["tavily"] : []), "mojeek", "marginalia", "wikipedia"];
    const params: any = { query: q, count: o.count ?? 8 };
    if (o.time_range && o.time_range !== "all") params.time_range = o.time_range;
    const r = await rpc(bin, "websearch", params, session, signal);
    // The helper program connects by itself: the ledger's row is the backend it says it asked, and the query it sent.
    const backend = typeof r.meta?.backend_host === "string" ? r.meta.backend_host : undefined;
    const searx = session.searxng_url ? endpointOf(session.searxng_url) : null;
    noteOutward({ via: `search helper${r.meta?.engine ? ` (${r.meta.engine})` : ""}`, host: backend ?? (r.meta?.engine ? String(r.meta.engine) : "a search engine"), port: searx && backend && searx.host === backend.toLowerCase() ? searx.port : null,
      bytes: requestBytes({ url: `https://${backend ?? "search"}/search?q=${encodeURIComponent(q)}` }), outcome: r.kind === "error" ? "failed" : "sent", ...(r.kind === "error" ? { why: String(r.error?.message ?? "the search failed") } : {}) });
    if (r.kind === "error") return { text: String(r.error?.message ?? JSON.stringify(r.error)), error: true };
    return { text: String(r.output ?? JSON.stringify(r.results ?? r)) };
  }
  return { text: await exaSearch(q, o.count ?? 8, signal) };
}

// Exa's hosted MCP index answers without a key.
async function exaSearch(query: string, count: number, signal?: AbortSignal): Promise<string> {
  const url = "https://mcp.exa.ai/mcp";
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const call = async (body: any) => {
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...body }), signal });
    const sid = r.headers.get("mcp-session-id");
    if (sid) headers["mcp-session-id"] = sid;
    const text = await r.text();
    if (!r.ok) throw new Error(`search: HTTP ${r.status} ${text.slice(0, 200)}`);
    const data = text.trim().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).pop() ?? "{}";
    return JSON.parse(data);
  };
  await call({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "keel", version: "1" } } });
  await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal }).catch(() => {});
  const r = await call({ id: 2, method: "tools/call", params: { name: "web_search_exa", arguments: { query, numResults: count } } });
  if (r.error) throw new Error(`search: ${r.error.message}`);
  return (r.result?.content ?? []).map((c: any) => c.text ?? "").join("\n").trim() || "No results.";
}

// `whole`: the page uncut (for the reader), else long pages are spilled.
// `budget` (with `whole`): the characters the job this page is fetched for may
// still keep, shared by its fetches. A body that comes back as it is (plain
// text, raw extraction, a PDF's text) is read only while the budget lasts and
// takes from it as it streams: `took` says how much. A page of markup takes
// nothing while it is read (its text is a fraction of it, so it is read
// against a bound of its own), and neither does a page the fetch CLI returns:
// the caller charges the page it gets. `cut`: the body was longer than what
// was read.
export type FetchOpts = { method?: string; body?: string; headers?: Record<string, string>; extract?: string; spillDir: string; whole?: boolean; budget?: { left: number } };
// `images`: an image the page is, to show the model beside the text that names its file.
// `files`: the file the page was saved as, for the transcript's list of files.
export type Fetched = { text: string; error?: boolean; cut?: boolean; took?: number; images?: ImageBlock[]; files?: SavedFile[] };

// The most markup read for one page, with a budget or without: the fetch CLI's
// own hard cap for a response (10 MB), which the built-in path stands in for.
export const MARKUP_MAX = 10 * 1024 * 1024;

// A body as text. Each chunk takes from the budget as it comes (MARKUP_MAX
// when none is given) and the reading stops when it is spent, so a long body
// is never held whole.
async function bodyText(body: ReadableStream<Uint8Array> | null | undefined, pool: { left: number } = { left: MARKUP_MAX }): Promise<{ text: string; taken: number; cut: boolean }> {
  if (!body) return { text: "", taken: 0, cut: false };
  const dec = new TextDecoder();
  let text = "", taken = 0;
  for await (const c of chunks(body)) {
    const t = dec.decode(c, { stream: true });
    const n = Math.min(t.length, Math.max(0, pool.left));
    pool.left -= n;
    taken += n;
    text += n < t.length ? t.slice(0, n) : t;
    if (n < t.length) return { text, taken, cut: true };
  }
  return { text, taken, cut: false };
}

// (A host the web tools do not reach: src/core/hosts.ts. Web fetch, the http
// wait and the daemon's own git fetches share it.)
export { privateHost };

// The redirects followed for one page, on the same host.
const HOPS_MAX = 10;

// `hops`: the redirects that led here.
export async function webFetch(url: string, o: FetchOpts, signal?: AbortSignal, hops = 0): Promise<Fetched> {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return { text: `Not a URL: ${url}`, error: true }; }
  if (u.protocol === "http:") u.protocol = "https:";
  if (u.protocol !== "https:") return { text: `Only http(s) URLs can be fetched. Read local files with the file tool.`, error: true };
  if (privateHost(u.hostname)) {
    // (Refused before anything left: a row that says it was asked for.)
    noteOutward({ via: "web fetch", host: u.hostname, port: Number(u.port) || 443, bytes: 0, outcome: "refused", why: "a local or private address" });
    return { text: `${u.hostname} is a local or private address; reach local servers with curl in the shell.`, error: true };
  }
  // The fetch program resolves and connects by itself, and through a proxy it sends the name in CONNECT, so the
  // proxy resolves it again after any check made here: with a proxy in the way the built-in path fetches, to an
  // address it vetted (src/tools/pinned.ts).
  const bin = viaProxy(u) ? undefined : findBin("harness-webfetch-cli", "KEEL_WEBFETCH_BIN");
  if (bin) {
    const params: any = { url: u.href, extract: o.extract ?? "markdown" };
    if (o.method) params.method = o.method;
    if (o.body) params.body = o.body;
    if (o.headers) params.headers = o.headers;
    const r = await rpc(bin, "webfetch", params, { unsafe_allow_fetch_without_hook: true, spill_dir: keptFolder(o.spillDir, "web") }, signal);
    // The helper program connects by itself: the ledger's row is the address it was given, and where it ended when that is another host.
    const end = endpointOf(u.href)!;
    noteOutward({ via: "fetch helper", host: end.host, port: end.port, bytes: requestBytes({ method: o.method, url: u.href, headers: o.headers, body: o.body }), outcome: r.kind === "error" && !r.meta?.status ? "failed" : "sent", ...(typeof r.meta?.status === "number" ? { status: r.meta.status } : {}) });
    const last = typeof r.meta?.final_url === "string" ? endpointOf(r.meta.final_url) : null;
    if (last && last.host !== end.host) noteOutward({ via: "fetch helper (redirected)", host: last.host, port: last.port, bytes: null });
    // The program reads pages, not files: what it refuses by type is read here, by its type and bytes.
    // Only a read: a request that sends something or changes something is not made a second time by another path.
    if (r.kind === "error" && r.error?.code === "UNSUPPORTED_CONTENT_TYPE" && /^(GET|HEAD)$/i.test(o.method ?? "GET") && !o.body) return plainFetch(u, o, signal, true, hops);
    if (r.kind === "error") return { text: String(r.error?.message ?? JSON.stringify(r.error)), error: true };
    // The page itself, without the request echo: the model knows the URL. A
    // page with an error status comes as the echo and the raw markup: it gets
    // its status first and its text, as the built-in fetch gives it.
    const status = r.kind !== "ok" && typeof r.meta?.status === "number" ? r.meta.status : undefined;
    const raw = typeof r.body_raw === "string" ? r.body_raw : undefined;
    const body = typeof r.body_markdown === "string" && o.extract !== "raw" ? r.body_markdown
      : status !== undefined && raw !== undefined ? `HTTP ${status}\n\n${/html/.test(String(r.meta?.content_type ?? "")) && o.extract !== "raw" ? htmlToText(raw) : raw}`
      : String(r.output ?? "");
    const final = r.meta?.final_url && r.meta.final_url !== u.href ? `Final URL: ${r.meta.final_url}\n\n` : "";
    return { text: o.whole ? final + body : await spill(final + body, o.spillDir, "webfetch"), error: r.kind !== "ok" };
  }
  return plainFetch(u, o, signal, false, hops);
}

// What is asked of the address a redirect names, as a browser asks it: a 303, and a 301 or 302 that answers a
// POST, say where to read the outcome, so what was sent is not sent again. A 307 or 308 wants the same request.
function afterRedirect(status: number, o: FetchOpts): FetchOpts {
  const method = (o.method ?? "GET").toUpperCase();
  if (!(status === 303 ? method !== "HEAD" : status < 303 && method === "POST")) return o;
  const headers = o.headers && Object.fromEntries(Object.entries(o.headers).filter(([k]) => !/^content-/i.test(k)));
  return { ...o, method: "GET", body: undefined, headers };
}

// The built-in fetch of a page webFetch has let through. The name is resolved
// here and the request goes to an address that is on the public internet
// (src/tools/pinned.ts), at every hop. `refused`: the fetch program refused
// the page by its type, so this is the second request for it.
export async function plainFetch(u: URL, o: FetchOpts, signal?: AbortSignal, refused = false, hops = 0): Promise<Fetched> {
  // A request ends by time also when the caller can stop it.
  const late = AbortSignal.timeout(60_000);
  signal = signal ? AbortSignal.any([signal, late]) : late;
  const got = await vettedFetch(u, {
    method: o.method ?? "GET", body: o.body, redirect: "manual", signal,
    headers: { "user-agent": "Keel (coding agent)", accept: "text/markdown, text/html;q=0.9, */*;q=0.5", ...o.headers },
  });
  if ("refused" in got) return { text: got.refused, error: true };
  const res = got.res;
  // (A 300 or a 304, or no location: nowhere to go on to, so the answer is what came.)
  const location = [301, 302, 303, 307, 308].includes(res.status) ? res.headers.get("location") : null;
  if (location) {
    const to = new URL(location, u).href;
    if (new URL(to).host !== u.host) {
      void res.body?.cancel().catch(() => {});
      return { text: refused
        ? `${u.href} is a file the fetch program does not read, and it is served after a redirect to another host: ${to}\nFetch that address in a call of its own to read or save the file.`
        : `${u.href} redirects to another host: ${to}\nFetch that URL in a call of its own if it is needed.` };
    }
    void res.body?.cancel().catch(() => {});
    if (hops >= HOPS_MAX) return { text: `Too many redirects: ${HOPS_MAX} were followed, and the last page redirects again to ${to}`, error: true };
    // Where it ended is said, as the fetch CLI says it: the page there is the page fetched.
    const r = await webFetch(to, afterRedirect(res.status, o), signal, hops + 1);
    return /^Final URL: /.test(r.text) ? r : { ...r, text: `Final URL: ${to}\n\n${r.text}` };
  }
  const type = res.headers.get("content-type") ?? "";
  const { head, rest } = await peek(res.body);
  const { kind, mime } = bodyKind(type, head);
  if (kind !== "text") return fileFetch(u, rest, kind, mime, o, res.ok, signal);
  const markup = /html/.test(type) && o.extract !== "raw";
  const pool = o.whole ? o.budget : undefined;
  const raw = await bodyText(rest, markup ? { left: MARKUP_MAX } : pool);
  const page = `HTTP ${res.status}\n\n${markup ? htmlToText(raw.text, raw.cut) : raw.text}${raw.cut && !pool ? `\n\n[The page has more than ${sizeWords(MARKUP_MAX)} of ${markup ? "markup" : "text"}; the rest was not read.]` : ""}`;
  if (!o.whole) return { text: await spill(page, o.spillDir, "webfetch"), error: !res.ok };
  return { text: page, error: !res.ok, ...(raw.cut ? { cut: true } : {}), ...(pool && !markup ? { took: raw.taken } : {}) };
}

// The first bytes of a body, and the body again from its start: what it is is
// decided from them before anything is read as text.
async function peek(body: ReadableStream<Uint8Array> | null): Promise<{ head: Uint8Array; rest: ReadableStream<Uint8Array> | null }> {
  if (!body) return { head: new Uint8Array(0), rest: null };
  const it = chunks(body);
  const held: Uint8Array[] = [];
  let n = 0, done = false;
  while (n < 512 && !done) {
    const x = await it.next();
    if (x.done) done = true; else { held.push(x.value); n += x.value.length; }
  }
  const head = Buffer.concat(held);
  let first = true;
  return {
    head: head.subarray(0, 512),
    rest: new ReadableStream<Uint8Array>({
      async pull(c) {
        if (first) { first = false; if (head.length) { c.enqueue(head); return; } }
        if (done) return c.close();
        const x = await it.next();
        if (x.done) c.close(); else c.enqueue(x.value);
      },
      cancel: async () => { await it.return(); },
    }),
  };
}

// A page that is a file: a PDF is saved and read for its text, an image is
// saved and shown, any other binary is saved and named in one line (its type
// and size), never dumped as text. A file larger than the fetch program's own
// cap is not read.
async function fileFetch(u: URL, body: ReadableStream<Uint8Array> | null, kind: Exclude<BodyKind, "text">, mime: string, o: FetchOpts, ok: boolean, signal?: AbortSignal): Promise<Fetched> {
  const parts: Uint8Array[] = [];
  let size = 0;
  if (body) for await (const c of chunks(body)) {
    size += c.length;
    if (size > MARKUP_MAX) return { text: `[${plain(mime)}, larger than ${sizeWords(MARKUP_MAX)}, not saved; download it with curl in the shell]`, error: !ok };
    parts.push(c);
  }
  signal?.throwIfAborted();
  const bytes = Buffer.concat(parts);
  let name = "";
  try { name = decodeURIComponent(u.pathname.split("/").pop() ?? ""); } catch {}
  const words = (file: { path: string }) => `${plain(mime)}, ${sizeWords(bytes.byteLength)}, saved to ${file.path}`;
  let file;
  try { file = await saveBlob(o.spillDir, "webfetch", bytes, mime, name || u.hostname); } catch (e) {
    return { text: `[${plain(mime)}, ${sizeWords(bytes.byteLength)}, not saved (${String((e as Error).message ?? e).slice(0, 100)})]`, error: true };
  }
  if (kind === "pdf") return { ...(await pdfText(file.path, bytes.byteLength, o)), files: [file] };
  const text = `[${words(file)}]`;
  const status = ok ? {} : { error: true };
  if (kind === "binary") return { text, ...status, files: [file] };
  return { text, ...status, files: [file], images: [{ type: "image", media_type: mime, data: bytes.toString("base64"), path: file.path }] };
}

// A saved PDF read for its text.
async function pdfText(path: string, size: number, o: FetchOpts): Promise<Fetched> {
  if (!Bun.which("pdftotext")) return { text: `[application/pdf, ${sizeWords(size)}, saved to ${path}; its text is not read here (pdftotext is not installed)]` };
  const p = Bun.spawn(["pdftotext", "-layout", "-enc", "UTF-8", path, "-"], { stdout: "pipe", stderr: "ignore" });
  const pool = o.whole ? o.budget : undefined;
  const text = await bodyText(p.stdout, pool);
  if (text.cut) p.kill();
  const page = `PDF saved to ${path}\n\n${text.text}${text.cut && !pool ? `\n\n[The PDF has more than ${sizeWords(MARKUP_MAX)} of text; the rest was not read.]` : ""}`;
  if (!o.whole) return { text: await spill(page, o.spillDir, "webfetch-pdf") };
  return { text: page, ...(text.cut ? { cut: true } : {}), ...(pool ? { took: text.taken } : {}) };
}

// A page fetched for a request (the prompt of WebFetch and web_fetch): a long
// page goes to the session's reader model, which answers the request from it;
// the page is saved whole for a Read when the answer is not enough. A short
// page, a failed fetch, or readers that give no answer return the page as
// before. An answer from the parts that were read is kept when a part went
// unread: the note under it names that part and where the whole page is.
// `fetch`: what gets the page (a test gives its own).
export async function fetchFor(url: string, prompt: string, ctx: Pick<ToolContext, "spillDir" | "signal" | "read">, fetch: typeof webFetch = webFetch): Promise<{ text: string; error?: boolean; images?: ImageBlock[]; files?: SavedFile[] }> {
  const ask = prompt.trim();
  if (!ask || !ctx.read) return fetch(url, { spillDir: ctx.spillDir }, ctx.signal);
  const r = await fetch(url, { spillDir: ctx.spillDir, whole: true }, ctx.signal);
  if (r.error || r.text.length <= READ_WHOLE_CHARS) return { ...r, text: await spill(r.text, ctx.spillDir, "webfetch") };
  const path = join(keptFolder(ctx.spillDir, "web"), `${Date.now()}-${Bun.hash(url).toString(36)}.md`);
  await savePlain(path, r.text);
  try {
    const a = await ctx.read(url, r.text, ask);
    // Findings no reader could compile come back as they are, spilled when long.
    const how = a.compiled === false ? " in parts; their findings could not be compiled into one answer and follow as they are" : "";
    // A compiled answer comes back whole; only uncompiled findings can be long enough to spill.
    const unread = a.unread?.length ? ` Not read, so not covered by this answer:\n- ${a.unread.join("\n- ")}\n` : "";
    return { text: `${a.compiled === false ? await spill(a.text, ctx.spillDir, "webfetch-findings") : a.text}\n\n[${a.model} read ${unread ? "part of " : ""}the page (${r.text.length} chars) for this request${how}.${unread} The whole page is saved to ${path}; Read or Grep it ${unread ? "for what was not read, or " : ""}when this does not answer.]`, ...(r.files ? { files: r.files } : {}) };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    return { text: `[No reader could read the page for this request (${String((e as Error).message ?? e).slice(0, 300)}); the page follows as it is.]\n\n${await spill(r.text, ctx.spillDir, "webfetch")}`, ...(r.files ? { files: r.files } : {}) };
  }
}

// A plain reading of an HTML page for when the extractor is not installed.
// `cut`: the body stopped before its end, so an open script or tag at the tail is not text.
// It runs on the daemon's loop over a page anyone wrote, so it goes over the markup once: a search that could start
// again at every `<` and find nothing (a `>`, a closing tag) is remembered, and no pattern tries a run of the page
// from each place in it.
const BLOCK = /<(script|style|noscript|svg|head)\b/iy;
const LINK = /<a [^>]*href="([^"]+)"[^>]*>/iy;
const BREAK = /^<(?:br|\/p|\/div|\/tr|\/h[1-6]|\/li|\/pre)/i;
export function htmlToText(html: string, cut = false): string {
  const out: string[] = [];
  const ends = new Map<string, number>(); // where each block next ends, -1 for nowhere
  const endOf = (name: string, from: number) => {
    let end = ends.get(name);
    if (end === undefined || (end >= 0 && end <= from)) {
      const close = new RegExp(`</${name}>`, "gi");
      close.lastIndex = from;
      ends.set(name, (end = close.test(html) ? close.lastIndex : -1));
    }
    return end;
  };
  const sticky = (re: RegExp, at: number) => { re.lastIndex = at; return re.exec(html); };
  let link: { at: number; href: string } | undefined;
  let from = 0, gt = -1; // the start of the text not yet kept, the next `>`
  for (let lt = html.indexOf("<"); lt >= 0; ) {
    const block = sticky(BLOCK, lt)?.[1]!.toLowerCase();
    const over = block ? endOf(block, lt) : -1;
    if (gt < lt) gt = html.indexOf(">", lt);
    if (over < 0 && ((cut && block && block !== "head") || gt < 0)) {
      if (cut) html = html.slice(0, lt);
      break;
    }
    let end = over, as = "";
    if (over < 0) {
      // (A `<` that opens no tag is text.)
      if (!/[a-z/!?]/i.test(html[lt + 1]!)) { lt = html.indexOf("<", lt + 1); continue; }
      const href = link ? null : sticky(LINK, lt);
      end = href ? LINK.lastIndex : gt + 1;
      const tag = html.slice(lt, Math.min(end, lt + 5)), h = /^<h([1-6])/i.exec(tag);
      if (href) { out.push(html.slice(from, lt)); from = lt; link = { at: out.length, href: href[1]! }; as = "["; }
      else if (link && end - lt === 4 && /^<\/a>$/i.test(tag)) { as = `](${link.href})`; link = undefined; }
      else as = h ? `\n\n${"#".repeat(Number(h[1]))} ` : /^<li/i.test(tag) ? "\n- " : BREAK.test(tag) ? "\n" : "";
    }
    if (from < lt) out.push(html.slice(from, lt));
    out.push(as);
    from = end;
    lt = html.indexOf("<", end);
  }
  out.push(html.slice(from));
  if (link) out[link.at] = ""; // never closed: its text alone
  return out.join("")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+(\n?)/g, (run, end) => end || run)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The same two tools in the deferred catalog, for families whose own set has
// no web tool (search_tools finds them, mcp_call runs them).
export const webSearchTool: CatalogTool = {
  server: "web", name: "websearch", qualified: "web__websearch", readOnly: true, web: { search: true },
  description: "Search the public web; returns ranked results with title, url and snippet. Read one with web__webfetch.",
  input_schema: { type: "object", properties: { query: { type: "string" }, count: { type: "integer" }, time_range: { type: "string", enum: ["all", "day", "week", "month", "year"] } }, required: ["query"] },
  run: async (i, ctx) => { const r = await webSearch(String(i.query ?? ""), { count: i.count, time_range: i.time_range }, ctx.signal); return { content: r.text, is_error: r.error }; },
};
// What a web__webfetch request sends besides its address.
function requestOf(i: any) {
  const method = typeof i?.method === "string" && i.method.trim() ? i.method.trim() : "GET";
  const headers = i?.headers && typeof i.headers === "object" && Object.keys(i.headers).length ? i.headers : undefined;
  const body = typeof i?.body === "string" && i.body ? i.body : undefined;
  return { method, headers, body };
}
// A plain GET or HEAD with no header and no body: it reads a page anyone can read.
const plainGet = (i: any) => { const r = requestOf(i); return /^(GET|HEAD)$/i.test(r.method) && !r.headers && !r.body; };
// A fetch's result as a tool output: its text, and the image it is when the page is one.
export const fetched = (r: { text: string; error?: boolean; images?: ImageBlock[]; files?: SavedFile[] }) =>
  ({ content: r.images?.length ? [{ type: "text" as const, text: r.text }, ...r.images] : r.text, is_error: r.error, ...(r.files?.length ? { shown: { files: r.files } } : {}) });
export const webFetchTool: CatalogTool = {
  server: "web", name: "webfetch", qualified: "web__webfetch", readOnly: true, web: { fetches: (i) => [String(i?.url ?? "")], links: true, public: (i, own) => plainGet(i) && !own(String(i?.url ?? "")) },
  description: "Fetch an http(s) URL and return it as markdown (PDFs as text, an image shown, any other file saved and named); long pages are saved to a file.",
  input_schema: { type: "object", properties: { url: { type: "string" }, method: { type: "string" }, body: { type: "string" }, headers: { type: "object" }, extract: { type: "string", enum: ["markdown", "raw", "both"] } }, required: ["url"] },
  // A request with a body, headers of its own or a method other than GET or HEAD sends what it carries to any
  // address, one the session has seen too; a plain one is a read of its page (src/safety/addresses.ts).
  judge: async (i) => {
    const url = String(i?.url ?? "");
    const { method, headers, body } = requestOf(i);
    if (!plainGet(i)) return { kind: "send", to: [url], shown: sendShown([url], { method, headers, body }), carries: true };
    return { kind: "read", fetches: [url] };
  },
  run: async (i, ctx) => { const r = await webFetch(String(i.url ?? ""), { method: i.method, body: i.body, headers: i.headers, extract: i.extract, spillDir: ctx.spillDir }, ctx.signal); return fetched(r); },
};
registerCatalog({ name: "web", except: ["claude", "gemini"], tools: async () => [webSearchTool, webFetchTool] });
