// The MCP Apps a session's calls drew (src/server/routes/mcp-apps.ts): each
// app as it was kept, with the calls it made, loaded when its card is shown
// and kept current by "mcp_app_call" frames.
import { useEffect, useSyncExternalStore } from "react";
import type { AppCallRow } from "../../../src/mcp/apps.ts";
import { api, onFeature, reportUnlessGone } from "./store.ts";

export type { AppCallRow };
export type AppView = { id: string; server: string; tool: string; uri: string; error: string | null; prefers_border: boolean | null; csp: Record<string, string[]>; height: number | null; input: unknown; result: unknown; page: boolean; created: number };
type Kept = { app: AppView | null; calls: AppCallRow[]; failed?: string };
type View = { sessionId: string; appId: string; count: number; kept: Kept; read?: AbortController };

const key = (sessionId: string, app: string) => `${sessionId}\u0000${app}`;
const byApp = new Map<string, View>();
const subs = new Set<() => void>();
const changed = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => (subs.add(f), () => void subs.delete(f));
const EMPTY: Kept = { app: null, calls: [] };

async function load(view: View) {
  view.read?.abort();
  const read = new AbortController();
  view.read = read;
  try {
    const r = await api<{ app: AppView; calls: AppCallRow[] }>(`/api/sessions/${view.sessionId}/mcp-apps/${encodeURIComponent(view.appId)}`, { signal: read.signal });
    if (read.signal.aborted) return;
    // A frame that came while the list loaded is newer than the list.
    const calls = new Map(r.calls.map(c => [c.id, c]));
    for (const c of view.kept.calls) {
      const stored = calls.get(c.id);
      if (!stored || (c.ended && !stored.ended)) calls.set(c.id, c);
    }
    view.kept = { app: r.app, calls: [...calls.values()].sort((a, b) => a.seq - b.seq) };
  } catch (e) {
    if (read.signal.aborted || (e as { cut?: boolean }).cut) return;
    view.kept = { app: null, calls: [], failed: (e as Error).message };
    reportUnlessGone(e);
  } finally {
    if (view.read === read) view.read = undefined;
  }
  changed();
}

export function useMcpApp(sessionId: string | undefined, app: string): Kept {
  useEffect(() => {
    if (!sessionId) return;
    const k = key(sessionId, app);
    const view = byApp.get(k) ?? { sessionId, appId: app, count: 0, kept: EMPTY };
    if (++view.count === 1) {
      byApp.set(k, view);
      void load(view);
    }
    return () => {
      if (--view.count) return;
      byApp.delete(k);
      view.read?.abort();
    };
  }, [sessionId, app]);
  return useSyncExternalStore(subscribe, () => (sessionId ? byApp.get(key(sessionId, app))?.kept ?? EMPTY : EMPTY));
}

onFeature({
  frame(f) {
    if (f.name !== "mcp_app_call" || !f.session_id) return;
    const c = f.data as AppCallRow;
    const view = byApp.get(key(f.session_id, c.app));
    if (!view) return;
    view.kept = { ...view.kept, calls: [...view.kept.calls.filter((x) => x.id !== c.id), c].sort((a, b) => a.seq - b.seq) };
    changed();
  },
  reconnect() {
    for (const view of byApp.values()) void load(view);
  },
});
