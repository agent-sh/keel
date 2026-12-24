// Calls refused without the owner (the judge in full auto or reviewer mode),
// per session: the list above the composer and each refused call in the
// transcript read the same state. Fed by REST once per session and after each reconnect, then frames.
import { useEffect, useSyncExternalStore } from "react";
import type { Blocked } from "../../../src/safety/gate.ts";
import { api, onFeature, reportError, reportUnlessGone } from "./store.ts";

export type { Blocked };

let lists: Record<string, Blocked[]> = {};
const loaded = new Set<string>();
const subs = new Set<() => void>();
const put = (sid: string, b: Blocked) => {
  lists = { ...lists, [sid]: [b, ...(lists[sid] ?? []).filter((x) => x.id !== b.id)] };
  subs.forEach((f) => f());
};
// The daemon's list, newest first, into what the page holds. A row a frame brought while the list was on its
// way (it was not held when the read left) is newer than the list's; any other is as the list has it.
const read = async (sid: string) => {
  const before = lists[sid] ?? [];
  const { blocked } = await api<{ blocked: Blocked[] }>(`/api/sessions/${sid}/blocked`);
  const newer = (lists[sid] ?? []).filter((b) => !before.includes(b));
  lists = { ...lists, [sid]: [...newer, ...blocked.filter((b) => !newer.some((n) => n.id === b.id))] };
  subs.forEach((f) => f());
};
// A read the link took away stays in `loaded`: the reconnect asks again. One the daemon turned away is asked
// for by the next view that shows the session.
const load = (sid: string) => {
  loaded.add(sid);
  read(sid).catch((e) => { if (e.status !== undefined) loaded.delete(sid); reportUnlessGone(e, { at: "refused calls" }); });
};
onFeature({
  frame: (f) => { if (f.name === "blocked" && f.session_id) put(f.session_id, f.data as Blocked); },
  // What was refused while the page was cut off sent it no frame.
  reconnect: () => { for (const sid of [...loaded]) load(sid); },
});

const EMPTY: Blocked[] = [];
export function useBlocked(sessionId: string | undefined): Blocked[] {
  useEffect(() => {
    if (sessionId && !loaded.has(sessionId)) load(sessionId);
  }, [sessionId]);
  return useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => (sessionId ? lists[sessionId] ?? EMPTY : EMPTY));
}

// The owner lets one retry of exactly that call through.
export const allowRetry = (sessionId: string, id: string) => api(`/api/sessions/${sessionId}/blocked/${id}`, { method: "POST" }).catch(reportError);

export const refusedBy = (b: Blocked) =>
  b.by === "reviewer" ? "The reviewer refused a call" : b.by === "unavailable" ? "Refused: the judge could not review it" : b.by === "streak" ? "Refused after repeated refusals" : b.by === "rule" ? "Refused: it would discard uncommitted work" : "The judge refused a call";
