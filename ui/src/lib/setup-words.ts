// What a worktree's setup came to, in a few words: its outcome and how long it took.
export function setupWords(s: { state: string; ms: number; steps: number; pending?: boolean }): string {
  const t = s.ms >= 60_000 ? `${Math.floor(s.ms / 60_000)} min ${Math.round((s.ms % 60_000) / 1000)} s` : `${(s.ms / 1000).toFixed(1)} s`;
  if (s.state === "ok") return s.ms ? `Setup ran in ${t}` : "Setup named no command";
  if (s.state === "failed") return s.ms ? `Setup failed after ${t}` : "Setup failed";
  if (s.state === "running") return "Setup is running";
  return s.state === "held" ? (s.pending ? "Setup held until you trust the head" : "Setup held until you pin it") : "Setup did not run";
}
