// A long Bash result keeps a bounded excerpt from each end of the job's log.
// The same text goes to the model and into history. Its fences let the transcript
// find each excerpt even if redaction has changed its length.
export const OUTPUT_EDGE = 1_000;
const lowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

// Keep a disjoint head and tail without cutting a Unicode character. A result that fits goes in the tail.
export function outputExcerpt(text: string, head: number, tail: number, from = 0) {
  let endAt = text.length - from > head + tail ? text.length - tail : from;
  let startTo = Math.min(from + head, endAt);
  if (endAt && lowSurrogate(text.charCodeAt(endAt))) endAt++;
  if (startTo && lowSurrogate(text.charCodeAt(startTo))) startTo--;
  const prefix = from ? `[${from} characters of earlier output omitted]\n\n` : "";
  return { beginning: prefix + text.slice(from, startTo), end: text.slice(endAt), omitted: endAt - startTo };
}

export function shellPreview(out: string, bytes: number, path: string): string {
  const first = out.slice(0, lowSurrogate(out.charCodeAt(OUTPUT_EDGE)) ? OUTPUT_EDGE - 1 : OUTPUT_EDGE);
  const last = out.slice(lowSurrogate(out.charCodeAt(out.length - OUTPUT_EDGE)) ? 1 - OUTPUT_EDGE : -OUTPUT_EDGE);
  // Finish on a whole line if the nearest break costs less than one short line.
  const firstBreak = first.lastIndexOf("\n"), lastBreak = last.indexOf("\n");
  const head = firstBreak > 0 && first.length - firstBreak < 100 ? first.slice(0, firstBreak) : first;
  const tail = lastBreak >= 0 && lastBreak < 100 ? last.slice(lastBreak + 1) : last;
  const fenceLines = new Set([...head.split("\n"), ...tail.split("\n")]);
  let fence = "```";
  while (fenceLines.has(fence)) fence += "`";
  return `Output too large (${bytes} bytes). Full output saved to: ${path}\n\nBeginning:\n${fence}\n${head}\n${fence}\n\nEnd:\n${fence}\n${tail}\n${fence}`;
}

const PREVIEW = /^Output too large \((\d+) bytes\)\. Full output saved to: [^\r\n]+\n\nBeginning:\n(`{3,})\n([\s\S]*?)\n\2\n\nEnd:\n\2\n([\s\S]*?)\n\2(?:\n([\s\S]*))?$/;
export function readShellPreview(text: string) {
  const m = PREVIEW.exec(text);
  return m ? { bytes: Number(m[1]), beginning: m[3]!, end: m[4]!, note: m[5] } : null;
}
