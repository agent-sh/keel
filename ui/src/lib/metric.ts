// A metric value in its own unit.
export function fmtMetric(unit: string, v: number | null | undefined, signed = false) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "none";
  const s = signed && v > 0 ? "+" : "";
  if (unit === "usd") return `${s}${v < 0 ? "-" : ""}$${Math.abs(v) < 0.01 ? Math.abs(v).toFixed(5) : Math.abs(v).toFixed(4)}`;
  if (unit === "share") return `${s}${(v * 100).toFixed(Math.abs(v) < 0.1 && v !== 0 ? 1 : 0)}${signed ? " pt" : "%"}`;
  if (unit === "ms") return `${s}${(v / 1000).toFixed(1)} s`;
  if (unit === "tokens") return `${s}${Math.abs(v) >= 10_000 ? `${(v / 1000).toFixed(1)}k` : Math.round(v)}`;
  return `${s}${v.toFixed(v % 1 ? 2 : 0)}`;
}
// An offline experiment's repetitions. One stopped with none stored ran with what its runner was given or its
// build's default, which is not known here, so no number is claimed for it.
export const fmtReps = (state: string, reps?: number) =>
  reps ? `${reps} repetitions per task and arm` : state === "stopped" ? "the repetitions per task and arm its runner was given" : "5 repetitions per task and arm";
