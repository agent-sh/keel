// Starting the daemon: `keel serve`, and the daemon a client command starts in
// its own process when none answers (runMode.client).
import { outsideSources } from "../core/outside.ts";
import { buildBareIndex } from "./index-build.ts";
import { sleptIn } from "../admin/stall.ts";
import { watchWake } from "../providers/wake.ts";
import { endStreams } from "./streams.ts";
import { setGitViews } from "../core/git.ts";
import { setOwnTemp } from "../core/temp.ts";
import { join, resolve } from "node:path";
import { defaultStateDir } from "../core/paths.ts";
import { owedAtStop, startNotes, STORE_PASSES } from "../admin/daemon.ts";
import { acquireLock, recordUrl } from "../core/daemon-lock.ts";
import { undoCutRestore } from "../admin/storage.ts";
import { parseBind } from "../core/bind.ts";
import { Bus } from "../core/bus.ts";
import { ErrorTracker } from "../core/errors.ts";
import { runMode } from "../core/runmode.ts";
import { type Checkpointer, startCheckpointer } from "../core/checkpoint.ts";
import { Store, STORE_REFUSES } from "../core/store.ts";
import { storeLocked, storeLockedOff } from "../core/store-files.ts";
import { Engine } from "../engine/turn.ts";
import { Providers } from "../providers/registry.ts";
import { routeRefusals } from "../providers/route-refusals.ts";
import { addAdmission } from "./admission.ts";
import { watchSessionCallers } from "./caller.ts";
import { listReach } from "../automation/api-grant.ts";
import { serve, type Deps } from "./app.ts";
import { readsOf } from "./reads.ts";
import { routeModules } from "./routes/index.ts";
import { portHolder, waitForLeaving } from "../core/daemon-lock.ts";
import { relayDiagnostics } from "./diagnostics.ts";
import { beginLife, endLife, lifeListening, Restarts } from "../admin/life.ts";
import { drainLine, exitLine, providersLine, say } from "../admin/daemon-log.ts";
import { installLogs } from "../admin/logs.ts";
import { during as spanning } from "../admin/activity.ts";
import { beginWatch, during, timed } from "../admin/stall.ts";
import { newestTurn } from "../admin/marks.ts";
import { originOf } from "../admin/timeline-rows.ts";
import { startMark, startTraceBegin } from "../core/start-trace.ts";
import { tendSandboxes } from "../safety/sandbox-view.ts";
import { keepSliceFor } from "../tools/jobs.ts";

export { defaultStateDir };

// What a session went on with when the turn a restart cut was not the one
// continued: its newer turn and who started it, or why nothing could go on.
// Nothing when the session is as the cut left it.
function wentOn(store: Store, engine: Engine, sessionId: string, cutTurn: string): string | undefined {
  const s = store.session(sessionId);
  if (!s) return "not continued: its session was deleted";
  const newest = newestTurn(store, sessionId);
  if (!newest || newest.id === cutTurn) return s.archived ? "not continued: its session was archived" : engine.isRunning(sessionId) ? "went on: a turn is starting in it" : undefined;
  // The prompt before the newer turn's start, past the notes between, says who started it.
  let e = store.event(newest.id);
  for (let hops = 0; e?.parent && hops < 32; hops++) {
    e = store.event(e.parent);
    if (!e || (e.kind !== "note" && e.kind !== "compaction")) break;
  }
  return `went on in a turn started by ${e?.kind === "user" ? originOf(e.data).words : "something else"}`;
}

export type Started = { url: string; stateDir: string; engine: Engine; stop: (drainMs?: number) => Promise<void> };

export async function startDaemon(opts: { stateDir?: string; bind: string; workspace?: string; dev?: boolean; client?: boolean }): Promise<Started> {
  runMode.client = !!opts.client;
  startTraceBegin();
  const stateDir = resolve(opts.stateDir ?? defaultStateDir());
  keepSliceFor(stateDir);
  const bind = parseBind(opts.bind);
  if ("error" in bind) throw new Error(bind.error);
  const { hostname, port } = bind;
  // Once per process (a hot reload serves the same port again): a port that
  // something already answers on is refused, after a restart's old daemon is
  // gone and one that was killed has left.
  if (!(globalThis as { __keelEngine?: unknown }).__keelEngine && port !== 0) {
    waitForLeaving(stateDir);
    const holder = await portHolder(hostname, port);
    if (holder) {
      console.error(`keel: ${opts.bind} is already in use by ${holder}; pick another --bind or stop it first`);
      process.exit(1);
    }
  }
  // The state folder is claimed before anything of it is opened: a second
  // daemon on it stops here, with the database untouched.
  acquireLock(stateDir);
  if (opts.client) installLogs(stateDir);
  startMark("claim");
  const cut = undoCutRestore(stateDir);
  if (cut === "undone") console.error(`keel: a restore of a backup into ${stateDir} was cut part way. It was undone: the state is the one before it.`);
  if (cut === "unreadable") console.error(`keel: restore.pending in ${stateDir} could not be read, so nothing was undone: the state is as it was found. The file is now restore.pending.unreadable, and what a restore moved aside is in the before-restore folders.`);
  // How the daemon before this one ended, read before this one leaves its own
  // sign of life. A command's own daemon is not the machine's: it keeps none.
  const life = opts.client ? undefined : beginLife(stateDir);
  // The daemon's git calls keep their views of repositories here, where a confined command cannot write.
  setGitViews(stateDir);
  // What the sandboxes keep on disk is tended now and daily, off the loop (src/safety/sandbox-view.ts): the folders
  // of repositories that are gone, temp files and cache layers past their age.
  if (!opts.client) { void tendSandboxes(); setInterval(() => void tendSandboxes(), 86_400_000).unref?.(); }
  const store = new Store(stateDir);
  setOwnTemp(stateDir);
  startMark("store");
  // What a model route was found to refuse (a system message among the turns) lasts across restarts.
  if (!opts.client) routeRefusals.attach(store);
  const bus = new Bus();
  const errors = new ErrorTracker(store, bus);
  errors.installGlobal();
  startMark("errors");
  // The log is synced and checkpointed on a thread, not in the commit that
  // fills it (a hot reload's old store gives its thread up first).
  // A session that is not in memory has its pages read by the read thread before the loop reads them.
  store.offLoop = (sql, params) => readsOf(store).readAhead(sql, params);
  store.readOff = (sql, params) => readsOf(store).rowsOff<any>(sql, params);
  store.readLater = (sql, params) => readsOf(store).rowsLater<any>(sql, params);
  // A side row that could not be written is a gap in a ledger: said once a kind, never a failure of a turn.
  store.sideFailed = (e, what) => errors.capture("server", e, { at: "a side write", what });
  store.timed = timed;
  // A daemon that ends writes what waits first, however it ends short of a kill.
  process.once("exit", () => { try { store.side.flush(); } catch {} });
  // And a compaction has its summary checked against the whole conversation there, not on the loop.
  store.settleOff = (ask) => readsOf(store).run("compact.settle", ask);
  // And compaction by price reads its forecast's ledger there.
  store.priceFactsOff = (a) => readsOf(store).run("compact.priceFacts", a);
  // (What the store has to say of writes it owes and could not keep.)
  store.owedSaid = (e) => void errors.capture("server", e, { at: "owed writes" });
  // The daemon's lock on its store, looked at in the kernel's table twice a
  // minute: a lock that is gone (some code of this process closed a
  // descriptor of keel.db: src/core/store-files.ts) is said once, loudly.
  if (storeLocked(stateDir)) {
    let looking = false;
    const watch = setInterval(() => {
      if (looking) return;
      looking = true;
      void storeLockedOff(stateDir).then((held) => {
        if (held !== false) return;
        clearInterval(watch);
        errors.capture("server", new Error("The daemon no longer holds its lock on its store (keel.db): something in this process opened the file outside SQLite and closed it. Until the daemon is restarted, another program that opens the store read-write and closes it can remove the store's log, and what is written after that is lost. Restart the daemon now (keel restart)."), { at: "store lock" });
      }).finally(() => { looking = false; });
    }, 30_000);
    watch.unref?.();
  }
  const threads = globalThis as { __keelCheckpointer?: Checkpointer; __keelSeal?: { store: typeof store } };
  // As the process exits its log is closed where it was read to, so the next start's backups can still
  // tell which pages changed (Store.sealLog). One listener for the process: a reload names the new store.
  if (threads.__keelSeal) threads.__keelSeal.store = store;
  else {
    const seal = (threads.__keelSeal = { store });
    process.once("exit", () => seal.store.sealLog());
  }
  // A sleep of the machine leaves dead connections in the pool of model requests: noticed on the tick, purged (providers/wake.ts).
  watchWake();
  threads.__keelCheckpointer?.stop();
  const checkpointer = (threads.__keelCheckpointer = startCheckpointer(store, (e, group) => {
    errors.capture("server", e, { at: "checkpoint thread" }, group ? { group } : {});
    // The page's band about the store's disk: told at each change (it reads the same from /api/bootstrap when it opens).
    bus.emit({ t: "feature", name: "store", data: threads.__keelCheckpointer?.said ?? null });
  }));
  // A disk that is slow (writes wait seconds for the log's restart) is said the same way, and a stall in such a wait is named by it.
  checkpointer.onChange = () => bus.emit({ t: "feature", name: "store", data: checkpointer.said });
  checkpointer.onWait = (label, ms) => sleptIn(label, ms);
  // With the store's disk not answering and its log at the ceiling the store takes no writes
  // (src/core/checkpoint.ts): what would write is turned away at the door, with why.
  // What stops work or answers what waits is taken all the same (STORE_PASSES): a stop, a card's
  // answer, a job's stop, a drain or a restart. Those act in memory and owe their writes.
  // A request from a session's own command has that session's authority only (peer-scope.ts).
  // (Asked when a session's command calls: the grants are the agents module's, its table made after this line runs.)
  // And a session another harness runs exists for the owner only (peer-scope.ts blindTo): one indexed read by its id.
  const outsideOne = store.db.query<{ x: number }, [string]>("SELECT 1 AS x FROM sessions WHERE id = ? AND outside IS NOT NULL");
  // (An id of the agent view's, <harness>:<its own id>, names one by its source: peer-scope.ts namedSessions.)
  watchSessionCallers((id) => listReach(store.db, id), (id) => (id.includes(":") ? outsideSources(store.db).has(id) : !!outsideOne.get(id)));
  addAdmission((req, path) => {
    if (!checkpointer.refusing || req.method === "GET" || req.method === "HEAD" || STORE_PASSES.test(path)) return;
    return Response.json({ error: checkpointer.refusalSays ?? STORE_REFUSES, store_refusing: true }, { status: 503 });
  });
  // What the daemon before this one owed its store was made when the store opened (Store.applyOwed);
  // what it left to be said (a restart that made no backup, a write it could not keep) is said now,
  // in Errors. (Its words came in the store's file, and with the process when it started this one.)
  // After the checkpoint thread has the log: a row written before that could copy, on the loop, the
  // long log a daemon whose disk did not answer left.
  {
    const before = store.owedAtStart;
    let handed: unknown = [];
    try { handed = JSON.parse(process.env.KEEL_START_NOTES ?? "[]"); } catch {}
    delete process.env.KEEL_START_NOTES;
    const notes = new Set([...(before?.notes.map((n) => n.text) ?? []), ...(Array.isArray(handed) ? handed.filter((n): n is string => typeof n === "string") : [])]);
    startNotes.length = 0;
    startNotes.push(...notes);
    if (before?.made) console.log(`[store] ${before.made} write${before.made === 1 ? "" : "s"} the daemon before this one owed ${before.made === 1 ? "was" : "were"} made at this start`);
    for (const n of notes) errors.capture("server", new Error(n), { at: "the daemon before this one" });
    // (A word about the file itself is a sentence of its own; the rest are writes that were not made, each with why.)
    for (const f of before?.failed ?? []) {
      const file = /^(?:the file of owed writes|\d+ lines? of the file of owed writes)/.test(f);
      errors.capture("server", new Error(file ? `At this start, ${f}.` : `A write the daemon before this one owed was not made at this start (${f}).`), { at: "the daemon before this one" });
    }
  }
  startMark("log thread");
  const providers = new Providers(stateDir, {
    capture: (source, e, ctx, at) => errors.capture(source, e, ctx, at),
    recover: (group, legacyListingAuthFor) => errors.recoverGroup("provider", group, legacyListingAuthFor),
  });
  startMark("providers");
  const engine = new Engine(store, bus, providers, errors, join(stateDir, "spill"));
  startMark("engine object");
  engine.wentDown = life?.before?.down_ms;
  // Before any module: the turns this start finds cut are recorded whoever closes them.
  const restarts = life ? new Restarts(store, life) : undefined;
  startMark("restart record");
  const g = globalThis as { __keelEngine?: Engine; __keelStopDiagnostics?: () => void };
  // A hot reload builds a new engine in the same process: the old one parks its turns first.
  // It is replaced first, so a turn the old one would start meanwhile starts here.
  const old = g.__keelEngine;
  g.__keelStopDiagnostics?.();
  g.__keelEngine = engine;
  if (old) {
    await old.drain(0);
    endStreams();
  }
  const diagnosticSession = !opts.client && process.env.KEEL_DIAGNOSTIC_SESSION?.trim();
  const stopDiagnostics = diagnosticSession ? relayDiagnostics({ store, bus, errors, engine }, diagnosticSession) : undefined;
  g.__keelStopDiagnostics = stopDiagnostics;
  providers.start();
  process.on("exit", () => providers.plugins.killAll());
  startMark("engine");
  const deps: Deps = { store, bus, engine, providers, errors, workspace: resolve(opts.workspace ?? process.cwd()), ...(opts.client ? {} : { boot: {} }) };
  const server = serve(
    deps,
    { hostname, port, development: opts.dev },
    routeModules,
  );
  const url = server.url.href.replace(/\/+$/, "");
  startMark("routes and listen");
  recordUrl(stateDir, url, !!opts.client);
  // It answers from here on: its sign of life says so, and only now is a late
  // timer a stall (the start-up before this is not one).
  lifeListening();
  beginWatch();
  // A client's daemon recovers nothing; the sessions the last daemon left
  // working are idle again, as no turn runs in them.
  if (opts.client) for (const id of store.bootWorking) store.bootSettled(id);
  // The modules close crash-cut turns before engine recovery and must see their adopted jobs.
  const jobs = deps.boot?.jobs;
  if (!opts.client) {
    providers.models().then(async () => {
      // One line of what the first listing found: the providers with credentials and their models, and the ones whose listing failed.
      // A key nobody has looked for yet counts as there: the line waits for the look, a bounded time.
      await providers.looked(15_000);
      // Once a process: a hot reload lists again and has nothing new to say.
      const said = globalThis as { __keelProvidersSaid?: boolean };
      if (said.__keelProvidersSaid) return;
      said.__keelProvidersSaid = true;
      const count = new Map<string, number>();
      for (const m of providers.current()) count.set(m.provider, (count.get(m.provider) ?? 0) + 1);
      const all = providers.statuses();
      const failed = all.filter((s) => s.available && providers.listing(s.id).state === "failed").map((s) => s.id);
      say(providersLine({ available: all.filter((s) => s.available && !failed.includes(s.id)).map((s) => ({ id: s.id, models: count.get(s.id) ?? 0 })), failed, unset: all.filter((s) => !s.available).length }));
    }).catch((e) => errors.capture("provider", e, { at: "startup listing" }));
    // Turns the last daemon left open or parked continue; a model whose provider is
    // still starting (a plugin) is waited for, up to a minute.
    // (Also a span of the activity record, with its parts inside engine.recover: a memory step names which.)
    void (jobs ?? Promise.resolve()).then(() => {
      if (deps.boot) deps.boot.jobs = undefined;
      return spanning("start", () => during("the start's recovery", engine.recover(store.bootWorking, async (model) => {
        for (let i = 0; ; i++) {
          try { await providers.resolve(model); return; } catch (e) { if (i >= 12) throw e; }
          await Bun.sleep(5_000);
        }
      }, () => { store.serving = true; })), "the start's recovery");
    }).catch((e) => errors.capture("server", e, { at: "recover" }))
      // Every cut turn is decided: one that nobody settled went on by other means when its session has a newer turn.
      .then(() => timed(() => "settling the restart record", () => restarts?.finish((id, cut) => wentOn(store, engine, id, cut.turn_event)), false, "startup restart record"))
      .catch((e) => errors.capture("server", e, { at: "restart record" }));
  }
  if (opts.client) store.serving = true;
  if (!opts.client) {
    // The sessions used in the last hour have their rows brought into memory, off the loop and one
    // after another: after a start nothing is, and the first reader that cannot wait (a report sent
    // into a session, a hook at a turn's end) would read its session whole where the loop waits.
    // A store from before the index of its events' rows has it built now, with the daemon answering (index-build.ts).
    const indexed = store.indexOwed
      // (Begun once the caller has said that the daemon listens: its lines follow that one.)
      ? spanning("start", () => during("building the index of the events' rows", new Promise((r) => setTimeout(r, 0)).then(() => buildBareIndex(store, readsOf(store), checkpointer))), "building the index of the events' rows").catch((e) => void errors.capture("server", e, { at: "building the index of the events' rows" }))
      : undefined;
    void spanning("start", () => during("the start's pass bringing the rows of sessions used in the last hour into memory", (async () => {
      // (After that build: without the index a session's rows are read with their bodies.)
      await indexed;
      const recent = timed(() => "finding the sessions to warm at startup", () =>
        store.db.query<{ id: string }, [number]>("SELECT id FROM sessions WHERE archived = 0 AND updated >= ? ORDER BY updated DESC LIMIT 200").all(Date.now() - 3_600_000), false, "startup warm pass");
      for (const { id } of recent) {
        const kept = store.keptEvents();
        if (kept.bytes > kept.budget / 2) break;
        await spanning("start", () => store.warm(id, false, 0, true), "the start's warm pass: a session's rows");
        await new Promise((r) => setImmediate(r));
      }
    })()), "the start's warm pass over the sessions used in the last hour").catch((e) => errors.capture("server", e, { at: "warming recent sessions" }));
    // It reads the context of every session used in the last hour, an await a session.
    void providers.models().then(() => spanning("start", () => during("the start's pass over the sessions used in the last hour (idle compaction)", engine.resumeIdle()), "the start's idle compaction pass")).catch((e) => errors.capture("server", e, { at: "idle compaction" }));
  }
  const stop = async (drainMs = 0) => {
    stopDiagnostics?.();
    // (While the store takes no writes the recovery waits for it: the stop does not, and the next start recovers.)
    let recovered = !jobs;
    void jobs?.finally(() => { recovered = true; });
    while (!recovered && !store.refusing) await Bun.sleep(10);
    // The stop's two lines in the log: what it waits for, and what it parked.
    const running = store.db.query<{ id: string }, []>("SELECT id FROM sessions").all().filter((r) => engine.isRunning(r.id)).length;
    const up = Date.now() - ((globalThis as { __keelStarted?: number }).__keelStarted ?? Date.now());
    say(drainLine({ restart: false, running, timeoutMs: drainMs, reason: "a stop signal" }));
    let parked = 0;
    const off = bus.on((f) => { if (f.t === "event" && f.event.kind === "turn_end" && f.event.data?.reason === "restart") parked++; });
    await engine.drain(drainMs).catch((e) => errors.capture("server", e, { at: "drain" }));
    off();
    say(exitLine({ restart: false, parked, upMs: up }));
    providers.shutdown();
    // The thread's connections close first: the daemon's is then the last, and its close empties the log.
    await checkpointer.close().catch((e) => errors.capture("server", e, { at: "closing the checkpoint thread" }));
    // What the store still owes is in its file for the next start; what could not be kept there is said.
    for (const n of (await owedAtStop(store, "stop")).notes) console.error(`[daemon] ${n}`);
    // Said so at the next start: a signal from outside stopped it, nobody asked Keel to.
    endLife("signal");
    server.stop(true);
  };
  // (Last: with still no room for what the daemon before this one owed, the store takes no writes from here, and a start cut by that would not run.)
  store.makeEarlier();
  return { url, stateDir, engine, stop };
}
