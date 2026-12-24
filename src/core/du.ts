// Sizes on disk as `du` tells them, in bytes, off the loop. GNU du counts
// bytes (-b); the du of macOS has no such option and counts blocks (-k).
import { outputOf, type EndedOpts } from "./proc.ts";

// `flags`: what to walk and how deep (`-s`, `-d1`). A du that told no size and failed is an error, never a zero.
export async function du(flags: string[], paths: string[], o: EndedOpts = {}): Promise<Map<string, number>> {
  const [unit, by] = process.platform === "darwin" ? ["-k", 1024] : ["-b", 1];
  const p = Bun.spawn(["du", unit as string, ...flags, "--", ...paths], { stdout: "pipe", stderr: "pipe" });
  const { code, out, err } = await outputOf(p, { where: "du", ...o });
  const sizes = new Map<string, number>();
  for (const line of out.split("\n")) {
    const m = /^(\d+)\t(.+)$/.exec(line);
    if (m) sizes.set(m[2]!, Number(m[1]) * (by as number));
  }
  if (!sizes.size && code !== 0) throw new Error(`du could not measure ${paths[0]}: ${err.trim().split("\n")[0] || `exit ${code}`}`);
  return sizes;
}
