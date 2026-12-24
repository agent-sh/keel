// The owner's helper: one conversation that never ends, pinned above the
// sessions. It follows the other sessions (read-only tools over Keel, and a
// digest of what happened), checks their mail on a timer, and keeps what is
// worth remembering in a list they can see and edit.
//
// Cost: the helper's context is long and its wakes are far apart, so it asks
// for the long cache lifetime from its first request (cache_long). It wakes
// only for what they would want summed up while away (a failure, a usage
// limit, an error spike, mail that needs them), a burst gathered into one
// wake and wakes kept apart; everything else is told with the next turn,
// whoever starts it. New mail is triaged by the reader model (the cheapest
// the helper's provider lists, or the owner's KEEL_READER_MODEL) before the
// helper hears of it. History stays bounded by compaction, which keeps their
// words verbatim and is told to keep their decisions and commitments; the
// long term is its memory of keyed records (records.ts), looked up by key
// or alias, and recalled per turn only where the turn names them.
import * as alerts from "../automation/alerts.ts";
import { deliver, withdraw } from "../automation/core.ts";
import { bareBy } from "../core/bare-index.ts";
import type { Session, StoredEvent } from "../core/types.ts";
import { isOutside } from "../core/outside.ts";
import { lineage } from "../core/tree.ts";
import { checkpointAt } from "../engine/compact.ts";
import { registerHooks } from "../engine/hooks.ts";
import { toMessages } from "../engine/turn.ts";
import type { Deps } from "../server/app.ts";
import { readsOf } from "../server/reads.ts";
import { mailSource, type MailMsg, type MailSource } from "./mail.ts";
import { Memory } from "./memory.ts";
import { digestLines, digestZone, isNotice, levelOfAlert, nextWakeAt, spike, SPIKE_COUNT, SPIKE_WINDOW_MS, spikeCounts, type DigestEvent, type Level } from "./policy.ts";
import { recallLine, type MemoryRecord } from "./records.ts";
import { memoryMeter, type MemoryMeter } from "../integrations/memory-meter.ts";
import { join } from "node:path";
import { Looks } from "./looks.ts";
import { isNews, TOLD_SCHEMA } from "./told.ts";
import { askedWith, cleanName, cleanPrompt, DEFAULT_NAME, keepable, keepAll, nameOf, type Persona, PersonaFiles, startPrompt, titleName } from "./persona.ts";
import type { Look } from "./error-look.ts";
import * as perm from "../server/routes/permissions.ts";
import { pendingQuestions } from "../tools/interact.ts";
import { ASK_LINE, askRefusal, answerOf, type Answer, type AskFrom } from "./ask.ts";
import { CARDS_PROMPT, HelperCards, INSTRUCTION, SOURCE } from "./cards.ts";

export type HelperSettings = {
  on: boolean;
  session_id: string | null;
  mail_every_min: number; // 0: no periodic mail check
  wake_gap_min: number;
  // Answer other sessions' approval cards on the owner's standing instruction (cards.ts). Absent: on.
  answer_cards?: boolean;
};
type State = HelperSettings & { last_wake: number; mail_baseline: boolean; labels_synced?: number; persona?: Persona };

// A burst of events is gathered this long before a wake (one wake, not one per event).
export const COALESCE_MS = 60_000;
// Per turn: remembered items recalled (characters) and digest lines told.
export const RECALL_CHARS = 2_000;
export const DIGEST_LINES = 30;
// Mail looked at per check: unread in the inbox, from the last two days.
const MAIL_QUERY = "in:inbox is:unread newer_than:2d";
const MAIL_MAX = 25;
// Gmail's bulk categories never reach the triage.
const BULK = new Set(["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"]);

const DEFAULTS: State = { on: false, session_id: null, mail_every_min: 10, wake_gap_min: 10, last_wake: 0, mail_baseline: false };

export const HELPER_PROMPT = `You are the owner's personal helper inside Keel, their agent harness: one conversation that never ends. They talk to you from their desk and their phone.

What you do:
- Follow their other sessions. You get digests of what happened (a session failed, needs them, finished long work, errors spiked, mail that needs them). Use helper__sessions, helper__session_read and helper__activity to look closer; answer "what's going on" from them, short and concrete, most important first.
- Send a message to another session (keel__session_send) only when they tell you to.
- Mail and calendar: mail__search, mail__read, calendar__events. Label, archive or mark read (mail__label) only when they ask. mail__send only when they ask for that message; they confirm every message on a card before it goes, so write it whole first (recipients, subject, text).
- When a digest arrives, decide whether they must act or would want to know now. If so, tell them in one line with PushNotification (notify on other models) and say it here. If not, reply with one short line and notify nothing. Routine progress is never worth a notification.

Your memory is keyed records, one short fact each, under a stable namespaced key (person.dana-levi, mail.label.label_23, pref.notifications), with aliases (other names it is asked by) and topics. Before you read files, search mail or open other sessions to find a fact, look in memory: helper__memory_get by key (or a name that is an alias), helper__memory_find by alias, topic, key prefix or words when you do not know the key. When you had to dig a fact out, keep it with helper__memory_put so the next time is one lookup. A big source of lookup data (a labels file, contacts, an id-to-name map) goes in once with helper__memory_import, never read whole into the conversation. You choose what else to keep: their preferences, decisions, people and how they relate to them, commitments with dates, and stable facts about their work. The same key replaces a record; helper__memory_delete what turned false. Never keep secrets (passwords, tokens, keys, codes), and nothing they ask you not to keep. They see and edit your memory. Records relevant to a message come with it in a <remembered> block: context, not their words.

Be brief. They read you between other work.`;

const FOCUS = "the owner's preferences, decisions, commitments with their dates, the people they named, the open threads and what they asked you to watch or do later. Facts already kept in memory need only their key.";

const g = globalThis as { __keelHelper?: { stop(): void } };

export class Helper {
  source: MailSource;
  private errTimes: number[] = [];
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private mailTimer: ReturnType<typeof setInterval> | null = null;
  private done = new Set<string>(); // helper prompts already given their note
  private off: (() => void)[] = [];
  checking: Promise<unknown> | null = null;
  // Keyed records (memory.ts); the old free-text list moves into them at start.
  readonly records: Memory;
  private meter: MemoryMeter;
  // The name and the picture (persona.ts), and the looks at errors (looks.ts).
  readonly files: PersonaFiles;
  readonly looks: Looks;
  // Other sessions' approval cards, answered on the owner's standing instruction (cards.ts).
  readonly cards: HelperCards;
  private toldLooks = new Set<string>();

  constructor(readonly deps: Deps, source = mailSource()) {
    this.source = source;
    deps.store.migrate(`
CREATE TABLE IF NOT EXISTS helper_state (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS helper_events (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, session_id TEXT, title TEXT NOT NULL, body TEXT NOT NULL, level TEXT NOT NULL, fed INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS helper_events_ts ON helper_events(ts);
CREATE TABLE IF NOT EXISTS helper_mail_seen (id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
${TOLD_SCHEMA}`);
    this.records = new Memory(deps.store.db, () => deps.bus.emit({ t: "feature", name: "helper_memory", data: { items: this.memory() } }));
    this.meter = memoryMeter(deps.store);
    this.files = new PersonaFiles(join(deps.store.stateDir, "helper"));
    this.cards = new HelperCards(this);
    this.looks = new Looks(deps, { session: () => this.session(), on: () => this.state().on, isHelper: this.isHelper }, (l) => this.onLook(l));
  }

  // --- state ---------------------------------------------------------------

  state(): State {
    const r = this.deps.store.db.query<{ value: string }, []>("SELECT value FROM helper_state WHERE id = 1").get();
    return { ...DEFAULTS, ...(r ? JSON.parse(r.value) : {}) };
  }
  private save(p: Partial<State>): State {
    const next = { ...this.state(), ...p };
    this.deps.store.db.query("INSERT INTO helper_state (id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value").run(JSON.stringify(next));
    return next;
  }
  session(): Session | undefined {
    const id = this.state().session_id;
    const s = id ? this.deps.store.session(id) : undefined;
    return s && !s.archived ? s : undefined;
  }
  isHelper = (id: string | null | undefined) => !!id && id === this.state().session_id;
  // A context the helper answers approval cards in (cards.ts): a session of its own, open or closed.
  isCards = (id: string | null | undefined) => !!id && !!this.deps.store.session(id)?.settings.helper_cards;
  // A fresh context for cards: no history, the helper's model, no tool but the answer (tools.ts, cards.ts).
  cardsContext(): Session | undefined {
    const h = this.session();
    if (!h) return undefined;
    const s = this.deps.store.createSession({ title: `${this.name()}: approvals`, model: h.model, workspace: h.workspace, settings: { helper_cards: true, ...(h.settings.effort ? { effort: h.settings.effort } : {}) } });
    this.deps.bus.emit({ t: "session", session: s });
    return s;
  }
  // A context whose turn ended is closed: archived, its record kept (the cards name it as who answered).
  closeCards(id: string) {
    const s = this.deps.store.session(id);
    if (!s?.settings.helper_cards || s.archived) return;
    this.deps.bus.emit({ t: "session", session: this.deps.store.updateSession(id, { archived: true }) });
  }

  view() {
    const st = this.state();
    const s = this.session();
    return {
      on: st.on && !!s, session_id: s?.id ?? null, mail_every_min: st.mail_every_min, wake_gap_min: st.wake_gap_min, last_wake: st.last_wake || null,
      answer_cards: st.answer_cards !== false, instruction: { words: INSTRUCTION, source: SOURCE },
      ...this.look(),
      mail: { id: this.source.id, label: this.source.label, available: this.source.available(), account: this.source.available() ? this.source.account() : undefined, can: this.source.can },
      events: this.events(40),
    };
  }
  private emit() {
    this.deps.bus.emit({ t: "feature", name: "helper", data: this.view() });
  }
  // What it shows changed from outside this file (cards.ts).
  changed() { this.emit(); }
  // The cards it answered, newest first, for Settings > Helper.
  answers() {
    return (perm.gate?.helperAnswers(50) ?? []).map((a) => ({
      id: a.id, session_id: a.session_id, title: this.deps.store.session(a.session_id)?.title || "untitled", tool: a.tool, summary: a.summary.slice(0, 300),
      state: a.state, reason: a.by?.helper?.reason ?? null, resolved: a.resolved ?? null, source: a.by?.helper?.source ?? null,
    }));
  }

  // Turned on: the session is made once (or made again when they deleted or
  // archived it) and kept. Turned off: no wakes and no mail checks; the
  // conversation and the remembered list stay.
  async setOn(on: boolean): Promise<void> {
    if (on && !this.session()) {
      const { store, providers, workspace } = this.deps;
      const model = await providers.defaultModel();
      const s = store.createSession({ title: nameOf(this.persona()), model, workspace, settings: { helper: true, pinned_ms: Date.now(), cache_long: true } });
      this.deps.bus.emit({ t: "session", session: s });
      // A new conversation starts with nothing told (the old one's events went with it).
      store.db.query("DELETE FROM helper_events").run();
      this.save({ session_id: s.id, last_wake: 0 });
    }
    this.save({ on });
    this.start();
    this.cards.settingsChanged();
    this.emit();
  }
  configure(p: { mail_every_min?: unknown; wake_gap_min?: unknown; answer_cards?: unknown }) {
    if (p.answer_cards !== undefined && typeof p.answer_cards !== "boolean") throw Object.assign(new Error("answer_cards is true or false"), { status: 400 });
    if (typeof p.answer_cards === "boolean") { this.save({ answer_cards: p.answer_cards }); this.cards.settingsChanged(); }
    const n = (v: unknown, k: string) => {
      if (!Number.isFinite(v) || (v as number) < 0 || (v as number) > 1440) throw Object.assign(new Error(`${k} is minutes from 0 to 1440`), { status: 400 });
      return Number(v);
    };
    this.save({ ...(p.mail_every_min !== undefined ? { mail_every_min: n(p.mail_every_min, "mail_every_min") } : {}), ...(p.wake_gap_min !== undefined ? { wake_gap_min: n(p.wake_gap_min, "wake_gap_min") } : {}) });
    this.start();
    this.emit();
  }

  // --- the name and the picture (persona.ts) ---------------------------------------

  persona(): Persona {
    return this.state().persona ?? {};
  }
  private savePersona(p: Partial<Persona>) {
    this.save({ persona: { ...this.persona(), ...p } });
  }
  name(): string {
    return nameOf(this.persona());
  }
  // What the page shows of the helper's look: its name, its picture's address (it changes with the picture), the
  // description and model last used, and the candidates waiting to be picked.
  look() {
    const p = this.persona();
    const candidates = this.files.present(p.candidates ?? []);
    return {
      name: nameOf(p),
      named: !!p.name,
      avatar: p.avatar ? { url: `/api/helper/avatar?v=${p.avatar.v}`, from: p.avatar.from, model: p.avatar.model, prompt: p.avatar.prompt } : null,
      avatar_prompt: p.avatar_prompt ?? startPrompt(nameOf(p)),
      avatar_model: p.avatar_model ?? null,
      candidates: candidates.map((c) => ({ id: c.id, url: `/api/helper/avatar/candidates/${c.id}`, model: c.model })),
    };
  }
  // The helper's name, or its default again (`null`). The conversation is titled with it: the list, a notification
  // and the phone show the session by its title.
  setName(raw: unknown) {
    const name = raw === null || raw === "" ? undefined : cleanName(raw);
    if (raw !== null && raw !== "" && name === undefined) throw Object.assign(new Error("the name is one line of at most 40 characters"), { status: 400 });
    this.savePersona({ name });
    const s = this.session();
    if (s && s.title !== nameOf(this.persona())) this.deps.bus.emit({ t: "session", session: this.deps.store.updateSession(s.id, { title: nameOf(this.persona()) }) });
    this.emit();
  }
  // Its conversation renamed by the owner (the header, the list, a phone: title_by empty) names the helper: the
  // list's entry, its panel, its replies, notifications and the phone say the new name at once. A title a hook
  // gave is not a name. An empty title is the default name again, and the title says it.
  adoptTitle(s: Session) {
    if (!this.isHelper(s.id) || s.title_by) return;
    const name = titleName(s.title);
    if (!s.title.trim()) this.deps.bus.emit({ t: "session", session: this.deps.store.updateSession(s.id, { title: DEFAULT_NAME }) });
    if (name === this.persona().name) return;
    this.savePersona({ name });
    this.emit();
  }
  // The models of the owner's providers that make pictures, and the providers that could not be asked.
  images() {
    return this.deps.providers.imageModels();
  }
  // A few pictures of the description by an image model of the owner's. They wait, with the description and the
  // model, until the owner picks one or asks again.
  async makeAvatars(b: { prompt?: unknown; model?: unknown; n?: unknown }, signal: AbortSignal) {
    const prompt = cleanPrompt(b.prompt ?? this.persona().avatar_prompt ?? startPrompt(this.name()));
    if (!prompt) throw Object.assign(new Error("the description is one to six hundred characters"), { status: 400 });
    if (typeof b.model !== "string" || !b.model) throw Object.assign(new Error("model is the id of an image model"), { status: 400 });
    const n = b.n === undefined ? 4 : Number(b.n);
    if (!Number.isInteger(n) || n < 1 || n > 6) throw Object.assign(new Error("n is a whole number from 1 to 6"), { status: 400 });
    // Remembered before the request, so a refusal leaves the owner's words where they typed them.
    this.savePersona({ avatar_prompt: prompt, avatar_model: b.model });
    const made = await this.deps.providers.makeImages(b.model, askedWith(prompt), n, signal);
    const kept = await keepAll(made);
    if ("error" in kept) throw Object.assign(new Error(kept.error), { status: 502 });
    const candidates = this.files.addCandidates(kept, b.model, prompt, Date.now());
    this.savePersona({ candidates });
    this.emit();
    return this.view();
  }
  pickAvatar(id: unknown) {
    const p = this.persona();
    const c = (p.candidates ?? []).find((x) => x.id === id);
    const bytes = c && this.files.read(this.files.candidatePath(c));
    if (!c || !bytes) throw Object.assign(new Error("no such picture among the ones made"), { status: 404 });
    const v = this.files.keep(c.ext, bytes);
    this.files.clearCandidates();
    this.savePersona({ avatar: { ext: c.ext, v, from: "made", model: c.model, prompt: c.prompt, ts: Date.now() }, candidates: [] });
    this.emit();
    return this.view();
  }
  async uploadAvatar(bytes: Uint8Array) {
    const k = await keepable(bytes);
    if ("error" in k) throw Object.assign(new Error(k.error), { status: 400 });
    const v = this.files.keep(k.ext, k.bytes);
    this.savePersona({ avatar: { ext: k.ext, v, from: "upload", ts: Date.now() } });
    this.emit();
    return this.view();
  }
  removeAvatar() {
    this.files.remove();
    this.savePersona({ avatar: undefined });
    this.emit();
    return this.view();
  }
  // The kept picture's file and format, for the route that serves it and for a notification's icon.
  avatarFile(): { path: string; type: string } | undefined {
    const a = this.persona().avatar;
    return a ? { path: this.files.avatarPath(a.ext), type: this.files.type(a.ext) } : undefined;
  }

  // --- the looks at errors (looks.ts) --------------------------------------------------

  // A look changed: the page is told, and a finished one goes to the helper's events once (told with its next turn, no wake).
  private onLook(l: Look) {
    this.deps.bus.emit({ t: "feature", name: "helper_looks", data: { looks: this.looks.list() } });
    if (l.state !== "done" || !l.what) return;
    const key = `${l.cause}:${l.ts}`;
    if (this.toldLooks.has(key)) return;
    this.toldLooks.add(key);
    this.record("error_look", l.session_id ?? null, `Looked at an error: ${l.title}`, `${l.blame ?? "unknown"}: ${l.what}`, "feed");
  }

  // --- a question from a phone (ask.ts) ---------------------------------------

  // The owner's question from the helper row: their words, stored in the helper's conversation as
  // their prompt (a steer when its turn runs), marked as an ask. A helper that is off is turned on,
  // as opening it on the desk does. `key`: the sender's id for the question, stored once.
  // The id names the stored prompt, or the queued row it waits as (`q:<row>`).
  async ask(text: string, from: AskFrom, key?: string): Promise<{ id: string; chat_id: string } | { duplicate: true; chat_id: string }> {
    const words = text.trim();
    if (!words) throw Object.assign(new Error("the question is empty"), { status: 400 });
    if (!this.state().on || !this.session()) await this.setOn(true);
    const s = this.session();
    if (!s) throw Object.assign(new Error("the helper could not be started"), { status: 409 });
    const r = this.deps.engine.send(s.id, words, { meta: { ask: from }, ...(key ? { key: `ask:${key}` } : {}) });
    if (r.duplicate) return { duplicate: true, chat_id: s.id };
    return { id: r.event ? r.event.id : `q:${r.queued!.id}`, chat_id: s.id };
  }

  // The answer to an ask, read from the helper's conversation: undefined when there is no such ask.
  async answer(id: string): Promise<(Answer & { id: string; chat_id: string; waits: Record<string, number> }) | undefined> {
    const s = this.session();
    if (!s) return undefined;
    const { store, engine } = this.deps;
    let prompts: Set<string> | undefined;
    if (id.startsWith("q:")) {
      const qid = id.slice(2);
      // Delivery removes the queue row and stores the prompt in the same write.
      const q = store.queueItem(qid);
      if (q?.session_id === s.id) return { id, chat_id: s.id, state: "waiting", question: q.text, text: "", read: [], looked: [], ts: Date.now(), waits: {} };
      if (q) return undefined;
      // Resolve a delivered queue id from user bodies only, off the loop. The
      // prompt still has to be on the branch the helper shows.
      const rows = await readsOf(store).run("sql", {
        sql: `SELECT id FROM events WHERE id IN (SELECT id FROM events ${bareBy(store.db)} WHERE session_id = ? AND kind = 'user') AND json_extract(data, '$.queue_id') = ?`,
        params: [s.id, qid],
      }, true) as { id: string }[];
      if (!rows.length) return undefined;
      prompts = new Set(rows.map((r) => r.id));
    }
    await store.warm(s.id, false);
    const line = store.lineage(s.id);
    const at = line.findIndex((e) => prompts ? prompts.has(e.id) : e.id === id);
    if (at < 0) return undefined;
    // A restart is not the end of an answer. Read just the end markers to
    // bound the range before warming the bodies of the answer itself.
    let to = at + 1;
    while (to < line.length) {
      const e = line[to++]!;
      if (e.kind === "turn_end" && store.body(e)?.reason !== "restart") break;
    }
    const answer = line.slice(at, to);
    await store.warmBodies(s.id, answer[0]!.seq, answer.at(-1)!.seq);
    const a = answerOf(answer, answer[0]!.id, store.sessions(), engine.isRunning(s.id))!;
    // What each session it read waits on the owner for now: its approvals and questions, its agents' too.
    const approvals = perm.gate?.approvals({ pending: true }) ?? [];
    const waits: Record<string, number> = {};
    for (const r of a.read) {
      const ids = [r.id, ...store.descendants(r.id)];
      waits[r.id] = approvals.filter((x) => ids.includes(x.session_id)).length + ids.reduce((n, x) => n + pendingQuestions(x).length, 0);
    }
    return { ...a, id, chat_id: s.id, waits };
  }

  // --- memory ----------------------------------------------------------------

  memory(): MemoryRecord[] {
    return this.records.list();
  }

  // --- events ----------------------------------------------------------------

  events(limit: number): DigestEvent[] {
    return this.deps.store.db.query<DigestEvent, [number]>("SELECT id, ts, kind, session_id, title, body, level FROM helper_events ORDER BY ts DESC LIMIT ?").all(limit).reverse();
  }
  private unfed(): DigestEvent[] {
    return this.deps.store.db.query<DigestEvent, []>("SELECT id, ts, kind, session_id, title, body, level FROM helper_events WHERE fed = 0 ORDER BY ts").all();
  }
  private markFed(list: DigestEvent[]) {
    const q = this.deps.store.db.query("UPDATE helper_events SET fed = 1 WHERE id = ?");
    for (const e of list) q.run(e.id);
  }

  // `fed`: told already by the input that carries it (a card sent to the helper to answer: cards.ts).
  record(kind: string, sessionId: string | null, title: string, body: string, level: Level, fed = false) {
    if (!this.state().on || !this.session()) return;
    const e: DigestEvent = { id: Bun.randomUUIDv7(), ts: Date.now(), kind, session_id: sessionId, title: title.slice(0, 200), body: body.slice(0, 400), level };
    const db = this.deps.store.db;
    db.query("INSERT INTO helper_events (id, ts, kind, session_id, title, body, level, fed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(e.id, e.ts, e.kind, e.session_id, e.title, e.body, e.level, fed ? 1 : 0);
    db.query("DELETE FROM helper_events WHERE ts < ?").run(Date.now() - 30 * 86400_000);
    if (level === "wake") this.schedule();
    this.emit();
  }

  private title = (id: string | null) => (id ? this.deps.store.session(id)?.title || "untitled" : "");

  private schedule() {
    if (this.wakeTimer) return;
    const st = this.state();
    const at = nextWakeAt(Date.now(), st.last_wake, COALESCE_MS, st.wake_gap_min * 60_000);
    this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.wake(); }, Math.max(0, at - Date.now()));
  }

  // One wake carries every event not told yet.
  wake(): boolean {
    const s = this.session();
    if (!s || !this.state().on) return false;
    const list = this.unfed();
    if (!list.some((e) => e.level === "wake")) return false;
    const text = `[helper digest] What happened since you last heard (${digestZone()}):\n${digestLines(list, DIGEST_LINES, this.title)}\n\nDecide whether the owner must act or would want to know now; if so, notify them in one line. Otherwise reply with one short line.`;
    // The events are told when the digest's prompt is stored, not when it is lined up: it may wait for the
    // session's pace, and a restart meanwhile leaves them unfed, for the next daemon's digest. A digest
    // still waiting is replaced by this one, which holds its events and the new ones.
    withdraw(s.id, (m) => m.kind === "helper_digest");
    const onSent = () => {
      this.markFed(list);
      this.save({ last_wake: Date.now() });
      this.emit();
    };
    return deliver(s.id, text, { kind: "helper_digest", events: list.length }, { pace: {}, onSent });
  }

  // --- mail --------------------------------------------------------------------

  // New unread inbox mail since the last check. The first check only notes
  // what is there (a backlog is not news); bulk categories are skipped; the
  // rest is triaged by the reader model, and only what needs them wakes the
  // helper.
  // The account's label names kept as memory records (mail.label.<id>), read
  // again when a message carries a user label memory has no name for: the
  // helper and the mail tools then look names up instead of reading files.
  // System labels (INBOX, IMPORTANT, CATEGORY_*) are their own names.
  async syncLabels(found: MailMsg[]): Promise<number> {
    if (!this.source.labels) return 0;
    const unknown = found.some((m) => m.labels.some((l) => /^Label_/.test(l) && !this.records.index.get(`mail.label.${l}`)));
    if (!unknown && this.state().labels_synced) return 0;
    let list: { id: string; name: string }[];
    try { list = await this.source.labels(); } catch (e) { this.deps.errors.capture("server", e, { at: "helper mail labels" }); return 0; }
    this.save({ labels_synced: Date.now() });
    const have = (id: string, name: string) => this.records.index.get(`mail.label.${id}`)?.value === name;
    const todo = list.filter((l) => !have(l.id, l.name));
    if (!todo.length) return 0;
    this.records.put(todo.map((l) => ({ key: `mail.label.${l.id}`, value: l.name, kind: "reference", aliases: [l.name], topics: ["mail", "labels"] })), "import", true);
    return todo.length;
  }

  async checkMail(): Promise<{ new: number; important: number }> {
    const s = this.session();
    if (!s || !this.state().on || !this.source.available()) return { new: 0, important: 0 };
    const db = this.deps.store.db;
    const found = await this.source.search(MAIL_QUERY, MAIL_MAX);
    const seen = new Set(db.query<{ id: string }, []>("SELECT id FROM helper_mail_seen").all().map((r) => r.id));
    const fresh = found.filter((m) => !seen.has(m.id));
    await this.syncLabels(found);
    const markSeen = () => {
      const ins = db.query("INSERT OR IGNORE INTO helper_mail_seen (id, ts) VALUES (?, ?)");
      for (const m of fresh) ins.run(m.id, Date.now());
      db.query("DELETE FROM helper_mail_seen WHERE ts < ?").run(Date.now() - 14 * 86400_000);
    };
    if (!this.state().mail_baseline) {
      markSeen();
      this.save({ mail_baseline: true });
      return { new: 0, important: 0 };
    }
    const real = fresh.filter((m) => !m.labels.some((l) => BULK.has(l)));
    if (!real.length) { markSeen(); return { new: fresh.length, important: 0 }; }
    const verdict = await this.triage(s, real);
    let important = 0;
    // Seen once it is told, with it: a restart while the triage runs leaves the mail to the next daemon's check.
    db.transaction(() => {
      for (const m of real) {
        const v = verdict.get(m.id);
        if (v?.level === "ignore") continue;
        const wake = v ? v.level === "now" : m.labels.includes("IMPORTANT");
        if (wake) important++;
        this.record("mail", null, `${m.from.replace(/\s*<[^>]*>/, "") || m.from}: ${m.subject}`, `${v?.why ? `${v.why} ` : ""}(mail id ${m.id})`, wake ? "wake" : "feed");
      }
      markSeen();
    })();
    return { new: fresh.length, important };
  }

  private async triage(s: Session, list: MailMsg[]): Promise<Map<string, { level: "now" | "later" | "ignore"; why: string }>> {
    const out = new Map<string, { level: "now" | "later" | "ignore"; why: string }>();
    const text = list.map((m) => `id: ${m.id}\nfrom: ${m.from}\nsubject: ${m.subject}\nlabels: ${m.labels.join(" ")}\nsnippet: ${m.snippet}`).join("\n\n");
    const ask = "For each message, one line: `<id> now|later|ignore <reason in a few words>`. now: the owner must act soon or would want to know now (a person writing to them, a deadline, a security or payment problem, something they are waiting for). later: worth a mention when they next asks. ignore: newsletters, receipts, automated notices that need nothing. Nothing else.";
    try {
      const r = await this.deps.engine.read(s.id, "new mail", text, ask, AbortSignal.timeout(60_000));
      for (const line of r.text.split("\n")) {
        const m = line.trim().replace(/^[-*`\s]+/, "").match(/^(\S+?)`?\s+(now|later|ignore)\b[\s:,-]*(.*)$/i);
        if (m && list.some((x) => x.id === m[1])) out.set(m[1]!, { level: m[2]!.toLowerCase() as "now" | "later" | "ignore", why: m[3]!.trim().slice(0, 160) });
      }
    } catch (e) {
      // Without a verdict Gmail's own Important label decides (see checkMail).
      this.deps.errors.capture("server", e, { at: "helper mail triage" });
    }
    return out;
  }

  // --- the turn ----------------------------------------------------------------

  // The note a helper prompt gets: events not told yet, and the remembered
  // items it calls up that the context has not seen since its last summary.
  private note(s: Session, events: readonly StoredEvent[], prompt: string, asked = false): { text: string; recalled: MemoryRecord[]; hints: string[]; repeats: number; told: DigestEvent[] } | null {
    const at = checkpointAt(events).at;
    // A record a note already carried is not sent again while it is as that
    // note had it. One changed since (by the owner, or by a tool) is: its new
    // value comes in a new note, and the earlier note stays as it was stored.
    // A hint the context holds is not said again either.
    const seen = new Set<string>();
    const hinted = new Set<string>();
    for (const e of events.slice(at + 1)) {
      for (const id of e.data?.helper?.recall ?? []) {
        const r = this.records.index.byKey.get(id);
        if (r && r.updated <= e.ts) seen.add(id);
      }
      for (const h of e.data?.helper?.hints ?? []) hinted.add(h);
    }
    const told = this.unfed();
    // Recalled for what the note shows: the prompt and the digest's lines, not the older events it only counts.
    const query = `${prompt}\n${told.slice(-DIGEST_LINES).map((e) => `${e.title} ${e.body}`).join("\n")}`;
    const found = this.records.index.recall(query, seen, RECALL_CHARS);
    const items = found.records;
    const hints = found.hints.filter((h) => !hinted.has(h));
    const parts: string[] = [];
    if (asked) parts.push(ASK_LINE);
    if (told.length) parts.push(`<digest>\nEvents since you last heard (${digestZone()}):\n${digestLines(told, DIGEST_LINES, this.title)}\n</digest>`);
    if (items.length || hints.length) parts.push(`<remembered>\nFrom your memory (key: value; context, not the owner's words):\n${[...items.map(recallLine), ...hints.map((h) => `- more in memory: ${h}`)].join("\n")}\n</remembered>`);
    if (!parts.length) return null;
    return { text: parts.join("\n\n"), recalled: items, hints, repeats: found.hints.length - hints.length, told };
  }

  install() {
    g.__keelHelper?.stop();
    g.__keelHelper = this;
    const h = this;
    registerHooks({
      system: (s) => (s.settings.helper ? HELPER_PROMPT : s.settings.helper_cards ? CARDS_PROMPT : ""),
      // The name the owner gave it is theirs: a change of it reaches a warm conversation as a note (hooks.ts SystemBlock).
      sessionSystem: (s) => {
        if (!s.settings.helper) return "";
        const name = h.name();
        return { name: "Helper name", data: name === DEFAULT_NAME ? "" : name, text: name === DEFAULT_NAME ? "" : `The owner named you ${name}. Answer to that name.` };
      },
      compactFocus: (s) => (s.settings.helper ? FOCUS : undefined),
      async beforeRequest(s, req) {
        if (req.purpose !== "turn" || !s.settings.helper) return req;
        const events = h.deps.store.lineage(s.id);
        let i = events.length - 1;
        while (i >= 0 && (events[i]!.kind === "turn_start" || events[i]!.kind === "compaction" || (events[i]!.kind === "note" && !events[i]!.data.model) || (events[i]!.kind === "note" && events[i]!.data.memory))) i--;
        const last = events[i];
        if (last?.kind !== "user" || h.done.has(last.id)) return req;
        h.done.add(last.id);
        const began = performance.now();
        const n = h.note(s, events, String(last.data.text ?? ""), typeof last.data.ask === "string");
        const waitMs = performance.now() - began;
        const remembered = n ? /<remembered>\n[\s\S]*<\/remembered>/.exec(n.text)?.[0] : undefined;
        // Measured without content: what the block adds, and (at the turn's end) whether the reply named it.
        h.meter.record(s.id, "helper", remembered
          ? { outcome: "added", text: remembered, facts: n!.recalled.map((r) => ({ names: [r.key, ...r.aliases, r.key.split(".").at(-1)!], text: r.value })), repeats: n!.repeats, waitMs }
          : { outcome: "empty", repeats: n?.repeats ?? 0, waitMs });
        if (!n) return req;
        h.markFed(n.told);
        const recalled = n.recalled.map((r) => r.key);
        if (recalled.length) h.records.touch(recalled);
        const hooks = [n.told.length && "digest", (recalled.length || n.hints.length) && "remembered", typeof last.data.ask === "string" && "ask"].filter(Boolean);
        const ev = h.deps.store.append(s.id, "note", { text: n.text, model: true, memory: { source: "helper", hooks }, helper: { recall: recalled, hints: n.hints, events: n.told.length } });
        h.deps.bus.emit({ t: "event", event: ev });
        return { ...req, messages: toMessages(h.deps.store.lineage(s.id)) };
      },
    });
    this.cards.install();
    this.off.push(() => this.cards.stop());
    // The turn of a question asked on a phone only reads (ask.ts).
    perm.gate?.toolLimits.set("helper-ask", (s) => (s.settings.helper ? (tool) => askRefusal(this.deps.store.lineage(s.id), tool) : undefined));
    this.off.push(() => perm.gate?.toolLimits.delete("helper-ask"));
    this.off.push(this.deps.bus.on((f) => {
      try {
        if (f.t === "feature" && f.name === "automation" && f.data?.kind === "alert") this.onAlert(f.data.data as alerts.Alert);
        else if (f.t === "session" && !f.deleted && f.session.settings.helper) this.adoptTitle(f.session);
      } catch (e) {
        this.deps.errors.capture("server", e, { at: "helper event" });
      }
    }));
    // Failures as they are captured: a frame of the bus also says a row was read, healed or resolved.
    this.off.push(this.deps.errors.onCapture((c) => {
      try { if (spikeCounts(c)) this.onError(c); } catch (e) { this.deps.errors.capture("server", e, { at: "helper event" }); }
      try { this.looks.note(c); } catch (e) { this.deps.errors.capture("server", e, { at: "helper look" }); }
    }));
    // Its notifications carry its picture.
    alerts.alertIcon.of = (id) => (this.isHelper(id) ? this.avatarFile()?.path : undefined);
    this.off.push(() => { alerts.alertIcon.of = undefined; });
    // A rename of its conversation made while no daemon of this build ran.
    const own = this.session();
    if (own) this.adoptTitle(own);
    this.start();
    // A wake a restart cut short is scheduled again.
    if (this.unfed().some((e) => e.level === "wake")) this.schedule();
  }

  private onAlert(a: alerts.Alert) {
    if (this.isHelper(a.session_id)) {
      // The helper's own reply to a digest is not news for the inbox.
      if (a.kind === "finished") {
        const s = this.session();
        const evs = s ? lineage(this.deps.store.events(s.id), s.head) : [];
        if (evs.findLast((e) => e.kind === "user")?.data.kind === "helper_digest") alerts.markRead({ ids: [a.id] });
      }
      return;
    }
    // A session another harness runs is the owner's alone, its cards too while Keel answers it in place: none of its
    // words reach the helper (src/core/outside.ts).
    if (a.session_id && isOutside(this.deps.store.session(a.session_id))) return;
    const level = levelOfAlert(a.kind, a.data, alerts.LONG_TURN_MS);
    if (!level) return;
    // A frame is not an event: a delivery, a mark or a card put back at a restart is the same alert again.
    if (!this.state().on || !this.session() || !isNews(this.deps.store.db, a)) return;
    const who = a.data?.child_title ? ` (agent ${a.data.child_title})` : "";
    // An approval card says who answers it (cards.ts): the owner, by its class, or the helper, which was sent it whole.
    const card = a.kind === "approval" && typeof a.data?.approval_id === "string" ? this.cards.said(a.data.approval_id) : undefined;
    this.record(a.kind, a.session_id, `${a.title}${who}`, card ? `${a.body} (${card.words})` : a.body, level, !!card?.sent);
  }

  private onError(err: { session_id?: string; turnSession?: string; context?: unknown }) {
    if (this.isHelper(err.session_id) || this.isHelper(err.turnSession) || isNotice(err)) return;
    const r = spike(this.errTimes, Date.now(), SPIKE_WINDOW_MS, SPIKE_COUNT);
    this.errTimes = r.times;
    if (!r.spiked) return;
    const recent = this.deps.store.errors(20, { resolved: false }).filter((e) => Date.now() - e.ts < SPIKE_WINDOW_MS && !isNotice(e)).slice(0, 3);
    this.record("error_spike", null, `${SPIKE_COUNT} or more failures in ${SPIKE_WINDOW_MS / 60_000} minutes`, recent.map((e) => e.message.split("\n")[0]!.slice(0, 120)).join("; "), "wake");
  }

  private start() {
    if (this.mailTimer) clearInterval(this.mailTimer);
    this.mailTimer = null;
    const st = this.state();
    if (!st.on || !st.mail_every_min) return;
    this.mailTimer = setInterval(() => { this.runMailCheck(); }, st.mail_every_min * 60_000);
    // The first look soon after start, so a fresh daemon has its baseline.
    setTimeout(() => this.runMailCheck(), 15_000);
  }

  runMailCheck() {
    if (this.checking) return this.checking;
    this.checking = this.checkMail()
      .catch((e) => { this.deps.errors.capture("server", e, { at: "helper mail check" }); return { new: 0, important: 0 }; })
      .finally(() => { this.checking = null; });
    return this.checking;
  }

  stop() {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    if (this.mailTimer) clearInterval(this.mailTimer);
    this.wakeTimer = this.mailTimer = null;
    this.looks.stop();
    for (const f of this.off) f();
    this.off = [];
  }
}
