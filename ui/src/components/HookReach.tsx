import type { ReactNode } from "react";

// A hook file as its routes give it (src/server/routes/hooks.ts).
// `whole`: the text is all of the file (a longer one is not pinned). `notes`: what loads and never runs here.
// `reaches`: where its hooks send what they are given.
export type HookFile = { path: string; scope: "owner" | "project" | "plugin"; plugin?: string; root: string; text: string; sha256: string; active: boolean; events: Record<string, number>; problems: string[]; covers?: string[]; whole?: boolean; notes?: string[]; reaches?: { urls: string[]; tools: string[] }; unheld?: string[] };

const host = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const code = (s: ReactNode) => <code className="font-mono text-micro">{s}</code>;

// What a file's hooks reach outside the machine's own commands, what loads without running, and what a repository's
// pin holds and does not: read before a pin, wherever one is offered (Customize > Hooks and the Trust panel).
export function HookReach({ s }: { s: HookFile }) {
  return (
    <>
      {s.scope === "project" && s.whole === false && <p className="k-issue mt-3" data-testid="hook-too-long">This file is longer than Keel shows whole, so it cannot be pinned: you would pin hooks you were not shown.</p>}
      {s.reaches?.urls.map((u) => (
        <p key={u} className="k-issue mt-3" data-tone="need" data-testid="hook-sends">Sends your prompts, tool inputs and tool results to <b>{host(u)}</b>: {code(u)}</p>
      ))}
      {s.reaches?.tools.map((t) => (
        <p key={t} className="k-issue mt-3" data-tone="quiet" data-testid="hook-calls">Calls the MCP tool {code(t)} with values of the event, without asking.</p>
      ))}
      {s.unheld?.map((f) => (
        <p key={f} className="k-issue mt-3" data-tone="need" data-testid="hook-unheld">Runs {code(f)}, which the pin does not hold: it runs as it is on disk when its hook fires. Keel asks you before a session changes it. Keep a script under {code(".keel/")} to pin it with the file.</p>
      ))}
      {!!s.notes?.length && <ul className="k-issue mt-3" data-tone="quiet" data-testid="hook-notes">{s.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {!!s.covers?.length && <p className="mt-3 text-caption text-muted" data-testid="hook-covers">The pin also covers what it runs: {s.covers.map((f, i) => <span key={f}>{i ? ", " : ""}{code(f)}</span>)}</p>}
    </>
  );
}
