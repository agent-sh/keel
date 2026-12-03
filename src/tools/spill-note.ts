// Both spill writers and context projections read the path in a saved output.
const SAVED = /chars cut; full output \(\d+ lines\) saved to ([^\r\n]+?) \.\.\.\]|Full output saved to: ([^\r\n]+)/;
export function savedAt(text: string): string | undefined {
  const m = SAVED.exec(text);
  return m?.[1] ?? m?.[2];
}
