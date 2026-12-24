// Client state of secrets: the requests a tool waits on, and the secrets a
// session holds (kept out of its history). Fed by REST and "secret" frames.
import { useSyncExternalStore } from "react";
import type { SecretMeta } from "../../../src/safety/secrets.ts";
import type { SecretRequest } from "../../../src/server/routes/secrets.ts";
import { api, onFeature, readAtOpen, reportUnlessGone } from "./store.ts";

export type { SecretMeta, SecretRequest };

type State = {
  requests: Record<string, SecretRequest[]>;
  secrets: Record<string, SecretMeta[]>;
  fresh: Record<string, string[]>; // found since the page opened, not yet dismissed
};
let state: State = { requests: {}, secrets: {}, fresh: {} };
const subs = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  subs.forEach((f) => f());
};
export const secretsState = () => state;
export const useSecrets = <T,>(sel: (s: State) => T): T => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => sel(state));

const loaded = new Set<string>();
// The frames that came while a session's load is on its way: newer than its answer, applied on top of it.
const since = new Map<string, SecretFrame[]>();
const upsert = (list: SecretMeta[] = [], m: SecretMeta) => [...list.filter((x) => x.id !== m.id), m];

export const secrets = {
  // A view shows this session's secrets: read as the page loads (once, at its socket's open) or at once after.
  watch(sessionId: string) {
    loaded.add(sessionId);
    readAtOpen(() => secrets.load(sessionId).catch((e) => reportUnlessGone(e, { at: "secrets" })));
  },
  async load(sessionId: string) {
    loaded.add(sessionId);
    const mine: SecretFrame[] = [];
    since.set(sessionId, mine);
    const r = await api<{ secrets: SecretMeta[]; requests: SecretRequest[] }>(`/api/sessions/${sessionId}/secrets`).catch((e) => { if (since.get(sessionId) === mine) since.delete(sessionId); throw e; });
    if (since.get(sessionId) !== mine) return; // a newer load took its place
    since.delete(sessionId);
    const now = mine.reduce(step, { requests: { [sessionId]: r.requests.map((q) => ({ ...q, session_id: sessionId })) }, secrets: { [sessionId]: r.secrets }, fresh: {} });
    set({ secrets: { ...state.secrets, [sessionId]: now.secrets[sessionId]! }, requests: { ...state.requests, [sessionId]: now.requests[sessionId]! } });
  },
  // `confirm`: keep a value the daemon said ordinary text holds (a 409 with `ordinary`).
  give: (sessionId: string, id: string, value: string, confirm = false) => api(`/api/sessions/${sessionId}/secrets/${id}`, { method: "POST", body: JSON.stringify({ value, ...(confirm && { confirm }) }) }),
  decline: (sessionId: string, id: string, reason?: string) => api(`/api/sessions/${sessionId}/secrets/${id}`, { method: "POST", body: JSON.stringify({ deny: true, reason }) }),
  rename: (id: string, name: string | null) => api<{ secret: SecretMeta }>(`/api/secrets/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  forget: (id: string) => api(`/api/secrets/${id}`, { method: "DELETE" }),
  dismiss(sessionId: string, id: string) {
    set({ fresh: { ...state.fresh, [sessionId]: (state.fresh[sessionId] ?? []).filter((x) => x !== id) } });
  },
};

// A "secret" frame over what the page holds.
type SecretFrame = { session_id?: string; data?: any };
function step(s: State, f: SecretFrame): State {
  const d = f.data;
  const sid = f.session_id;
  if (d.request && sid) {
    const list = (s.requests[sid] ?? []).filter((r) => r.id !== d.request.id);
    return { ...s, requests: { ...s.requests, [sid]: d.state === "open" ? [...list, d.request] : list } };
  }
  if (d.found && sid) {
    const m = d.found as SecretMeta;
    // A secret the owner gave on a card needs no notice; one found in text does.
    const fresh = m.source === "card" ? s.fresh[sid] ?? [] : [...(s.fresh[sid] ?? []).filter((x) => x !== m.id), m.id];
    return { ...s, secrets: { ...s.secrets, [sid]: upsert(s.secrets[sid], m) }, fresh: { ...s.fresh, [sid]: fresh } };
  }
  if (d.changed) {
    const m = d.changed as SecretMeta;
    const next = { ...s.secrets };
    for (const id of m.sessions) if (next[id]) next[id] = upsert(next[id], m);
    return { ...s, secrets: next };
  }
  if (d.forgotten) return { ...s, secrets: Object.fromEntries(Object.entries(s.secrets).map(([k, v]) => [k, v.filter((x) => x.id !== d.forgotten)])) };
  return s;
}

onFeature({
  frame(f) {
    if (f.name !== "secret") return;
    for (const l of since.values()) l.push(f);
    set(step(state, f));
  },
  reconnect() {
    for (const id of loaded) secrets.load(id).catch((e) => reportUnlessGone(e, { at: "secrets" }));
  },
});
