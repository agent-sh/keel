// Both spill writers and context projections read the path in a saved output.
const SAVED = /(?:chars|bytes) cut; full output \(\d+ (?:lines|bytes)\) saved to ([^\r\n]+?)(?:; search it before running the command again)? \.\.\.\]|Full output saved to: ([^\r\n]+)/;
export function savedAt(text: string): string | undefined {
  const m = SAVED.exec(text);
  return m?.[1] ?? m?.[2];
}

// The line that stands where a saved output was cut. `size` is the whole output's: its lines, or its bytes
// when only its ends were read. `search` tells the model of a failed command to look there first.
export function cutMarker(o: { omitted: number; unit?: "chars" | "bytes"; size: number; path: string; search?: boolean }): string {
  const unit = o.unit ?? "chars";
  return `[... ${o.omitted} ${unit} cut; full output (${o.size} ${unit === "chars" ? "lines" : "bytes"}) saved to ${o.path}${o.search ? "; search it before running the command again" : ""} ...]`;
}

export function lineCount(text: string): number {
  let lines = 1;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lines++;
  return lines;
}

// The file a result says its whole output is in has a new name each run (a job's log, a spilled result).
// $1 is what stands before the name, $2 the name inside the session's spill folder. The path is bounded: a hostile line must not make the search slow.
export const SAVED_NAME = /((?:full output \(\d+ (?:lines|bytes)\) saved to|Full output saved to:|the whole output is in) [^\r\n]{0,4096}?\/)(jobs\/\w+\.log|\d+-[\w.-]{1,40}-[a-f0-9]{8}\.txt)/g;

// The root-level text files created by saveSpill. Other session files have their own routes.
export function spillDownloadName(name: string): string | undefined {
  // Older transcripts predate the random suffix that distinguishes simultaneous calls.
  const match = /^\d{1,16}-([\w.-]{1,40}?)(?:-[a-f0-9]{8})?\.txt$/.exec(name);
  return match ? `${match[1]}-output.txt` : undefined;
}
