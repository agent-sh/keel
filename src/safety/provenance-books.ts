// The provenance books of the sessions (provenance.ts), and what the gate asks of them: the first sighting of a
// target over a session and the sessions above it, whether the owner has since answered for it, and whether the
// workspace held it before.
import type { Store } from "../core/store.ts";
import type { Session } from "../core/types.ts";
import { git, gitNames } from "../core/git.ts";
import { groupOf } from "./addresses.ts";
import { importOf } from "./imported.ts";
import {
  FOLLOWED_MAX, ProvenanceBook, agentsIn, extractTargets, hostOfRemote, hostTarget, held, inputTargets, linksFollowed, wholeTargets, withOwn,
  type Hit, type Origin, type Reach, type Sightings, type SourceOf, type Target,
} from "./provenance.ts";

const MAX_BOOKS = 1024;
// The most sightings a plan carries to a fresh session; past it the fresh session's book is unbounded.
const MAX_CARRIED = 5000;
const SHORT_SCRIPT = 16_384;
// The files of the repository looked into for a name, and how many of them at once.
const NAMING = 2_000;
const NAMING_STEP = 200;
const GIT_MS = 3_000;
// What may stand right before a name a file writes whole: the start of the line or a character no name holds, and behind
// that a dot (`.acme.com`), emphasis (`_acme.com_`), dashes (`<!--acme.com-->`) or a short option (`-hacme.com`); a
// wildcard, a shell's default (`${API:-acme.com}`), an escape in a string (`\nacme.com`, but not the share `\\nacme.com`), an
// escaped mark of a URL (`%2F`, `\u002F`). A letter of a script other than a host's is no part of it: Chinese and
// Japanese put no blank around a name.
const PART = String.raw`\p{Script=Latin}0-9_.\-`;
const BEFORE = new RegExp(String.raw`(?:(?:^|[^${PART}+])(?:\.|_+|-+|-[a-z])?|[*]\.|\$\{\w+:?-|(?:^|[^\\])\\[nrt]|(?:%|\\u00|\\x)(?:0a|2[0278cf]|3[ac-e]|40))$`, "iu");
// And right after it: a dot that ends a sentence, emphasis, dashes with no name behind them (`acme.com--the best`).
const AFTER = new RegExp(String.raw`^(?:\.?_*(?:$|[^${PART}])|\.\.|--+(?![\w-]*\.\w))`, "u");
// (Enough of the text at each side of a name to tell.)
const EDGE = 256;

export class Provenance {
  private books = new Map<string, ProvenanceBook>();
  // The targets the owner answered a card for, by session: theirs from then on (a restart asks again).
  private cleared = new Map<string, Set<string>>();
  // The pages a session opened by following links since the owner's last message (`since`: its time), while the daemon runs.
  private followed = new Map<string, { since: number; n: number }>();
  // The agents whose reports were read, by agent id: the session each one is.
  private kids = new Map<string, string>();

  constructor(private store: Store, private source: SourceOf) {}


  // A session's book, taken up to its last event. The agent of each report in it is read just before the report, so the
  // report finds what its agent saw, however many agents the session started.
  private async bookOf(id: string, seen = new Set<string>()): Promise<ProvenanceBook> {
    seen.add(id);
    let b = this.books.get(id);
    if (!b) {
      if (this.books.size >= MAX_BOOKS) this.books.delete(this.books.keys().next().value!);
      const imp = importOf(this.store, id);
      this.books.set(id, (b = new ProvenanceBook(this.source, imp.until, (agent) => { const sid = this.kids.get(agent); return sid ? this.books.get(sid) ?? null : null; }, imp.own, imp.through)));
    }
    // A session not in memory is brought in, and the bodies of the events this book has not read are read, off the loop.
    if (this.store.session(id)) await this.store.warmBodies(id, b.seq + 1);
    // (The events are read a few at a time with a turn of the loop between: a session of big pages is not read in one stretch.)
    const events = this.store.events(id, b.seq);
    let from = 0;
    for (const [i, e] of events.entries()) {
      const agents: unknown[] = e.kind === "user" && e.data?.kind === "subagent" ? [e.data.agent_id] : e.kind === "tool_result" ? (e.data?.results ?? []).flatMap((r: any) => agentsIn(r?.content)) : [];
      for (const agent of agents) {
        if (typeof agent !== "string") continue;
        await b.take(events.slice(from, i));
        from = i;
        let sid: string | undefined;
        try { sid = this.store.db.query<{ session_id: string }, [string]>("SELECT session_id FROM agents WHERE id = ?").get(agent)?.session_id; } catch {} // no agents table
        if (!sid || !(this.books.has(sid) || this.store.session(sid))) continue; // the agent, or its session, is gone
        this.kids.set(agent, sid);
        if (!seen.has(sid)) await this.bookOf(sid, seen);
      }
    }
    await b.take(events.slice(from));
    return b;
  }

  // The session's book first, then those of the sessions above it.
  async chain(session: Session): Promise<{ ids: string[]; books: ProvenanceBook[] }> {
    const ids: string[] = [session.id];
    for (let up = session, n = 0; up.parent_id && n < 32; n++) { ids.push(up.parent_id); up = this.store.session(up.parent_id) ?? up; }
    const books: ProvenanceBook[] = [];
    for (const id of ids) books.push(await this.bookOf(id));
    return { ids, books };
  }

  // What outside content a session and the ones above it named, kept with a plan that goes on in a fresh session
  // (src/server/routes/plan.ts): the fresh session's book takes it from its first prompt, so a page's host stays held
  // there whatever becomes of the planning session.
  async outside(session: Session): Promise<Sightings> {
    const { ids, books } = await this.chain(session);
    const keys: Sightings["keys"] = [];
    const listed: Record<string, string[]> = {};
    let unbounded: string | undefined;
    for (const b of books) {
      for (const [key, o] of b.outsideKeys()) {
        if (keys.length >= MAX_CARRIED) { unbounded ??= "more outside content than a plan carries"; break; }
        keys.push(o.page ? [key, o.cls === "listed" ? "listed" : "outside", o.where.slice(0, 200), 1] : [key, o.cls === "listed" ? "listed" : "outside", o.where.slice(0, 200)]);
        const at = o.cls === "listed" ? b.listedAddresses(key) : [];
        if (at.length) listed[key] = at.slice(0, 64);
      }
      if (b.unbounded) unbounded ??= b.unbounded.where;
    }
    const began = this.began(session, ids, books);
    return { keys, listed, began, ...(unbounded ? { unbounded } : {}) };
  }

  // When the tree of sessions began, or the ones whose history it holds (a fork's source, a plan's session).
  private began(session: Session, ids: string[], books: ProvenanceBook[]): number {
    return Math.min(...ids.map((id) => this.store.session(id)?.created ?? session.created), ...books.map((b) => b.began));
  }

  clear(ids: string[], hits: Hit[]) {
    const set = this.cleared.get(ids[0]!) ?? new Set<string>();
    for (const h of hits) if (h.followed) this.followed.delete(ids[0]!); else set.add(h.target.key);
    this.cleared.set(ids[0]!, set);
    if (this.cleared.size > MAX_BOOKS) this.cleared.delete(this.cleared.keys().next().value!);
  }

  // The first sighting of a key over the chain: the owner's word wins, then a search result or a page's link, then other outside content.
  // What a session read that it could not keep whole: a target it has no sighting of may be one that was in it.
  private unread(books: ProvenanceBook[]): Origin | undefined {
    for (const b of books) if (b.unbounded) return b.unbounded;
    return undefined;
  }

  private lookup(books: ProvenanceBook[], key: string): Origin | undefined {
    let best: Origin | undefined;
    for (const b of books) {
      const o = b.get(key);
      if (!o) continue;
      // What the model spells after the book went unbounded may come from what was not kept: not a sighting of its own.
      if (o.model && b.unbounded && o.seq >= b.unbounded.seq) continue;
      if (o.cls === "owner") return o;
      // (A host that outside text named in one session and a search listed in another is the web's: a plain read of it goes on.)
      if (!best || (best.cls === "inside" && o.cls !== "inside") || (best.cls === "outside" && o.cls === "listed") || (best.cls === "listed" && best.page && o.cls === "listed" && !o.page)) best = o;
    }
    return best;
  }

  // Which scripts are worth reading as commands (a long one costs a stretch of the loop): one that names a host of a domain
  // outside content named, and a short shell script, which may run another. null: nothing from outside was read.
  async scripts(session: Session): Promise<((text: string, shell: boolean) => boolean) | null> {
    const { books } = await this.chain(session);
    if (!books.some((b) => b.hasOutside())) return null;
    if (this.unread(books)) return () => true;
    const domain = (t: Target) => t.kind === "host" ? groupOf(`https://${t.shown}`) : t.kind === "remote" ? groupOf(`https://${hostOfRemote(t.key)}`) : null;
    const named = new Set(books.flatMap((b) => b.outsideKeys().filter(([k]) => k.startsWith("host:")).map(([k]) => groupOf(`https://${k.slice(5)}`))));
    return (text, shell) => (shell && text.length <= SHORT_SCRIPT) || extractTargets(text).some((t) => { const d = domain(t); return !!d && named.has(d); });
  }

  // What of `reaches` is held. `dir`: where the call runs (for the repository's own remotes and branches).
  async hits(session: Session, reaches: Reach[], dir: string | null, now = Date.now()): Promise<{ hits: Hit[]; ids: string[] }> {
    const { ids, books } = await this.chain(session);
    if (!reaches.length || !books.some((b) => b.hasOutside())) return { hits: [], ids };
    // (The repository is asked as it was when the tree of sessions began: an agent's parent may have committed since.)
    const repo = dir && !session.machine ? new Repo(dir, this.began(session, ids, books), books.some((b) => b.redated)) : null;
    const own = books[0]!;
    const asked = (workspace: (t: Target) => boolean) => held(
      reaches,
      (key) => this.lookup(books, key),
      (key) => ids.some((id) => this.cleared.get(id)?.has(key)),
      workspace,
      (key, pathq, exact) => books.some((b) => b.covers(key, pathq, exact)),
      () => this.unread(books),
      (host, brought) => {
        if (brought && books.some((b) => b.owns(host))) return undefined;
        for (const b of books) { const x = b.sibling(host, brought); if (x) return x; }
        return undefined;
      },
    );
    // What is held before the repository is asked; it is asked (off the loop) only for those.
    const maybe = asked(() => false);
    if (!maybe.length) return { hits: await this.follow(ids[0]!, reaches, books, repo), ids };
    if (!repo) return { hits: withOwn(maybe, books), ids };
    const mine = new Map<string, boolean>();
    for (const h of maybe) mine.set(h.target.key, await repo.holds(h.target, own) || (!!h.domain && await repo.holdsDomain(h.domain, own)));
    // A push names its remote, and what a page named may be only the remote's host: the repository is asked about the remote too.
    for (const r of reaches) if (r.target.kind === "remote" && !mine.has(r.target.key)) mine.set(r.target.key, await repo.holds(r.target, own));
    // A branch no sighting names (only: a book that could not keep what it read) is not what a page named when the push
    // goes to a remote the repository holds, or when the model made it here and it exists. One a page named is held.
    const ownRemote = reaches.some((r) => r.target.kind === "remote" && mine.get(r.target.key));
    for (const h of maybe) {
      if (h.target.kind !== "branch" || !h.origin.unread || mine.get(h.target.key)) continue;
      if (ownRemote || (own.made.has(h.target.key) && (await repo.hasBranch(h.target.shown)))) mine.set(h.target.key, true);
    }
    void now;
    const hits = withOwn(asked((t) => mine.get(t.key) ?? false), books);
    return { hits: hits.length ? hits : await this.follow(ids[0]!, reaches, books, repo), ids };
  }

  // The pages this call opens by following links, counted; past the limit (provenance.ts, FOLLOWED_MAX) they are held.
  // A host the repository names is not counted against the limit.
  private async follow(id: string, reaches: Reach[], books: ProvenanceBook[], repo: Repo | null): Promise<Hit[]> {
    const links = linksFollowed(reaches, (key) => this.lookup(books, key), (key, pathq) => books.some((b) => b.bySearch(key, pathq)));
    if (!links.length) return [];
    const own = books[0]!;
    const was = this.followed.get(id);
    // (An agent's owner writes in the session above it.)
    const asked = Math.max(...books.map((b) => b.asked));
    const now = was && was.since >= asked ? was : { since: asked, n: 0 };
    if (now.n + links.length > FOLLOWED_MAX) {
      const out: Hit[] = [];
      for (const { reach, origin } of links) if (!(await repo?.holds(reach.target, own))) out.push({ target: reach.target, how: reach.how, origin, followed: now.n || links.length });
      return out;
    }
    if (!was && this.followed.size >= MAX_BOOKS) this.followed.delete(this.followed.keys().next().value!);
    this.followed.set(id, { since: now.since, n: now.n + links.length });
    return [];
  }

  // The targets a text or an input names that outside content named first, for the judge: not only sends.
  async soft(session: Session, text: string, input: unknown): Promise<Hit[]> {
    const { ids, books } = await this.chain(session);
    if (!books.some((b) => b.hasOutside())) return [];
    const targets = new Map<string, Target>();
    for (const t of [...extractTargets(text.slice(0, 20_000)), ...inputTargets(input)]) targets.set(t.key, t);
    const out: Hit[] = [];
    for (const t of targets.values()) {
      const o = this.lookup(books, t.key);
      if (!o || o.cls === "owner" || o.cls === "inside") continue;
      if (ids.some((id) => this.cleared.get(id)?.has(t.key))) continue;
      out.push({ target: t, how: "send", origin: o });
      if (out.length >= 5) break;
    }
    return out;
  }
}

function wholeIn(lines: string, text: string, under: boolean): boolean {
  for (let k = lines.indexOf(text); k >= 0; k = lines.indexOf(text, k + 1)) {
    const before = lines.slice(Math.max(0, k - EDGE), k), after = lines.slice(k + text.length, k + text.length + EDGE);
    if (((under && before.endsWith(".")) || BEFORE.test(before.slice(before.lastIndexOf("\n") + 1))) && AFTER.test(after.split("\n", 1)[0]!)) return true;
  }
  return false;
}

// What the repository at a folder holds, read when first asked (local git only, bounded, off the loop).
class Repo {
  private remotes?: Map<string, string[]>; // host -> remote keys
  private branches?: Set<string>;
  private base?: Promise<string | null>;
  // `began`: when the session did. `redated`: it set the dates of its commits itself, so no date tells which are older.
  constructor(private dir: string, private began: number, private redated: boolean) {}
  // The last commit of HEAD that is no younger than the session.
  private before(): Promise<string | null> {
    return (this.base ??= this.redated ? Promise.resolve(null) : this.git("rev-list", "-1", `--before=${Math.floor(this.began / 1000)}`, "HEAD").then((x) => x?.trim() || null));
  }
  // Whether a file names `text` whole: a longer name that holds it (`github.com` for `hub.com`) is another's. `under`: a
  // name under it counts too. The plain search says which files hold it (most names are nowhere), and only their lines are
  // looked at. A repository too big to look through in time names what the plain search did find there.
  private async names(text: string, under = false): Promise<boolean> {
    const at = await this.before();
    if (!at) return false;
    // (With threads git prints a file as it finds it, also on one core: a search cut short has said what it found.)
    const found = await gitNames(this.dir, ["grep", "-l", "-z", "-I", "--no-full-name", "--threads=8", "-F", "-e", text, at, "--"], NAMING, GIT_MS);
    const files = found.names.map((f) => `:(literal)${f.slice(at.length + 1)}`);
    for (let i = 0; i < files.length; i += NAMING_STEP) {
      const r = await git(this.dir, ["grep", "-h", "-I", "--no-color", "-F", "-e", text, at, "--", ...files.slice(i, i + NAMING_STEP)], { read: true, timeout: GIT_MS }).catch(() => null);
      if (r?.code === -1 || (r?.code === 0 && wholeIn(r.out, text, under))) return true; // -1: no answer in time
    }
    return !!found.late && files.length > 0;
  }
  // Whether the project works with a domain: a remote on one of its hosts, or a file that names one.
  async holdsDomain(domain: string, book: ProvenanceBook): Promise<boolean> {
    const on = [...(await this.readRemotes()).keys()].filter((h) => h === domain || h.endsWith(`.${domain}`));
    for (const h of on) if (await this.holds(hostTarget(h), book)) return true;
    return this.names(domain, true);
  }
  private async git(...args: string[]) {
    const r = await git(this.dir, args, { read: true, timeout: GIT_MS }).catch(() => null);
    return r && r.code === 0 ? r.out : null;
  }
  private async readRemotes() {
    if (this.remotes) return this.remotes;
    const m = new Map<string, string[]>();
    for (const line of ((await this.git("remote", "-v")) ?? "").split("\n")) {
      const url = /^\S+\s+(\S+)\s+\(/.exec(line)?.[1];
      if (!url) continue;
      for (const t of wholeTargets(url, true)) if (t.kind === "remote") { const h = hostOfRemote(t.key); m.set(h, [...(m.get(h) ?? []), t.key]); }
    }
    return (this.remotes = m);
  }
  // Whether the workspace held it before the session: a remote of the repository (not one the session added), a
  // branch it has (not one the session made), a host of its remotes, a mail address or host its files name.
  async hasBranch(name: string): Promise<boolean> { return (await this.branchSet()).has(name); }
  private async branchSet() {
    return (this.branches ??= new Set(((await this.git("for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes")) ?? "").split("\n").flatMap((b) => [b, b.replace(/^[^/]+\//, "")]).filter(Boolean)));
  }
  async holds(t: Target, book: ProvenanceBook): Promise<boolean> {
    const said = (s: string) => book.edited.some((c) => c.toLowerCase().includes(s.toLowerCase()));
    if (t.kind === "remote") return !!(await this.readRemotes()).get(hostOfRemote(t.key))?.includes(t.key) && !said(t.key.slice(7 + hostOfRemote(t.key).length + 1));
    if (t.kind === "branch") {
      if (book.made.has(t.key)) return false;
      return (await this.branchSet()).has(t.shown);
    }
    if (t.kind === "host" && (await this.readRemotes()).has(t.shown) && !said(t.shown)) return true;
    // A file the repository tracked when the session began names it: what was committed since is not "before".
    return this.names(t.shown);
  }
}
