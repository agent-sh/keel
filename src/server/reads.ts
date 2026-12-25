// Heavy reads off the loop. A report over the whole ledger, a search that
// ranks every match or a sum over every event is one long SQLite call: on the
// daemon's own connection it stops every session's stream for as long as it
// runs. Here such a read runs on a thread with a read-only connection of its
// own, and the loop only posts the question and takes the answer.
//
// The thread starts with the first read and ends a minute after the last, so
// an idle daemon holds neither it nor its page cache. Where the thread cannot
// run (it does not start, or dies before its first answer), reads run on the
// loop, as before.
import type { Store } from "../core/store.ts";
import { storePath } from "../core/store-files.ts";
import { tasks, type TaskName, type Tasks } from "./read-tasks.ts";
import { begin, duringSync } from "../admin/activity.ts";
import { labelText } from "../core/statement-label.ts";

declare const __KEEL_READS_JS__: string | undefined;

// How long the thread stays after its last read.
const IDLE_MS = 60_000;

// The thread's program: bundled into the binary as text (scripts/build.ts),
// the source file when running from source.
let program: string | undefined;
function programUrl(): string {
  if (program) return program;
  return (program = typeof __KEEL_READS_JS__ === "string"
    ? URL.createObjectURL(new Blob([__KEEL_READS_JS__], { type: "application/javascript" }))
    : new URL("./reads-worker.ts", import.meta.url).href);
}

type Waiting = { resolve: (v: any) => void; reject: (e: Error) => void; name: TaskName; args: unknown; due: ReturnType<typeof setTimeout> };
type Args<K extends TaskName> = Parameters<Tasks[K]>[1];
type Result<K extends TaskName> = Awaited<ReturnType<Tasks[K]>>;

// A read with no answer after this long is over: its thread is taken to be
// stuck and is ended. The longest read known, the sum over every event of a
// store of several gigabytes read from a cold disk, takes a minute or two.
const DEADLINE_MS = 5 * 60_000;
// How long a caller waits for a read made ahead of its own (readAhead)
// before it reads for itself. The longest such read is a session of tens of
// thousands of events from a cold disk, which takes the loop as long when
// the loop makes it.
const AHEAD_MS = 5_000;
// And how long when its read waits behind another read like it.
const AHEAD_QUEUED_MS = 300;
// And how long a caller waits for rows handed over (rowsOff) behind other reads like them: each is
// a part of a session, a few thousand rows or a run of bodies, and a dozen sessions may ask at once.
const ROWS_QUEUED_MS = 2_000;
// And how long a start waits for rows behind a report on the thread (rowsLater).
const LATER_MS = 10_000;

// A statement of `sql` is named by its label (src/core/statement-label.ts: no value of its text can be in it), so a
// memory step or a stall says which statement it was among the many that share this one task. Each text is labelled once.
const sqlNames = new Map<string, string>();
export function sqlName(args: unknown): string {
  const text = (args as { sql?: unknown } | undefined)?.sql;
  if (typeof text !== "string") return "sql";
  let n = sqlNames.get(text);
  if (n === undefined) {
    n = `sql ${labelText(text).slice(0, 120)}`;
    if (sqlNames.size >= 1000) sqlNames.clear();
    sqlNames.set(text, n);
  }
  return n;
}
export class Reads {
  private worker?: Worker;
  private waiting = new Map<number, Waiting>();
  private seq = 0;
  private idle?: ReturnType<typeof setTimeout>;
  // The thread has answered once: it works on this machine.
  private proved = false;
  // Reads asked, by where they ran (tests read it).
  readonly counts = { thread: 0, loop: 0 };

  // `thread` false: every read runs on the loop (unit tests of the routes).
  // `program`: another thread program than the daemon's own (a test's).
  constructor(private store: Pick<Store, "db" | "stateDir"> & { side?: { flush(): void } }, private thread = process.env.NODE_ENV !== "test", private program?: string, private deadlineMs = DEADLINE_MS) {}

  // Reads held back: a backup takes its snapshot with the write-ahead log
  // empty, and a read in flight on this thread's connection keeps the log
  // from being emptied (the backup would fall back to a whole copy). While
  // held, a read that is asked for waits; it starts when the hold is let go.
  private held?: Promise<void>;
  private drained: (() => void)[] = [];

  // Holds new reads back and waits for the ones in flight, at most `ms`
  // (a read can take minutes; the backup then goes on without the log
  // emptied and says so by what it writes). Returns what lets the reads go.
  async hold(ms: number): Promise<() => void> {
    while (this.held) await this.held;
    let release!: () => void;
    this.held = new Promise<void>((ok) => (release = ok));
    if (this.waiting.size) {
      await new Promise<void>((ok) => {
        const t = setTimeout(ok, ms);
        this.drained.push(() => { clearTimeout(t); ok(); });
      });
    }
    return () => { this.held = undefined; release(); };
  }
  private settled() {
    if (this.waiting.size) return;
    for (const f of this.drained.splice(0)) f();
  }

  // `events`: the read is of the events alone, which never wait to be written.
  run<K extends TaskName>(name: K, args: Args<K>, events = false): Promise<Result<K>> {
    if (this.held) return this.held.then(() => this.run(name, args, events));
    // The thread reads what is committed: the side rows that wait are written first (src/core/side.ts).
    if (!events) this.store.side?.flush();
    const w = this.thread ? this.start() : undefined;
    if (!w) return new Promise((resolve) => resolve(this.onLoop(name, args) as Result<K>));
    this.counts.thread++;
    clearTimeout(this.idle);
    // What the thread read, for the memory step or the stall that a report names (src/admin/activity.ts).
    const end = begin("read", () => `read on the thread: ${name === "sql" ? sqlName(args) : name}`);
    return new Promise<Result<K>>((resolve, reject) => {
      const id = ++this.seq;
      const due = setTimeout(() => this.ended(w, `no answer in ${this.deadlineMs >= 1000 ? `${Math.round(this.deadlineMs / 1000)} s` : `${this.deadlineMs} ms`}`, id), this.deadlineMs);
      due.unref?.();
      this.waiting.set(id, { resolve, reject, name, args, due });
      w.postMessage({ id, name, args });
    }).finally(end);
  }

  private onLoop(name: TaskName, args: unknown): unknown {
    this.counts.loop++;
    return duringSync("read", () => `read on the loop: ${name === "sql" ? sqlName(args) : name}`, () => (tasks[name] as (db: Store["db"], a: unknown) => unknown)(this.store.db, args));
  }

  // The rows of one statement.
  sql<T>(sql: string, params: (string | number | null)[] = []): Promise<T[]> {
    return this.run("sql", { sql, params }) as Promise<T[]>;
  }

  // The rows of one statement over the events, read on the thread and handed over, for a caller that
  // would otherwise read them on the loop (a session's rows, its event bodies before a turn reads them). Undefined
  // where no thread runs, or when it has not answered after `ms`: the caller then reads for itself.
  // Like a read made ahead, it is worth its wait only when the thread can take it now: behind a
  // report of seconds (or while reads are held back) it is not asked, and the caller reads for
  // itself at once, as it did before these reads were handed over. Behind reads like it (several
  // sessions brought in together) it is made, and waited for ROWS_QUEUED_MS at most.
  rowsOff<T>(sql: string, params: (string | number | null)[], ms = AHEAD_MS): Promise<T[] | undefined> {
    if (!this.thread || this.held || this.waiting.size > this.ahead || !this.start()) return Promise.resolve(undefined);
    if (this.ahead > 0) ms = Math.min(ms, ROWS_QUEUED_MS);
    this.ahead++;
    return new Promise<T[] | undefined>((ok) => {
      const t = setTimeout(() => ok(undefined), ms);
      t.unref?.();
      (this.run("sql", { sql, params }, true) as Promise<T[]>).then((rows) => { clearTimeout(t); ok(rows); }, () => { clearTimeout(t); ok(undefined); }).finally(() => { this.ahead--; });
    });
  }

  // The rows of one statement for a caller that is owed nothing in a hurry (the start's passes): it
  // goes behind whatever the thread is reading, a report of seconds included, and is waited for `ms`
  // (a long wait: the loop reads for itself after it, where it would hold everyone). Undefined where
  // no thread runs.
  rowsLater<T>(sql: string, params: (string | number | null)[], ms = LATER_MS): Promise<T[] | undefined> {
    if (!this.thread || !this.start()) return Promise.resolve(undefined);
    return new Promise<T[] | undefined>((ok) => {
      const t = setTimeout(() => ok(undefined), ms);
      t.unref?.();
      (this.run("sql", { sql, params }, true) as Promise<T[]>).then((rows) => { clearTimeout(t); ok(rows); }, () => { clearTimeout(t); ok(undefined); });
    });
  }

  // A read whose answer nobody needs: it is made so the pages it touches
  // are in the operating system's memory when the loop reads them next (a
  // session about to be brought into memory). It is worth a wait only when
  // the thread can take it now: one that is busy with a report of seconds
  // would keep a first prompt waiting for nothing, and where no thread runs
  // the loop would read the same pages twice. So it is made when the thread
  // runs and has nothing in flight but reads like this one, and skipped
  // otherwise. Resolves when the read is done, at once when it is skipped,
  // and after `ms` at the latest (the caller then reads for itself, while
  // the thread's read still brings pages in). One that queues behind
  // another read like it (several sessions first used together) is still
  // made, and waited for AHEAD_QUEUED_MS at most: the one before it may be
  // a session of tens of thousands of events, and a small session's own
  // read is over long before that. Never rejects.
  private ahead = 0;
  readAhead(sql: string, params: (string | number | null)[], ms = AHEAD_MS): Promise<void> {
    if (!this.thread || this.held || this.waiting.size > this.ahead || !this.start()) return Promise.resolve();
    if (this.ahead > 0) ms = Math.min(ms, AHEAD_QUEUED_MS);
    this.ahead++;
    const read = this.sql(sql, params).then(() => {}, () => {}).finally(() => { this.ahead--; });
    return new Promise<void>((ok) => {
      const t = setTimeout(ok, ms);
      t.unref?.();
      void read.then(() => { clearTimeout(t); ok(); });
    });
  }

  private start(): Worker | undefined {
    if (this.worker) return this.worker;
    let w: Worker;
    try {
      w = new Worker(this.program ?? programUrl());
    } catch {
      this.thread = false;
      return undefined;
    }
    (w as Worker & { unref?: () => void }).unref?.(); // the thread never holds the process open
    w.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { id: number; value?: unknown; error?: { message: string; stack?: string } };
      const p = this.waiting.get(m.id);
      if (!p) return;
      this.proved = true;
      this.waiting.delete(m.id);
      clearTimeout(p.due);
      if (m.error) p.reject(Object.assign(new Error(m.error.message), m.error.stack ? { stack: m.error.stack } : {}));
      else p.resolve(m.value);
      this.settled();
      if (!this.waiting.size) this.rest();
    };
    // The thread is gone: it threw, it ended by itself, or a read got no answer.
    w.onerror = (ev: ErrorEvent) => this.ended(w, ev.message);
    w.addEventListener("close", () => this.ended(w, "it ended"));
    w.postMessage({ open: storePath(this.store.stateDir) });
    return (this.worker = w);
  }

  // The thread `w` serves no more reads. One that had answered before is
  // started again by the next read, and what waited on it fails. One that
  // never answered does not work here: what waited is read on the loop, and
  // so is every read after. Called once a thread: by its error, its end or a
  // read's deadline, whichever comes first (ending it here raises the others).
  // `late`: the read whose deadline it was. Its error alone has the code "read_silent", so a caller knows not to make it
  // on the loop; the ones that waited behind it may be short.
  private ended(w: Worker, why: string, late?: number) {
    if (this.worker !== w) return;
    this.worker = undefined;
    w.terminate();
    const waited = [...this.waiting];
    this.waiting.clear();
    this.settled();
    if (!this.proved) this.thread = false;
    for (const [id, p] of waited) {
      clearTimeout(p.due);
      if (this.proved) { p.reject(Object.assign(new Error(`the read thread failed: ${why}`), id === late ? { code: "read_silent" } : {})); continue; }
      try { p.resolve(this.onLoop(p.name, p.args)); } catch (e) { p.reject(e as Error); }
    }
  }

  private rest() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), IDLE_MS);
    this.idle.unref?.();
  }

  // Ends the thread (the next read starts another). Reads still waiting fail.
  close() {
    clearTimeout(this.idle);
    const w = this.worker;
    this.worker = undefined;
    w?.terminate();
    for (const p of this.waiting.values()) {
      clearTimeout(p.due);
      p.reject(new Error("the read thread was closed"));
    }
    this.waiting.clear();
    this.settled();
  }
}

const pools = new WeakMap<object, Reads>();
// The store's read thread (one a store).
export function readsOf(store: Pick<Store, "db" | "stateDir"> & { side?: { flush(): void } }): Reads {
  let r = pools.get(store);
  if (!r) pools.set(store, (r = new Reads(store)));
  return r;
}
