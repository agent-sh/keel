import { execFileSync } from "node:child_process";
import { join } from "node:path";

// Match this fixture's exact sleep duration or one of its two script paths
// followed by its random tag. A PID or a substring in another app is never enough.
export function leftoverFixtures(root: string, tag: string) {
  if (!/^\d{16}$/.test(tag)) throw new Error("Invalid leftovers fixture tag");
  const sleep = new RegExp(`^(?:\\S*/)?sleep 60[01]\\.${tag}$`);
  const scripts = ["server.ts", "client.ts"].map((file) => ` ${join(root, file)} ${tag}`);
  const lines = execFileSync("ps", ["-Aww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 16 << 20 }).split("\n");
  return lines.flatMap((line) => {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m || !(sleep.test(m[2]!) || scripts.some((s) => m[2]!.endsWith(s)))) return [];
    return [{ pid: Number(m[1]), command: m[2]! }];
  });
}
