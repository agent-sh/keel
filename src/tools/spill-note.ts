// Both spill writers and context projections read the path in a saved output.
const SAVED = /chars cut; full output \(\d+ lines\) saved to ([^\r\n]+?) \.\.\.\]|Full output saved to: ([^\r\n]+)/;
export function savedAt(text: string): string | undefined {
  const m = SAVED.exec(text);
  return m?.[1] ?? m?.[2];
}

// The root-level text files created by saveSpill. Other session files have their own routes.
export function spillDownloadName(name: string): string | undefined {
  // Older transcripts predate the random suffix that distinguishes simultaneous calls.
  const match = /^\d{1,16}-([\w.-]{1,40}?)(?:-[a-f0-9]{8})?\.txt$/.exec(name);
  return match ? `${match[1]}-output.txt` : undefined;
}
