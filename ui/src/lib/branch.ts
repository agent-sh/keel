// The branch of a session that a view shows. Apart from rows.ts, which makes the
// transcript's rows from it: the context ring, the queue and the plan are drawn at
// the page's start and need the branch alone.
import { lineage } from "../../../src/core/tree.ts";
import type { StoredEvent } from "../../../src/core/types.ts";

// lineage() of tree.ts, from the previous one: events appended under the
// branch's end are added to it, anything else is read again.
export type LineageOf = { all: StoredEvent[]; head: string | null; out: StoredEvent[] };
export function nextLineage(prev: LineageOf | undefined, all: StoredEvent[], head: string | null): LineageOf {
  const n = prev?.all.length ?? 0;
  // Only a branch that ends at its head grows from it. One read while its head was not held yet
  // (a snapshot older than the session's row: the row names a head its events are still coming
  // to) is empty, and is read again when they come.
  const ends = !!prev && (prev.out.at(-1)?.id ?? null) === prev.head;
  if (prev && ends && n > 0 && all.length >= n && all[0] === prev.all[0] && all[n - 1] === prev.all[n - 1]) {
    if (head === prev.head) return { all, head, out: prev.out };
    const fresh = new Map<string, StoredEvent>();
    for (let i = n; i < all.length; i++) fresh.set(all[i]!.id, all[i]!);
    const chain: StoredEvent[] = [];
    for (let e = head ? fresh.get(head) : undefined; e; e = e.parent ? fresh.get(e.parent) : undefined) {
      chain.push(e);
      if (e.parent === prev.head) return { all, head, out: [...prev.out, ...chain.reverse()] };
    }
  }
  const out = lineage(all, head);
  // The head may be named before its event is in the list (the session's frame
  // comes first): the branch shown stays until the event arrives, instead of
  // an empty transcript and every row made again a moment later.
  if (!out.length && head && prev?.out.length && prev.all[0] === all[0]) return { all, head: prev.head, out: prev.out };
  return { all, head, out };
}

// The branch of a session that ends at `head`, for the parts of a pane that read it at every
// event (the context ring, the queue, the plan): kept per session from one event to the next, so
// an event added at the branch's end adds to it, instead of the whole tree being indexed again
// by each of them.
const lines = new Map<string, LineageOf>();
export function branchLine(sessionId: string, all: StoredEvent[], head: string | null): StoredEvent[] {
  const next = nextLineage(lines.get(sessionId), all, head);
  if (lines.size > 64 && !lines.has(sessionId)) lines.clear(); // sessions long closed
  lines.set(sessionId, next);
  return next.out;
}
