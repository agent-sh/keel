// Line diff (Myers) shared by the patch engine and the UI: pure, no imports.

export const splitLines = (s: string) => (s === "" ? [] : (s.endsWith("\n") ? s.slice(0, -1) : s).split("\n"));

export type Op = { t: " " | "-" | "+"; line: string };

// The most changed lines (removed and added) Myers looks for. Its time and memory grow with their square: 16 MB here,
// gigabytes for a file of ten thousand lines written anew, on the daemon's loop. Past it the middle that differs is
// all of it removed, then all of it added.
const MAX_CHANGED = 2_000;

export function diffLines(a: string[], b: string[]): Op[] {
  // Common prefix and suffix first: most edits are small, so Myers runs on little.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  const N = A.length, M = B.length, MAX = N + M;
  const mid: Op[] = [];
  const whole = () => [...a.slice(0, pre).map((line): Op => ({ t: " ", line })), ...mid, ...a.slice(a.length - suf).map((line): Op => ({ t: " ", line }))];
  if (N === 0) for (const l of B) mid.push({ t: "+", line: l });
  else if (M === 0) for (const l of A) mid.push({ t: "-", line: l });
  else {
    const off = MAX;
    const v = new Int32Array(2 * MAX + 2);
    const trace: Int32Array[] = []; // for each step d, what v held for the diagonals -d to d before it
    let met = false;
    outer: for (let d = 0; d <= Math.min(MAX, MAX_CHANGED); d++) {
      trace.push(v.slice(off - d, off + d + 1));
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
        let y = x - k;
        while (x < N && y < M && A[x] === B[y]) { x++; y++; }
        v[off + k] = x;
        if (x >= N && y >= M) { met = true; break outer; }
      }
    }
    if (!met) {
      for (const line of A) mid.push({ t: "-", line });
      for (const line of B) mid.push({ t: "+", line });
      return whole();
    }
    // Walk the trace back from (N, M).
    let x = N, y = M;
    for (let d = trace.length - 1; d > 0 && (x > 0 || y > 0); d--) {
      const vv = trace[d]!;
      const k = x - y;
      const prevK = k === -d || (k !== d && vv[d + k - 1]! < vv[d + k + 1]!) ? k + 1 : k - 1;
      const px = vv[d + prevK]!;
      const py = px - prevK;
      while (x > px && y > py) { mid.push({ t: " ", line: A[--x]! }); y--; }
      if (x === px) mid.push({ t: "+", line: B[--y]! });
      else mid.push({ t: "-", line: A[--x]! });
    }
    while (x > 0 && y > 0) { mid.push({ t: " ", line: A[--x]! }); y--; }
    mid.reverse();
  }
  return whole();
}

// A unified diff with three lines of context, named a/<path> and b/<path>.
// A last line with no line end is its own line (git's "\ No newline at end of
// file"), so a change of only the final newline shows.
const NOEOL = "\u0000noeol";
const linesOf = (s: string) => {
  const l = splitLines(s);
  if (l.length && !s.endsWith("\n")) l[l.length - 1] += NOEOL;
  return l;
};

export function buildDiff(relPath: string, before: string, after: string): { diff: string; added: number; removed: number } {
  const ops = diffLines(linesOf(before), linesOf(after));
  let added = 0, removed = 0;
  for (const o of ops) { if (o.t === "+") added++; else if (o.t === "-") removed++; }
  if (!added && !removed) return { diff: "", added, removed };
  const CTX = 3;
  const out = [`--- a/${relPath}`, `+++ b/${relPath}`];
  // Group changes whose context windows touch into one hunk.
  const changed = ops.map((o, i) => (o.t !== " " ? i : -1)).filter((i) => i >= 0);
  let g = 0;
  while (g < changed.length) {
    let end = g;
    while (end + 1 < changed.length && changed[end + 1]! - changed[end]! <= 2 * CTX) end++;
    const from = Math.max(0, changed[g]! - CTX), to = Math.min(ops.length, changed[end]! + CTX + 1);
    let oldStart = 1, newStart = 1;
    for (let i = 0; i < from; i++) { if (ops[i]!.t !== "+") oldStart++; if (ops[i]!.t !== "-") newStart++; }
    const slice = ops.slice(from, to);
    const oldLen = slice.filter((o) => o.t !== "+").length, newLen = slice.filter((o) => o.t !== "-").length;
    out.push(`@@ -${oldLen ? oldStart : oldStart - 1},${oldLen} +${newLen ? newStart : newStart - 1},${newLen} @@`);
    for (const o of slice) out.push(o.line.endsWith(NOEOL) ? `${o.t}${o.line.slice(0, -NOEOL.length)}\n\\ No newline at end of file` : o.t + o.line);
    g = end + 1;
  }
  return { diff: out.join("\n") + "\n", added, removed };
}
