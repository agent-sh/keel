// The message box's side of a session's server draft: files attached in the
// page are kept there until sent (so a reload or a session switch keeps them),
// and text or images put in from outside are taken into the box once.
import type { Draft, DraftFile } from "../../../src/core/session-draft.ts";
import { apiPath } from "./fleet-ids.ts";
import { fileAttachment, type Attachment } from "./images.ts";
import { api, reportError, says } from "./store.ts";

export type { Draft, DraftFile };

const base = (sid: string) => `/api/sessions/${sid}/draft`;

export const getDraft = (sid: string) => api<Draft>(base(sid));

// Detached Files and Preview windows share this session's pending text. Keep the original key
// so picks made before an update reach the composer too. File references join inline. Preview
// descriptions start on a new line. A leading space records an inline start for a pending batch.
const panelTextKey = (sid: string) => `keel.preview.picks.${sid}`;
export function appendDraftText(text: string, addition: string, inline = false) {
  const separated = inline ? /\s$/.test(text) : text.endsWith("\n");
  return text && !separated ? text + (inline ? " " : "\n") + addition : text + addition;
}

export async function keepPanelText(sid: string, text: string, inline = false) {
  const key = panelTextKey(sid);
  await navigator.locks.request(key, () => {
    const pending = localStorage.getItem(key);
    localStorage.setItem(key, pending ? appendDraftText(pending, text, inline) : (inline ? " " : "") + text);
  });
}

export function onPanelText(sid: string, append: (text: string, inline: boolean) => void) {
  const key = panelTextKey(sid);
  let live = true;
  const take = () => {
    if (!localStorage.getItem(key)) return;
    void navigator.locks.request(key, () => {
      const text = localStorage.getItem(key);
      if (!live || !text) return;
      const inline = text.startsWith(" ");
      append(inline ? text.slice(1) : text, inline);
      localStorage.removeItem(key);
    }).catch((e) => reportError(e, { at: "panel draft" }));
  };
  const changed = (e: StorageEvent) => { if (e.storageArea === localStorage && e.key === key && e.newValue) take(); };
  addEventListener("storage", changed);
  take();
  return () => { live = false; removeEventListener("storage", changed); };
}

// A file removed meanwhile (another window sent or dropped it) answers 404:
// that is no attachment, never its error text as one.
export async function fromServer(sid: string, f: DraftFile): Promise<Attachment | null> {
  if (f.file) return fileAttachment(f.file, f.id);
  const url = apiPath(`${base(sid)}/files/${f.id}`);
  const r = await fetch(url);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`draft image: HTTP ${r.status}`);
  const buf = await r.arrayBuffer();
  let s = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return { type: "image", media_type: f.mime as Attachment["media_type"], data: btoa(s), id: f.id, name: f.name, url, bytes: f.bytes };
}

// A drop can come from a remounted composer, before the original keep has
// finished. Let that write land first, so it cannot bring the image back.
const keeping = new Map<string, Promise<unknown>>();
// An image this page kept is the page's until a draft the daemon sends lists it. A draft made
// before the keep landed does not have it and may still reach the page after the keep was
// answered (a frame on the socket, which the answer does not wait for): it takes nothing from
// the box. A failed write stays in the current box until removed or sent.
const unlisted = new Set<string>();
const localOnly = new WeakSet<Attachment>();
export const isKeeping = (a: Attachment) => keeping.has(a.id) || unlisted.has(a.id) || localOnly.has(a);
export const draftListed = (ids: Iterable<string>) => { for (const id of ids) unlisted.delete(id); };
// How many keeps this page started and finished: a draft read that a keep started or finished
// under may be from before it, and is read again (keeps()).
let moved = 0;
export const keeps = () => moved;
export function keepDraftFile(sid: string, a: Attachment) {
  moved++;
  unlisted.add(a.id);
  const write = (a.file
    ? api(`${base(sid)}/files/${a.id}`, { method: "PUT", keepalive: true, body: JSON.stringify(a.file) })
    : api(base(sid), { method: "POST", body: JSON.stringify({ images: [{ id: a.id, name: a.name, mime: a.media_type, data: a.data }], origin: "page" }) }))
    .then(() => true, (e) => {
      unlisted.delete(a.id);
      localOnly.add(a);
      reportError(e, { at: "draft keep" });
      return false;
    }).finally(() => { moved++; keeping.delete(a.id); });
  keeping.set(a.id, write);
  return write;
}

export const dropDraftFile = async (sid: string, id: string) => {
  unlisted.delete(id);
  await keeping.get(id);
  // keepalive: a send's or a discard's release still lands when the page reloads right after.
  await api(`${base(sid)}/files/${id}`, { method: "DELETE", keepalive: true }).catch(() => {}); // a file that was never kept is fine
};

export const clearDraft = (sid: string) => api(base(sid), { method: "DELETE" }).catch((e) => reportError(e, { at: "draft clear" }));

// Text from outside was moved into the box: empty it on the server, only if
// it is still that write (a newer one stays for the next take).
export const textTaken = (sid: string, at: number) => api(base(sid), { method: "POST", body: JSON.stringify({ text: "", taken: at, origin: "page" }) }).catch((e) => reportError(e, { at: "draft take" }));

// The owner is typing here: a capture without a session comes to this one, and a step of the session's turn
// that would take his steer waits while he types the next (src/engine/steer-gather.ts: still for 3 s). So a
// key is said at most once a TYPED_MS, well inside those 3 s; only that a key went in, never the text.
const TYPED_MS = 1000;
const lastPing = new Map<string, number>();
export function typing(sid: string) {
  const now = Date.now();
  if (now - (lastPing.get(sid) ?? 0) < TYPED_MS) return;
  lastPing.set(sid, now);
  says(`/api/sessions/${sid}/presence`, { typed: true, page });
}

// Whether this page's box holds an unsent message (text or images), said when
// it changes and repeated while it holds one, so momentum waits instead of
// overtaking it. Only presence goes out, never the text.
// The daemon drops a claim not repeated for three beats (a page that closed
// without saying so); each page speaks for its own box only.
const DRAFT_BEAT_MS = 30_000;
const page = crypto.randomUUID();
const said = new Map<string, boolean>();
const post = (sid: string, draft: boolean) => says(`/api/sessions/${sid}/presence`, { draft, page });
export function draftHere(sid: string, present: boolean): () => void {
  if ((said.get(sid) ?? false) !== present) post(sid, present);
  said.set(sid, present);
  if (!present) return () => {};
  const t = setInterval(() => post(sid, true), DRAFT_BEAT_MS);
  return () => clearInterval(t);
}
// The page goes away or moves to another session: its box no longer counts.
export function draftGone(sid: string) {
  if (said.get(sid)) post(sid, false);
  said.delete(sid);
}

// The box's own text, where the end of the browser's process cannot take its last seconds. The
// box writes its text to localStorage at every key, but an engine puts that on disk some
// seconds later: a browser (or the desktop app's drawing program) that is killed in between
// comes back without what was typed last. The same text is kept here, a moment after the last
// key, in a write the engine must have on disk before it says done; the box reads it when
// localStorage holds nothing for it. A box that is emptied (a send) is taken out at once.
const KEPT_AFTER_MS = 300;
let kept: Promise<IDBDatabase> | null = null;
const store = () => (kept ??= new Promise<IDBDatabase>((res, rej) => {
  const r = indexedDB.open("keel-drafts", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("text");
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
}));
const pending = new Map<string, ReturnType<typeof setTimeout>>();
export function keepText(key: string, text: string) {
  if (typeof indexedDB === "undefined") return;
  clearTimeout(pending.get(key));
  const write = () => {
    pending.delete(key);
    store().then((db) => {
      const texts = db.transaction("text", "readwrite", { durability: "strict" }).objectStore("text");
      if (text) texts.put(text, key);
      else texts.delete(key);
    }).catch(() => {}); // a profile with no room or no database keeps what localStorage keeps
  };
  if (text) pending.set(key, setTimeout(write, KEPT_AFTER_MS));
  else write();
}
export function keptText(key: string): Promise<string> {
  if (typeof indexedDB === "undefined") return Promise.resolve("");
  return store().then((db) => new Promise<string>((res) => {
    const r = db.transaction("text").objectStore("text").get(key);
    r.onsuccess = () => res(typeof r.result === "string" ? r.result : "");
    r.onerror = () => res("");
  })).catch(() => "");
}
