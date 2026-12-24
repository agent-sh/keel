// The tree review against real git: when a decision on an area still stands.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { tempTree } from "../../test/env.ts";
import { Store } from "../core/store.ts";
import { parseDiff } from "./tree.ts";
import { TreeReview } from "./tree-review.ts";

setDefaultTimeout(20_000);

test("an area sent back stands until its agent changes it, also in files whose content is not in the diff", async () => {
  const root = tempTree("keel-tree-review-"), repo = join(root, "repo");
  mkdirSync(join(repo, "assets/img"), { recursive: true });
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8" }).trim();
  const put = (f: string, text: string | Uint8Array) => { mkdirSync(join(repo, f, ".."), { recursive: true }); writeFileSync(join(repo, f), text); g("add", "-A"); g("commit", "-qm", f); };
  const long = (last: string) => Array.from({ length: 6_100 }, (_, i) => `line ${i}`).join("\n") + `\n${last}\n`;
  g("init", "-q", "-b", "main");
  put("README", "x\n");
  g("checkout", "-q", "-b", "keel/i");
  put("assets/img/one.png", new Uint8Array([0, 1, 2, 3]));
  put("data/long.txt", long("first"));
  put("src/lib/a.ts", "a\n");
  const store = new Store(join(root, "state"));
  const s = store.createSession({ workspace: repo, model: "m", title: "root" });
  const row = () => ({ id: "a1", session_id: "s1", title: "agent", state: "done", branch: "keel/i", repo, head: g("rev-parse", "keel/i"), landed: { state: "no" }, review: null, checks: null, queue: null });
  const tr = new TreeReview(store, {
    board: async () => ({ rows: [row()], repos: [{ repo, base: "refs/heads/main", base_tip: g("rev-parse", "main"), deploys: [] }] }) as any,
    merge: async () => ({ conflict: false }) as any, noAttrs: async () => [], baseConflicts: () => new Map(), parse: async (t) => parseDiff(t),
  });
  for (const [f, next] of [["assets/img/one.png", new Uint8Array([0, 9, 9, 9])], ["data/long.txt", long("second")], ["src/lib/a.ts", "b\n"]] as const) {
    const area = (await tr.view(s.id, { fresh: true })).areas.find((a) => a.files.some((x) => x.path === f))!;
    tr.record(s.id, repo, area.key, { branches: [{ branch: "keel/i", head: area.marks["keel/i"]! }], action: "back", note: "redo it", outcome: "" });
    const now = async () => { const v = await tr.view(s.id, { fresh: true }); return [v.areas.find((a) => a.key === area.key)!.decisions[0]!.current, !!v.held["keel/i"]]; };
    // Another area's change leaves it as it is.
    put(`other/${f.replaceAll("/", "-")}.txt`, "other\n");
    expect([f, ...(await now())]).toEqual([f, true, true]);
    put(f, next);
    expect([f, ...(await now())]).toEqual([f, false, false]);
  }
});
