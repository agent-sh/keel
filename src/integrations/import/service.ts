// Sessions of other harnesses on this machine: an index of what their stores
// hold (kept in keel-bun's database, refreshed from file sizes and times, so a
// store is walked once and a file is read again only when it changed), a
// preview, and an import that copies a session into a new keel-bun session.
// The source is only read; an import is linked to it, so the next import of
// the same source opens or updates that session instead of making another.
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../../core/store.ts";
import type { Session } from "../../core/types.ts";
import { claudeFiles, claudeFound, claudeRoot, readClaude } from "./claude.ts";
import { codexFiles, codexFound, codexHome, readCodex } from "./codex.ts";
import { keelDb, keelSessions, readKeel } from "./keel.ts";
import { agyHome, agySessions, readAgy } from "./agy.ts";
import { hermesDb, hermesPending, hermesSessions, readHermes } from "./hermes.ts";
import { opencodeDb, opencodePending, opencodeSessions, readOpencode } from "./opencode.ts";
import { geminiHome, geminiPending, geminiSessions, readGemini } from "./gemini.ts";
import { inDatabase, sourceMachine, itemsOf, lastHeld, settledPart, splitHeld, storedData, type Found, type Harness, type ImportedEvent, type Read } from "./types.ts";
import { hasAttachmentsRoot, saveAttachment } from "../../engine/attachments.ts";
import { haystack, keyHash, kindsOf, offered, order, pageLimit, readCursor, select, wordsOf, writeCursor, type ListQuery } from "./offer.ts";
import * as perm from "../../server/routes/permissions.ts";
import { filesWithAll } from "./inside.ts";
import { MORE, moreOf } from "./more.ts";
import { contains } from "../../core/paths.ts";
import { ownerTexts } from "../../drive/sent.ts";

export const HARNESSES: { harness: Harness; label: string; store: () => string; resume?: string }[] = [
  { harness: "claude", label: "Claude Code", store: claudeRoot },
  { harness: "codex", label: "Codex", store: codexHome },
  { harness: "keel", label: "Keel (Rust)", store: keelDb },
  { harness: "agy", label: "Antigravity", store: agyHome },
  { harness: "hermes", label: "Hermes", store: hermesDb },
  { harness: "opencode", label: "OpenCode", store: opencodeDb },
  { harness: "gemini", label: "Gemini CLI", store: geminiHome },
  ...MORE.map((m) => ({ harness: m.harness, label: m.label, store: m.store })),
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS import_index (path TEXT PRIMARY KEY, harness TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, found TEXT);
CREATE INDEX IF NOT EXISTS import_index_h ON import_index(harness);
CREATE TABLE IF NOT EXISTS import_links (session_id TEXT PRIMARY KEY, harness TEXT NOT NULL, source_id TEXT NOT NULL, source_path TEXT NOT NULL, items INTEGER NOT NULL, source_size INTEGER NOT NULL, source_mtime INTEGER NOT NULL, imported_ms INTEGER NOT NULL, synced_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS import_links_src ON import_links(harness, source_id);
CREATE TABLE IF NOT EXISTS import_live (session_id TEXT PRIMARY KEY, drive_id TEXT NOT NULL, since_ms INTEGER NOT NULL);
`;

// The version of what the readers record for a file: a row an older reader
// wrote is read again, so a field added later (such as the model) fills in.
const READER_V = 2;

// What a listing filters, orders and counts by, kept beside each file's
// serialized row so a page is found in SQL and only its rows are decoded:
// the source's id, its kind and folder, the sort values, the text the search
// reads (lower case), whether another machine is offered it, and its key's
// hash (what a cursor sums). All of them come from the row by `columns`.
const COLUMNS = ["sid TEXT", "kind TEXT", "cwd TEXT", "title TEXT", "updated_ms REAL", "size_bytes REAL", "hay TEXT", "offered INTEGER", "kh INTEGER"] as const;
const columns = (f: Found | null): (string | number | null)[] =>
  f ? [f.id, f.kind, f.cwd ?? null, f.title, f.updated_ms, f.size_bytes, haystack(f), offered(f) ? 1 : 0, keyHash(f)] : [null, null, null, null, null, null, null, null, null];
const isIndexed = (h?: Harness): h is "claude" | "codex" => h === "claude" || h === "codex";

// A row of the index whose source a Keel session on this machine holds a copy of (one that moved back there
// does not: src/server/routes/continue.ts).
const COPIED = "NOT EXISTS (SELECT 1 FROM import_links l WHERE l.harness = import_index.harness AND l.source_id = import_index.sid AND l.source_path NOT GLOB 'm????????:/*' AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = l.session_id AND json_extract(s.settings, '$.moved') IS NULL))";

// A row of the index as a listing orders it, before it is decoded.
type IndexKey = { rowid: number; path: string; harness: Harness; id: string; updated_ms: number; size_bytes: number; title: string };

export type Link = { session_id: string; harness: Harness; source_id: string; source_path: string; items: number; source_size: number; source_mtime: number; imported_ms: number; synced_ms: number; digest: string | null; owner: number; through: number | null; last: string | null };

export { sourceMachine };

// A prompt's file a reader carries with its bytes (`data`, base64) is stored
// as Keel stores an attached file, once by its content, and the prompt keeps
// the reference (src/engine/attachments.ts). A file stored for a copy that is
// then undone stays: another prompt may hold the same bytes.
export function filesStored(data: any): any {
  const files = data?.images;
  if (!Array.isArray(files) || !files.some((f: any) => f?.type === "attachment" && typeof f.data === "string")) return data;
  const images = files.flatMap((f: any) => {
    if (f?.type !== "attachment" || typeof f.data !== "string") return [f];
    if (!hasAttachmentsRoot()) return [];
    return [saveAttachment(Buffer.from(f.data, "base64"), f.name, f.media_type)];
  });
  return { ...data, images: images.length ? images : undefined };
}

// What the copy holds of its source, so an update can tell the source went on
// (the same events, more after them) from a source that rewound or switched
// branch (earlier events changed), whose later events must not be appended.
export const digestOf = (events: { kind: string; data: any }[]) => String(Bun.hash(JSON.stringify(events.map((e) => [e.kind, e.data]))));

// An update or an open refused for a reason the owner can act on.
const refuse = (message: string) => Object.assign(new Error(message), { status: 409 });
export const WENT_ON = "the Keel session went on since it was copied, so it is not updated: open it, or make a new copy";

export type { ListQuery } from "./offer.ts";

// Whether a source is a file of the owner's own store on this machine that the importer reads: Claude Code's
// projects and Codex's sessions (archived too), by real path (a link out of the store is not in it). Not a file
// given by its path from anywhere else, another machine's, a session of a store kept in one database, or
// Antigravity's, whose stores do not record whether a person or a script (`agy -p`, an ACP client, Keel's own ACP
// provider included) entered a prompt. Only such a source's typed prompts keep their mark (see copy).
const realOf = (p: string) => { try { return realpathSync(p); } catch { return null; } };
export function ownStore(f: Pick<Found, "harness" | "path">): boolean {
  const roots = f.harness === "claude" ? [claudeRoot()]
    : f.harness === "codex" ? [join(codexHome(), "sessions"), join(codexHome(), "archived_sessions")]
    : [];
  const file = roots.length ? realOf(f.path) : null;
  return !!file && roots.some((r) => { const root = realOf(r); return !!root && contains(root, file); });
}

const sourceStat = (f: Found) => {
  const db = inDatabase(f.harness);
  const path = db ? f.path.split("#")[0]! : f.path;
  try {
    const s = statSync(path);
    // What a database does not hold yet is in its write-ahead log (an empty one is only a reader's).
    const w = db ? statSync(`${path}-wal`, { throwIfNoEntry: false }) : undefined;
    return { size: s.size + (w?.size ?? 0), mtime: Math.round(Math.max(s.mtimeMs, w?.size ? w.mtimeMs : 0)) };
  } catch { return null; }
};

// The last seq of a copy made before its link kept one, found once: a copy is a run of events at the session's start
// (an update is refused once a turn was taken here, so only Keel's notes come between its parts), and an event of it
// is one dated no later than the link's synced_ms, one dated after the moment this runs (no event written here is
// dated after it), or the copy's own note. An event the source dated between the two at the end of the copy's last
// part reads as the session's own: only a copy made before the copy dated no event later than its synced_ms.
function throughOfOld(store: Store) {
  const now = Date.now();
  const old = store.db.query<{ session_id: string; synced_ms: number }, []>("SELECT session_id, synced_ms FROM import_links WHERE through IS NULL").all();
  const last = store.db.query<{ n: number | null }, [string, number, number]>("SELECT MAX(seq) AS n FROM events WHERE session_id = ? AND (ts <= ? OR ts > ? OR (kind = 'note' AND json_extract(data, '$.imported') = 1))");
  const set = store.db.query("UPDATE import_links SET through = ? WHERE session_id = ?");
  for (const l of old) set.run(last.get(l.session_id, l.synced_ms, now)?.n ?? 0, l.session_id);
}

// A user event its reader marked typed (ImportedEvent): the mark is the reader's, never the data's.
const typedPrompt = (e: ImportedEvent) => e.kind === "user" && e.typed === true && typeof e.data?.text === "string" && !e.data.kind && !e.data.origin;

const REFRESH_MS = 30_000;

let shared: Imports | undefined;
// One per daemon: the import routes and the take-over share the index and the links.
export const sharedImports = (store: Store) => (shared ??= new Imports(store));

// A model id without its provider and region prefixes: bedrock:global.anthropic.claude-x-5 -> claude-x-5.
const bare = (id: string) => id.replace(/^[\w-]+:/, "").replace(/^(us|eu|apac|global)\./, "").replace(/^(anthropic|openai|google|meta|mistral)\./, "");

// The source's model when a provider lists it, else the owner's default.
export async function modelFor(providers: { models(): Promise<any[]>; defaultModel(): Promise<string | undefined | null> }, f: Found): Promise<string | undefined> {
  const listed = await providers.models().catch(() => []);
  const want = f.model && bare(f.model);
  return (want && (listed as any[]).find((m) => m.id === f.model || bare(m.id) === want)?.id) || (await providers.defaultModel()) || undefined;
}

export class Imports {
  private building: Promise<void> | null = null;
  private builtAt = 0;
  private keelCache: { at: number; rows: Found[] } | null = null;
  private agyCache: { at: number; rows: Found[] } | null = null;
  private hermesCache: { at: number; rows: Found[] } | null = null;
  private opencodeCache: { at: number; rows: Found[] } | null = null;
  private geminiCache: { at: number; rows: Found[] } | null = null;
  private moreCache = new Map<string, { at: number; rows: Found[] }>();
  complete = false;
  // Set by the daemon (routes/imports.ts): a session this index just made from another harness's.
  created?: (sessionId: string) => void;
  // Told when a source of this machine is copied into a new Keel session (src/integrations/outside/service.ts
  // drops the session it showed of that source). A listener is held by its key: a module made again replaces its own.
  private copyListeners = new Map<string, (harness: Harness, sourceId: string) => void>();
  onCopy(key: string, fn: (harness: Harness, sourceId: string) => void) { this.copyListeners.set(key, fn); }
  // How many serialized rows of the index were decoded: a page costs its rows, a lookup one.
  decodes = 0;

  constructor(private store: Store) {
    store.migrate(SCHEMA);
    if (!store.columnExists("import_links", "digest")) store.db.exec("ALTER TABLE import_links ADD COLUMN digest TEXT");
    // 1 when the owner made the copy (Imports.import `owner`); a catch-up of the copy goes by it.
    if (!store.columnExists("import_links", "owner")) store.db.exec("ALTER TABLE import_links ADD COLUMN owner INTEGER NOT NULL DEFAULT 0");
    // The last seq the copy wrote: every event up to it is the import's, whatever its date (src/safety/imported.ts).
    if (!store.columnExists("import_links", "through")) store.db.exec("ALTER TABLE import_links ADD COLUMN through INTEGER");
    throughOfOld(store);
    // What the copy's last event held (lastHeld): a source copied while it wrote a reply may add to it.
    if (!store.columnExists("import_links", "last")) store.db.exec("ALTER TABLE import_links ADD COLUMN last TEXT");
    if (!store.columnExists("import_index", "v")) store.db.exec("ALTER TABLE import_index ADD COLUMN v INTEGER NOT NULL DEFAULT 0");
    for (const c of COLUMNS) if (!store.columnExists("import_index", c.split(" ")[0]!)) store.db.exec(`ALTER TABLE import_index ADD COLUMN ${c}`);
    store.db.exec("CREATE INDEX IF NOT EXISTS import_index_sid ON import_index(harness, sid)");
    // The order the list is read in most (newest first, ties by path): a page is the next rows of this index.
    store.db.exec("CREATE INDEX IF NOT EXISTS import_index_order ON import_index(updated_ms DESC, path, harness, sid)");
    // An index written before these columns: filled once from the rows it holds, no file is read again.
    // A row whose serialized form cannot be read is marked for the walk to read its file again.
    const old = store.db.query<{ path: string; found: string }, []>("SELECT path, found FROM import_index WHERE found IS NOT NULL AND kh IS NULL").all();
    if (old.length) {
      const set = store.db.query(`UPDATE import_index SET ${COLUMNS.map((c) => `${c.split(" ")[0]} = ?`).join(", ")} WHERE path = ?`);
      const again = store.db.query("UPDATE import_index SET found = NULL, v = 0 WHERE path = ?");
      store.db.transaction(() => {
        for (const r of old) {
          let cols: ReturnType<typeof columns> | undefined;
          try { const f = JSON.parse(r.found); if (f && typeof f === "object" && typeof f.id === "string" && typeof f.path === "string") cols = columns(f); } catch {}
          if (cols) set.run(...cols, r.path);
          else again.run(r.path);
        }
      })();
    }
  }

  private decode(found: string): Found {
    this.decodes++;
    return JSON.parse(found);
  }

  // Walk the file stores; read only new or changed files. Yields to the event
  // loop between files so the daemon keeps answering.
  refresh(): Promise<void> {
    if (this.building) return this.building;
    this.building = (async () => {
      const db = this.store.db;
      const known = new Map(db.query<{ path: string; size: number; mtime: number; v: number }, []>("SELECT path, size, mtime, v FROM import_index").all().map((r) => [r.path, r]));
      const seen = new Set<string>();
      let n = 0;
      let walked = 0;
      for (const [harness, files, found] of [["claude", claudeFiles(), claudeFound], ["codex", codexFiles(), codexFound]] as const) {
        for (const f of files) {
          // The walk alone (a stat per file) yields too, not only the reads.
          if (++walked % 1000 === 0) await new Promise((r) => setTimeout(r, 0));
          seen.add(f.path);
          const k = known.get(f.path);
          const mtime = Math.round(f.mtime);
          if (k && k.size === f.size && k.mtime === mtime && k.v === READER_V) continue;
          let row: Found | null = null;
          try { row = found(f.path, f.size, f.mtime); } catch {}
          this.record(f.path, harness, f.size, mtime, row);
          if (++n % 200 === 0) await new Promise((r) => setTimeout(r, 0));
        }
      }
      // Hermes's one database: its prompts read a slice at a time.
      for (let i = 0; i < 10_000; i++) {
        try { hermesSessions(undefined, 40); } catch { break; }
        if (!hermesPending) break;
        await new Promise((r) => setTimeout(r, 0));
      }
      this.hermesCache = null;
      // OpenCode's one database the same way.
      for (let i = 0; i < 10_000; i++) {
        try { opencodeSessions(undefined, 40); } catch { break; }
        if (!opencodePending) break;
        await new Promise((r) => setTimeout(r, 0));
      }
      this.opencodeCache = null;
      // Gemini CLI's files the same way: each read once, again only when it changed.
      for (let i = 0; i < 10_000; i++) {
        try { geminiSessions(undefined, 40); } catch { break; }
        if (!geminiPending) break;
        await new Promise((r) => setTimeout(r, 0));
      }
      this.geminiCache = null;
      // The stores that list themselves (more.ts) the same way: a slice of the reading at a time.
      for (const m of MORE) {
        for (let i = 0; i < 10_000; i++) {
          try { m.list(); } catch { break; }
          if (!m.pending?.()) break;
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      this.moreCache.clear();
      const gone = [...known.keys()].filter((p) => !seen.has(p));
      const del = db.query("DELETE FROM import_index WHERE path = ?");
      for (const p of gone) del.run(p);
      this.complete = true;
      this.builtAt = Date.now();
    })().finally(() => { this.building = null; });
    return this.building;
  }

  // Where the index stands, read without starting a walk: one runs now, a
  // whole one has finished since the index was last emptied, and when.
  status() {
    return { building: !!this.building, complete: this.complete, built_ms: this.builtAt || null };
  }

  // Empty the index and read every file again.
  rebuild(): Promise<void> {
    const emptied = () => { this.store.db.run("DELETE FROM import_index"); this.complete = false; this.builtAt = 0; };
    // A walk under way goes on writing rows: it ends first, then the index is emptied and walked.
    if (this.building) return this.building.then(() => this.rebuild());
    emptied();
    return this.refresh();
  }

  // One file's row of the index: what its reader found (null when it holds no
  // conversation), with the columns a listing reads.
  record(path: string, harness: "claude" | "codex", size: number, mtime: number, row: Found | null) {
    const names = COLUMNS.map((c) => c.split(" ")[0]!);
    this.store.db
      .query(`INSERT INTO import_index (path, harness, size, mtime, found, v, ${names.join(", ")}) VALUES (?, ?, ?, ?, ?, ${READER_V}, ${names.map(() => "?").join(", ")})
        ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, found = excluded.found, v = excluded.v, ${names.map((c) => `${c} = excluded.${c}`).join(", ")}`)
      .run(path, harness, size, mtime, row ? JSON.stringify(row) : null, ...columns(row));
  }

  // One file's row as it is now: a file that changed since the last walk (a
  // session still running) or a row an older reader wrote is read again, so an
  // import takes the model and prompts the file holds today.
  private current(path: string, harness: "claude" | "codex"): Found | undefined {
    let st;
    try { st = statSync(path); } catch { return undefined; }
    const mtime = Math.round(st.mtimeMs);
    const k = this.store.db.query<{ size: number; mtime: number; v: number; found: string | null }, [string]>("SELECT size, mtime, v, found FROM import_index WHERE path = ?").get(path);
    if (k && k.size === st.size && k.mtime === mtime && k.v === READER_V) return k.found ? this.decode(k.found) : undefined;
    let row: Found | null = null;
    try { row = (harness === "claude" ? claudeFound : codexFound)(path, st.size, st.mtimeMs); } catch {}
    this.record(path, harness, st.size, mtime, row);
    return row ?? undefined;
  }

  invalidate() {
    this.keelCache = null;
    this.agyCache = null;
    this.hermesCache = null;
    this.opencodeCache = null;
    this.geminiCache = null;
    this.moreCache.clear();
  }

  // Up to `ms` of a refresh before answering; the rest goes on in the background.
  // A listing within REFRESH_MS of the last walk (a search typed key by key)
  // reads the index as it is; `force` walks again.
  async fresh(ms = 1000, force = false) {
    if (!force && this.complete && Date.now() - this.builtAt < REFRESH_MS) return;
    // A walk already under way may have passed a folder before a file landed in
    // it: a forced look waits for that walk and walks again.
    const r = force && this.building ? this.building.then(() => this.refresh()) : this.refresh();
    await Promise.race([r, new Promise((res) => setTimeout(res, ms))]);
  }

  private keel(): Found[] {
    if (this.keelCache && Date.now() - this.keelCache.at < 5000) return this.keelCache.rows;
    let rows: Found[] = [];
    try { rows = keelSessions(); } catch {}
    this.keelCache = { at: Date.now(), rows };
    return rows;
  }

  // Antigravity lists its conversations in its own databases: read like the
  // Rust Keel's, cached for a few seconds.
  private agy(): Found[] {
    if (this.agyCache && Date.now() - this.agyCache.at < 5000) return this.agyCache.rows;
    let rows: Found[] = [];
    try { rows = agySessions(); } catch {}
    this.agyCache = { at: Date.now(), rows };
    return rows;
  }

  // Hermes keeps every session in one database: read like the Rust Keel's.
  private hermes(): Found[] {
    if (this.hermesCache && Date.now() - this.hermesCache.at < 5000) return this.hermesCache.rows;
    let rows: Found[] = [];
    try { rows = hermesSessions(undefined, 50); } catch {}
    this.hermesCache = { at: Date.now(), rows };
    return rows;
  }

  // OpenCode keeps every session in one database too: its prompts are two indexed reads a session.
  private opencode(): Found[] {
    if (this.opencodeCache && Date.now() - this.opencodeCache.at < 5000) return this.opencodeCache.rows;
    let rows: Found[] = [];
    try { rows = opencodeSessions(undefined, 50); } catch {}
    this.opencodeCache = { at: Date.now(), rows };
    return rows;
  }

  // Gemini CLI keeps a file a session: the newest are listed from their heads and tails, a file read again only
  // when it changed, a slice of the reading at a time (the walk above reads the rest off the request).
  private gemini(): Found[] {
    if (this.geminiCache && Date.now() - this.geminiCache.at < 5000) return this.geminiCache.rows;
    let rows: Found[] = [];
    try { rows = geminiSessions(undefined, 50); } catch {}
    this.geminiCache = { at: Date.now(), rows };
    return rows;
  }

  // The other harnesses' stores (more.ts), each cached for a few seconds.
  private more(harness?: Harness): Found[] {
    const out: Found[] = [];
    for (const m of MORE) {
      if (harness && harness !== m.harness) continue;
      let c = this.moreCache.get(m.harness);
      if (!c || Date.now() - c.at >= 5000) {
        let rows: Found[] = [];
        try { rows = m.list(); } catch {}
        this.moreCache.set(m.harness, (c = { at: Date.now(), rows }));
      }
      out.push(...c.rows);
    }
    return out;
  }

  // The sessions of the stores that list themselves (the Rust Keel, Antigravity, Hermes, OpenCode, Gemini CLI and more.ts): few, read whole.
  private side(harness?: Harness): Found[] {
    const out: Found[] = [];
    if (!harness || harness === "keel") out.push(...this.keel());
    if (!harness || harness === "agy") out.push(...this.agy());
    if (!harness || harness === "hermes") out.push(...this.hermes());
    if (!harness || harness === "opencode") out.push(...this.opencode());
    if (!harness || harness === "gemini") out.push(...this.gemini());
    out.push(...this.more(harness));
    return out;
  }

  // Every session, the whole index decoded: for a caller that needs them all
  // (a port of a store). A listing and a lookup read the index's columns instead.
  all(harness?: Harness): Found[] {
    const out: Found[] = [];
    if (!harness || isIndexed(harness)) {
      const rows = harness
        ? this.store.db.query<{ found: string }, [string]>("SELECT found FROM import_index WHERE found IS NOT NULL AND harness = ?").all(harness)
        : this.store.db.query<{ found: string }, []>("SELECT found FROM import_index WHERE found IS NOT NULL").all();
      for (const r of rows) out.push(this.decode(r.found));
    }
    out.push(...this.side(harness));
    return out;
  }

  harnesses() {
    const counted = new Map(this.store.db.query<{ harness: string; total: number; interactive: number }, []>("SELECT harness, COUNT(*) AS total, COALESCE(SUM(kind = 'interactive'), 0) AS interactive FROM import_index WHERE found IS NOT NULL GROUP BY harness").all().map((r) => [r.harness, r]));
    const side = this.side();
    return HARNESSES.map((h) => {
      const mine = side.filter((f) => f.harness === h.harness);
      const store = h.store();
      return {
        harness: h.harness, label: h.label, store, installed: existsSync(store),
        total: (counted.get(h.harness)?.total ?? 0) + mine.length, interactive: (counted.get(h.harness)?.interactive ?? 0) + mine.filter((f) => f.kind === "interactive").length,
      };
    });
  }

  // One page of the list. `offered`: only what this machine gives another
  // one (never a transcript under a credentials folder or name), left out
  // before the rows are counted and cut into pages.
  // The same rows, order, total and cursors as `page` of offer.ts over every
  // session, found without decoding the index: its columns filter, order and
  // count in SQL, the few sessions of the other stores are merged in by the
  // same order, and only the rows of the page are decoded.
  // `insideRows`: the index's rows of the files of `inside` (what `inside()` gives with them).
  list(q: ListQuery & { offered?: boolean; insideRows?: readonly number[] }, max = 500) {
    const db = this.store.db;
    // A source with a copy in Keel is a mark on that copy, not a row of this list (`hideImported`).
    const scope = (q.offered ? "offered" : "") + (q.hideImported ? "|fresh" : "");
    const limit = pageLimit(q, max);
    const c = readCursor(q, scope);
    const sort = q.sort ?? "updated";
    const cmp = order(sort);
    const side = select((q.offered ? this.side(q.harness).filter(offered) : this.side(q.harness)).filter((f) => !q.hideImported || !this.importedAs(f)), q);
    const index = { complete: this.complete, building: !!this.building };

    const where = ["found IS NOT NULL"];
    const args: (string | number)[] = [];
    if (q.harness) { where.push("harness = ?"); args.push(q.harness); }
    const kinds = kindsOf(q.show);
    if (kinds) { where.push("kind IN (SELECT value FROM json_each(?))"); args.push(JSON.stringify(kinds)); }
    if (q.cwd) { where.push("cwd = ?"); args.push(q.cwd); }
    const words = wordsOf(q.q);
    if (words.length) {
      // Every word in what the index keeps of the row, or the row's file among those a search inside found.
      const hay = words.map(() => "instr(hay, ?) > 0").join(" AND ");
      // (The rows found are named by rowid: a list of paths of every file of a word said everywhere is megabytes.)
      where.push(q.inside ? `((${hay}) OR rowid IN (SELECT value FROM json_each(?)))` : `(${hay})`);
      args.push(...words, ...(q.inside ? [JSON.stringify(q.insideRows ?? [])] : []));
    }
    if (q.offered) where.push("offered = 1");
    if (q.hideImported) where.push(COPIED);
    const W = where.join(" AND ");
    const KEY = "rowid, path, harness, sid AS id, updated_ms, size_bytes, title";
    const indexed = !q.harness || isIndexed(q.harness);

    // The keys of the page (and how many rows there are, and what lies at or
    // before the cursor), from the index's columns.
    let keys: IndexKey[] = [];
    let total = 0, before = 0, sum = 0, after = 0;
    if (indexed && sort === "title") {
      // A title orders by the locale's rules, which SQLite does not know: the
      // matching rows' keys are ordered here. Their serialized rows stay undecoded.
      const all = db.query<IndexKey & { kh: number }, any[]>(`SELECT ${KEY}, kh FROM import_index WHERE ${W}`).all(...args).sort(cmp);
      total = all.length;
      let at = 0;
      if (c) { let lo = 0, hi = all.length; while (lo < hi) { const mid = (lo + hi) >>> 1; if (cmp(all[mid]!, c.row) > 0) hi = mid; else lo = mid + 1; } at = lo; }
      for (let i = 0; i < at; i++) sum += all[i]!.kh;
      before = at;
      after = total - at;
      keys = all.slice(at, at + limit);
    } else if (indexed) {
      const col = sort === "size" ? "size_bytes" : "updated_ms";
      // After the cursor's row: a lower sort value, or the same one and a later path (then harness and id).
      const AFTER = `(${col} < ? OR (${col} = ? AND (path > ? OR (path = ? AND (harness > ? OR (harness = ? AND sid > ?))))))`;
      const v = c ? (sort === "size" ? c.row.size_bytes : c.row.updated_ms) : 0;
      const at = c ? [v, v, c.row.path, c.row.path, c.row.harness, c.row.harness, c.row.id] : [];
      // One pass counts the rows of the listing and, with a cursor, those at or before it and the sum of their keys.
      const n = c
        ? db.query<{ n: number; b: number; s: number }, any[]>(`SELECT COUNT(*) AS n, COALESCE(SUM(NOT ${AFTER}), 0) AS b, COALESCE(SUM(CASE WHEN NOT ${AFTER} THEN kh END), 0) AS s FROM import_index WHERE ${W}`).get(...at, ...at, ...args)!
        : { ...db.query<{ n: number }, any[]>(`SELECT COUNT(*) AS n FROM import_index WHERE ${W}`).get(...args)!, b: 0, s: 0 };
      total = n.n;
      before = n.b;
      sum = n.s;
      after = total - before;
      // The page itself: the next rows in the list's order. `col <= ?` lets
      // the index of that order start at the cursor instead of at the top.
      // A search reads every row for its words whatever the order: one pass over
      // the table and a sort of the few that match is quicker than the index's row-by-row walk.
      const from = wordsOf(q.q).length ? "import_index NOT INDEXED" : "import_index";
      keys = db.query<IndexKey, any[]>(`SELECT ${KEY} FROM ${from} WHERE ${W}${c ? ` AND ${col} <= ? AND ${AFTER}` : ""} ORDER BY ${col} DESC, path, harness, sid LIMIT ?`).all(...args, ...(c ? [v] : []), ...at, limit);
    }

    // The other stores' sessions take their places by the same order.
    const sideAfter = c ? side.filter((f) => cmp(f, c.row) > 0) : side;
    for (const f of side) if (!sideAfter.includes(f)) sum += keyHash(f);
    before += side.length - sideAfter.length;
    total += side.length;
    const merged = [...keys.map((k) => ({ k, f: undefined as Found | undefined })), ...sideAfter.map((f) => ({ k: f as IndexKey | Found, f }))].sort((a, b) => cmp(a.k, b.k)).slice(0, limit);
    const more = after + sideAfter.length > merged.length;
    // The rows up to the cursor are the ones the pages before gave, or the page says so.
    const changed = !!c && (before !== c.seen || sum !== c.sum);
    for (const m of merged) sum += keyHash(m.k);

    // Only now are the page's rows decoded.
    const take = merged.flatMap((m) => (m.f ? [] : [(m.k as IndexKey).rowid]));
    const found = new Map(take.length ? db.query<{ rowid: number; found: string }, any[]>(`SELECT rowid, found FROM import_index WHERE rowid IN (SELECT value FROM json_each(?))`).all(JSON.stringify(take)).map((r) => [r.rowid, r.found]) : []);
    // A row only a search inside found says so: what matched is not in what the row shows.
    const inText = (f: Found) => !!q.inside?.has(f.path) && !words.every((w) => haystack(f).includes(w));
    const sessions = merged.flatMap((m) => { const f = m.f ?? (found.has((m.k as IndexKey).rowid) ? this.decode(found.get((m.k as IndexKey).rowid)!) : undefined); return f ? [{ ...f, imported: this.importedAs(f), ...(inText(f) ? { in_text: true as const } : {}) }] : []; });
    return {
      sessions, total,
      ...(more && merged.length ? { next_cursor: writeCursor(q, merged.at(-1)!.k, before + merged.length, sum, scope) } : {}),
      ...(changed ? { changed: true as const } : {}),
      index,
    };
  }

  // The files of the stores kept as files (Claude Code, Codex, Antigravity, Gemini CLI) whose
  // transcripts hold every word of `q`, read by a search process (inside.ts), and the harnesses whose
  // text was searched and was not (a store of one database: the Rust Keel, Hermes, OpenCode).
  // The answer for one query is kept for a moment: the next page, and the same query typed again.
  // Told of a search inside that failed (the daemon's error tracker).
  insideFailed?: (e: unknown) => void;
  // Where the index's files are read for it: the read thread (src/server/reads.ts), so a list of every
  // file indexed is never read on the loop. Unset (a unit test), they are read here.
  offRead?: <T>(sql: string, params: (string | number | null)[]) => Promise<T[]>;
  // `rows`: the index's rows of the files found (the list matches them by rowid, a few bytes each).
  private insideCache = new Map<string, { at: number; done: Promise<{ paths: Set<string>; rows: number[] } | null>; settled: boolean; waiting: number; stop: AbortController }>();
  async inside(q: string, o: { harness?: Harness; show?: string; signal?: AbortSignal } = {}): Promise<{ paths: Set<string> | null; rows: number[]; searched: Harness[]; not: Harness[] }> {
    const words = wordsOf(q);
    const kinds = kindsOf(o.show);
    const want = (h: Harness) => !o.harness || o.harness === h;
    const fileStores = HARNESSES.map((h) => h.harness).filter((h) => !inDatabase(h) && want(h));
    const not = HARNESSES.map((h) => h.harness).filter((h) => inDatabase(h) && want(h));
    if (!words.length) return { paths: new Set(), rows: [], searched: fileStores, not };
    const key = JSON.stringify([words, o.harness ?? "", kinds ?? "all"]);
    const now = Date.now();
    for (const [k, v] of this.insideCache) if (v.settled && now - v.at > REFRESH_MS) this.insideCache.delete(k);
    let hit = this.insideCache.get(key);
    if (!hit) {
      const indexed = fileStores.filter(isIndexed);
      const where = ["found IS NOT NULL", "harness IN (SELECT value FROM json_each(?))"];
      const args: string[] = [JSON.stringify(indexed)];
      if (kinds) { where.push("kind IN (SELECT value FROM json_each(?))"); args.push(JSON.stringify(kinds)); }
      const sql = `SELECT rowid, path FROM import_index WHERE ${where.join(" AND ")}`;
      const side = this.side(o.harness).filter((f) => !inDatabase(f.harness) && (!kinds || kinds.includes(f.kind))).map((f) => f.path);
      // One search for everyone who asks the same meanwhile; stopped when nobody waits for it any more
      // (a query typed on: its search is no longer read).
      const stop = new AbortController();
      const search = async () => {
        const indexedRows = await (this.offRead ? this.offRead<{ rowid: number; path: string }>(sql, args) : Promise.resolve(this.store.db.query<{ rowid: number; path: string }, string[]>(sql).all(...args)));
        const rowOf = new Map(indexedRows.map((r) => [r.path, r.rowid]));
        const paths = await filesWithAll(words, [...rowOf.keys(), ...side], stop.signal);
        return paths && { paths, rows: [...paths].flatMap((f) => { const r = rowOf.get(f); return r === undefined ? [] : [r]; }) };
      };
      const entry = { at: now, done: search(), settled: false, waiting: 0, stop };
      entry.done.then(() => { entry.settled = true; entry.at = Date.now(); }, () => { if (this.insideCache.get(key) === entry) this.insideCache.delete(key); });
      this.insideCache.set(key, hit = entry);
    }
    const h = hit;
    h.waiting++;
    try {
      const asked = o.signal ? Promise.race([h.done, new Promise<never>((_, no) => o.signal!.addEventListener("abort", () => no(o.signal!.reason ?? new Error("aborted")), { once: true }))]) : h.done;
      // A search that could not read the files is a search that did not happen: said as such, not as no match.
      const got = await asked.catch((e) => { if (o.signal?.aborted) throw e; this.insideFailed?.(e); return null; });
      return { paths: got?.paths ?? null, rows: got?.rows ?? [], searched: got ? fileStores : [], not: got ? not : [...fileStores, ...not] };
    } finally {
      if (--h.waiting === 0 && !h.settled) { h.stop.abort(); if (this.insideCache.get(key) === h) this.insideCache.delete(key); }
    }
  }

  find(harness: Harness, id: string): Found | undefined {
    if (!isIndexed(harness)) return this.side(harness).find((f) => f.id === id);
    // The one row, by its harness and id: no other row is decoded.
    const hit = this.store.db.query<{ path: string; found: string }, [string, string]>("SELECT path, found FROM import_index WHERE harness = ? AND sid = ? AND found IS NOT NULL ORDER BY rowid LIMIT 1").get(harness, id);
    return hit ? this.current(hit.path, harness) ?? this.decode(hit.found) : undefined;
  }

  // A transcript named by its path (the drive list knows sessions by their file).
  // A harness the caller names is checked the same way whether the file was
  // indexed or not: a file of another harness is not read as this one.
  byPath(path: string, harness?: Harness): Found | undefined {
    const hit = this.store.db.query<{ harness: string; found: string | null }, [string]>("SELECT harness, found FROM import_index WHERE path = ?").get(path);
    if (hit?.found) return !harness || hit.harness === harness ? this.current(path, hit.harness as "claude" | "codex") : undefined;
    if (harness === "agy" || path.endsWith("/.system_generated/logs/transcript_full.jsonl")) return this.side("agy").find((f) => f.path === path);
    // A Gemini CLI session (tmp/<project>/chats/...) is no Claude Code transcript, whatever its name ends with.
    if (harness === "gemini" || /\/tmp\/[^/]+\/chats\/(?:[^/]+\/)?[^/]+\.jsonl?$/.test(path)) return this.side("gemini").find((f) => f.path === path);
    // A session of a store in more.ts, named by its harness or found by its path in their lists.
    const extra = harness ? moreOf(harness) : MORE.find((m) => this.more(m.harness).some((f) => f.path === path));
    if (extra) return this.more(extra.harness).find((f) => f.path === path);
    let st;
    try { st = statSync(path); } catch { return undefined; }
    const h = harness ?? (/\/rollout-[^/]*\.jsonl$/.test(path) ? "codex" : path.endsWith(".jsonl") ? "claude" : undefined);
    if (h === "claude") return claudeFound(path, st.size, st.mtimeMs) ?? undefined;
    if (h === "codex") return codexFound(path, st.size, st.mtimeMs) ?? undefined;
    return undefined;
  }

  async read(f: Found): Promise<Read> {
    if (f.harness === "claude") return readClaude(f.path);
    if (f.harness === "codex") return readCodex(f.path);
    if (f.harness === "agy") return readAgy(f);
    if (f.harness === "hermes") return readHermes(f);
    if (f.harness === "opencode") return readOpencode(f);
    if (f.harness === "gemini") return readGemini(f);
    const extra = moreOf(f.harness);
    if (extra) return extra.read(f);
    return readKeel(f.id);
  }

  // The copies told that their original still runs, by the agent view's id of
  // it: the page shows "still runs" with Take over now, a later list settles it.
  liveSource(sessionId: string): { id: string; since_ms: number } | null {
    const r = this.store.db.query<{ drive_id: string; since_ms: number }, [string]>("SELECT drive_id, since_ms FROM import_live WHERE session_id = ?").get(sessionId);
    return r ? { id: r.drive_id, since_ms: r.since_ms } : null;
  }
  liveSources(): { session_id: string; drive_id: string }[] {
    return this.store.db.query<{ session_id: string; drive_id: string }, []>("SELECT session_id, drive_id FROM import_live").all().filter((r) => this.store.session(r.session_id));
  }
  putLive(sessionId: string, driveId: string) {
    this.store.db.query("INSERT INTO import_live (session_id, drive_id, since_ms) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET drive_id = excluded.drive_id").run(sessionId, driveId, Date.now());
  }
  clearLive(sessionId: string) {
    this.store.db.query("DELETE FROM import_live WHERE session_id = ?").run(sessionId);
  }

  // The copies of a source, newest first. A source id can appear on more
  // than one machine. The link names the source machine even if its copy moves.
  // Local transcripts can also move files: keep the old link when its file is gone.
  links(harness: Harness, id: string, path?: string, machine?: string): Link[] {
    return this.store.db.query<Link, [string, string]>("SELECT * FROM import_links WHERE harness = ? AND source_id = ? ORDER BY imported_ms DESC").all(harness, id)
      .filter((l) => sourceMachine(l.source_path) === machine && this.store.session(l.session_id) &&
        (machine || !path || l.source_path === path || !sourceStat({ harness, path: l.source_path } as Found)));
  }

  // The Keel session that holds a copy of a conversation the agent view lists (its session or thread id, or its
  // transcript's file), newest copy first.
  copyOfRow(raw: { tool?: unknown; session?: unknown; thread?: unknown; transcript?: unknown }): string | undefined {
    const ids = [raw.session, raw.thread].filter((x): x is string => typeof x === "string" && !!x);
    const path = typeof raw.transcript === "string" ? raw.transcript : "";
    if (!ids.length && !path) return undefined;
    return this.store.db.query<{ session_id: string }, [string, string, string, string, string]>(
      "SELECT l.session_id FROM import_links l WHERE l.harness = ? AND (l.source_id IN (?, ?) OR (? != '' AND l.source_path = ?)) AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = l.session_id AND json_extract(s.settings, '$.moved') IS NULL) ORDER BY l.imported_ms DESC LIMIT 1")
      .get(String(raw.tool), ids[0] ?? "", ids[1] ?? "", path, path)?.session_id;
  }

  link(sessionId: string): Link | undefined {
    return this.store.db.query<Link, [string]>("SELECT * FROM import_links WHERE session_id = ?").get(sessionId) ?? undefined;
  }

  private importedAs(f: Found) {
    const l = this.links(f.harness, f.id, f.path)[0];
    if (!l) return undefined;
    const st = sourceStat(f);
    return { session_id: l.session_id, synced_ms: l.synced_ms, grew: !!st && (st.size !== l.source_size || st.mtime !== l.source_mtime), went_on: this.wentOn(l.session_id) };
  }

  // The copy went on in Keel (a turn taken there, or one running now): the
  // source's later turns would land after its own, so it is not updated.
  wentOn(sessionId: string): boolean {
    return !!this.store.db.query("SELECT 1 FROM events WHERE session_id = ? AND kind = 'turn_start' LIMIT 1").get(sessionId);
  }

  // Where the check of a copy's prompts against the drive's sends runs: the read thread (src/server/read-tasks.ts),
  // since a long prompt has many keys. Unset (a unit test), here. `typedHeld`: told when a paired daemon is why no
  // prompt of a copy counts as the owner's (src/drive/sent.ts typedHeld).
  sentOff?: (texts: string[]) => Promise<boolean[]>;
  typedHeld?: (daemon: { id: string; name: string | null }) => void;
  private ownerWords(events: Read["events"]): Promise<Set<string>> {
    const texts = events.filter(typedPrompt).map((e) => String(e.data.text));
    return ownerTexts(this.store, texts, { off: this.sentOff, held: this.typedHeld });
  }

  // The source's events at the head of the copy, each at the time the source
  // gives it. One the source does not date takes the time of the one before
  // it (now, when it is the first), so the order in time stays the order of
  // the conversation.
  // `before`: the source's events an earlier import copied (an update), which
  // a compaction's kept events may reach back into.
  // `grown`: the first event is what came to the last of `before` since it was copied, so it stands in its place.
  // `owner`: the prompts of the owner's own (ownerWords): one its reader found typed keeps `typed` in its stored
  // data. Every event is dated no later than now, so each is before the link's `synced_ms` and read as the import's.
  private copy(sessionId: string, events: Read["events"], before: Read["events"] = [], owner: Set<string> = new Set(), grown = false) {
    let last: number | undefined;
    const ids: string[] = [];
    let prior: (string | undefined)[] | undefined;
    const now = Date.now();
    events.forEach((e, j) => {
      if (Number.isFinite(e.ts) && e.ts > 0) last = Math.min(e.ts, now);
      const place = before.length + j - (grown ? 1 : 0);
      // The source kept everything before its summary, back to the first event: the summary stands for nothing here,
      // so it is a note the model reads after them all (a checkpoint would hide them).
      if (e.kind === "compaction" && place > 0 && e.data.tail >= place) {
        ids.push(this.store.append(sessionId, "note", { text: e.data.summary, model: true, imported: true }, undefined, last).id);
        return;
      }
      const stored = filesStored(storedData(e, (n) => (j - n >= 0 ? ids[j - n] : (prior ??= this.copied(sessionId, before, ids.length))[place - n])));
      const data = typedPrompt(e) && owner.has(String(e.data.text)) ? { ...stored, typed: true } : stored;
      ids.push(this.store.append(sessionId, e.kind, data, undefined, last).id);
    });
  }

  // The stored ids of the events an earlier import copied, by their place in
  // `before`: the copy's branch read back from its head (less the `added` events this copy wrote), matched by kind; the
  // import's own receipt in between is passed over. Where they part (something
  // else was written), the earlier ones stay unknown and a compaction that
  // reaches them keeps only its summary.
  private copied(sessionId: string, before: Read["events"], added: number): (string | undefined)[] {
    const out: (string | undefined)[] = new Array(before.length);
    const line = this.store.lineage(sessionId);
    let k = before.length - 1, items = 0;
    for (let i = line.length - 1 - added; i >= 0 && k >= 0; i--) {
      const e = line[i]!, want = before[k]!;
      // (A summary stored as a note: see copy.)
      const as = want.kind === "compaction" && e.kind === "note" ? { kind: "note", text: want.data?.summary } : { kind: want.kind, text: want.data?.text };
      if (e.kind === as.kind && (e.kind !== "note" || e.data?.text === as.text)) {
        // (One that grew after it was copied is stored in parts: it is named by its last.)
        out[k] ??= e.id;
        if ((items += itemsOf(e) ?? 1) >= (itemsOf(want) ?? 1)) { k--; items = 0; }
      }
      else if (e.kind !== "note" || !e.data?.imported) break;
    }
    return out;
  }

  // A new keel-bun session from a source, or the events the source gained
  // since an earlier import appended to that session.
  // `from`: a transcript another machine read (its daemon sent what it read);
  // the link names that machine, and the session's tools run there.
  // Open never reads the source (the copy stands on its own); `session_id`
  // names which copy when there are several.
  // `owner`: the owner started this import (a page's route, the owner's take-over and its catch-up). Only such an
  // import keeps the prompts' typed marks: a model that wrote a transcript into a store and copied it through a tool
  // (keel__session_import) would make its own words the owner's.
  async import(f: Found, o: { mode?: "new" | "update" | "open"; model: string; workspace: string; title?: string; session_id?: string; from?: { machine: string; read: Read }; owner?: boolean }): Promise<{ action: "created" | "updated" | "opened"; session: Session; imported_events: number; read?: Read }> {
    const copies = this.links(f.harness, f.id, f.path, o.from?.machine);
    const prior = o.session_id ? copies.find((l) => l.session_id === o.session_id) : copies[0];
    if (o.session_id && !prior) throw refuse(`${o.session_id} is not a copy of ${f.id}`);
    if (prior && o.mode === "open") return { action: "opened", session: this.store.session(prior.session_id)!, imported_events: 0 };
    const r = o.from?.read ?? (await this.read(f));
    // The file read now must be the session the listing named: a file replaced
    // by another session since is not copied under the first one's name.
    if (r.found.id !== f.id) throw refuse(`the file now holds another session (${r.found.id}), not ${f.id}: look at the list again`);
    const st = (o.from ? undefined : sourceStat(f)) ?? { size: f.size_bytes, mtime: f.updated_ms };
    // A person's prompts count as the owner's only from a session the owner ran in a store of their own here, in an
    // import the owner started.
    const own = o.owner === true && !o.from && r.found.kind === "interactive" && ownStore(f) && ownStore(r.found);
    // Of those, the ones no model sent through Keel's drive (src/drive/sent.ts), checked off the loop: of the events
    // an update would add (from what the copy held before its read; an event outside that keeps no mark).
    const owner = own ? await this.ownerWords(r.events.slice(prior && o.mode === "update" ? prior.items : 0)) : new Set<string>();
    const events = settledPart(r.events);
    // From here to the return nothing waits: what was true before the read
    // (the copies, a copy's head and link) is looked at again, and the events
    // and the link are written as one transaction or not at all.
    if (prior && o.mode === "update") {
      const s = this.store.session(prior.session_id);
      const link = this.link(prior.session_id);
      if (!s || !link) throw refuse("the copy was removed while its original was read");
      // A turn that started while the original was read: its later turns would land after the copy's own.
      if (this.wentOn(s.id)) throw Object.assign(refuse(WENT_ON), { session_id: s.id, reason: "went_on" });
      const older = r.older && link.digest === digestOf(r.older.events.slice(0, link.items)) ? r.older : undefined;
      const { items, last } = older?.to?.[link.items - 1] ?? link;
      const [held, since] = events[items - 1] ? splitHeld(events[items - 1]!, last) : [];
      const before = held ? [...events.slice(0, items - 1), held] : events.slice(0, items);
      // Only a source that kept what was copied and went on is updated; one
      // that rewound or switched branch would splice two conversations.
      if (!link.digest) throw Object.assign(refuse("this copy was made before Keel kept a record of what it copied, so an update cannot be checked: open the copy, or make a new one"), { session_id: s.id });
      // (A copy made before open calls were left without a result holds the source's events as they are read.)
      if (!older && link.digest !== digestOf(before) && link.digest !== digestOf(r.events.slice(0, link.items)))
        throw Object.assign(refuse("the original changed what was copied before (it rewound or went on another branch), so its later turns are not appended: open the copy, or make a new one"), { session_id: s.id });
      // Nothing new, also when another update took the same events while this one read.
      const more = [...(since ? [since] : []), ...events.slice(items)];
      if (!more.length) return { action: "opened", session: s, imported_events: 0, read: r };
      this.store.atomic(s.id, () => {
        this.copy(s.id, more, before, owner, !!since);
        this.store.db.query("UPDATE import_links SET items = ?, digest = ?, last = ?, source_size = ?, source_mtime = ?, synced_ms = ?, through = ? WHERE session_id = ?").run(events.length, digestOf(events), lastHeld(events.at(-1)), st.size, st.mtime, Date.now(), this.store.lastSeq(s.id), s.id);
      });
      return { action: "updated", session: this.store.session(s.id)!, imported_events: more.length, read: r };
    }
    // A second copy is made only when asked for: an import that found none
    // before its read opens the one another import made meanwhile.
    const made = o.mode === "new" ? undefined : this.links(f.harness, f.id, f.path, o.from?.machine)[0];
    if (made) return { action: "opened", session: this.store.session(made.session_id)!, imported_events: 0, read: r };
    const label = HARNESSES.find((h) => h.harness === f.harness)!.label;
    const found = r.found;
    const id = this.store.db.transaction(() => {
      const s = this.store.createSession({ title: o.title ?? found.title, model: o.model, workspace: o.workspace });
      if (o.from) this.store.db.query("UPDATE sessions SET machine = ? WHERE id = ?").run(o.from.machine, s.id);
      this.copy(s.id, events, [], owner);
      const counts = r.counts;
      const summary = `Imported from ${label}${o.from ? " on another machine" : ""} (${f.id}): ${counts.prompts} prompts, ${counts.assistant_messages} replies, ${counts.tool_calls} tool calls. The original is unchanged.`;
      this.store.append(s.id, "note", { text: [summary, ...r.notes].join(" "), imported: true });
      const now = Date.now();
      this.store.db
        .query("INSERT INTO import_links (session_id, harness, source_id, source_path, items, digest, source_size, source_mtime, imported_ms, synced_ms, owner, through, last) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(s.id, f.harness, f.id, o.from ? `${o.from.machine}:${f.path}` : f.path, events.length, digestOf(events), st.size, st.mtime, now, now, o.owner === true ? 1 : 0, this.store.lastSeq(s.id), lastHeld(events.at(-1)));
      // It goes on in the permission mode it ran in at the source (high-risk commands still ask in every mode).
      // Last, so nothing is told of a session that is then undone.
      if (found.perm_mode) perm.gate?.setPerm(s.id, { mode: found.perm_mode });
      return s.id;
    })();
    // Told once the copy is stored: the daemon titles a session whose title is only the source's first prompt.
    // What it does is its own: a failure there never fails the import (the callback says it).
    try { this.created?.(id); } catch { /* said by the callback */ }
    if (!o.from) for (const fn of this.copyListeners.values()) { try { fn(f.harness, f.id); } catch { /* the listener's own */ } }
    return { action: "created", session: this.store.session(id)!, imported_events: events.length, read: r };
  }
}
