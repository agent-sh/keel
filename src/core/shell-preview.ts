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

// Move a cut inside a complete ESC [ parameters m to the nearest retained edge.
// Inspect only the parameter run touching the cut. Literal or unfinished codes stay as printed.
function terminalCut(text: string, at: number, side: "head" | "tail"): number {
  const before = text.charCodeAt(at - 1);
  if (lowSurrogate(text.charCodeAt(at)) && before >= 0xd800 && before <= 0xdbff) return side === "head" ? at - 1 : at + 1;
  const parameter = (code: number) => code >= 48 && code <= 59; // 0-9, colon and semicolon
  let params = at;
  if (text[at] === "[" && text[at - 1] === "\x1b") params++;
  else {
    if (!parameter(text.charCodeAt(at)) && text[at] !== "m") return at;
    while (parameter(text.charCodeAt(params - 1))) params--;
    if (text[params - 1] !== "[" || text[params - 2] !== "\x1b") return at;
  }
  let end = Math.max(at, params);
  while (parameter(text.charCodeAt(end))) end++;
  if (text[end] !== "m") return at;
  return side === "head" ? params - 2 : end + 1;
}

export function terminalExcerpt(text: string, head: number, tail: number) {
  if (text.length <= head + tail) return { beginning: "", end: text, omitted: 0 };
  const startTo = terminalCut(text, head, "head");
  const endAt = terminalCut(text, text.length - tail, "tail");
  return { beginning: text.slice(0, startTo), end: text.slice(endAt), omitted: endAt - startTo };
}

export function shellPreview(out: string, bytes: number, path: string): string {
  const { beginning: first, end: last } = terminalExcerpt(out, OUTPUT_EDGE, OUTPUT_EDGE);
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
