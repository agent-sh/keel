import { gptShellBody } from "./tool-line.ts";
import type { CodeCall } from "../tools/codemode.ts";

// The line of a failed command's output a reader looks for first: where the
// error is said. A line that says it outright comes first, wherever it is
// ("AssertionError [ERR_ASSERTION]: ...", "error[E0308]: ...", "a.c:3: error:",
// "npm ERR! ...", pytest's "E   ValueError"); else a line with a word of
// failure in it ("No such file", "3 failed"). A count of none ("0 failed",
// "no errors") is not one. Lines are of text without color codes.

// Said outright: a line led by an error's name or word, or a compiler's "error:" anywhere in it.
const SAID = /^(?:E\s{2,}\S|[A-Z]\w*(?:Error|Exception)\b(?!\()|(?:error|fatal|panic)\b|FAIL(?:ED)?\b|npm ERR!)|\berror(?:\[\w+\]| TS\d+)?:/i;
// A word of failure somewhere in the line.
const WORD = /\b(?:error|failed|failure|cannot|not found|no such|denied|refused|does not exist|timed out|killed|panicked|segmentation fault)\b/i;
const NONE = /\b(?:0|no|zero)\s+(?:errors?|failed|failures?)\b/i;

export function errorLine(lines: readonly string[]): number {
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l.trim()) && !NONE.test(l));
  const said = at(SAID);
  return said >= 0 ? said : at(WORD);
}

// A process header already supplies its exit. Lines printed by the process that
// resemble that header are useful in the terminal, but never its diagnosis.
export function preferredFailureLine(output: string, framed: boolean): string {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map(l => l.trim()).filter(Boolean);
  const body = lines.filter(l => !/^(?:Exit code:?|Process exited with code) -?\d+$/i.test(l));
  return body[errorLine(body)] ?? body[0] ?? (framed ? "" : lines[0]) ?? "";
}

// A folded shell card reads the original status and, on failure, its diagnostic. Its
// terminal always opens the recorded result. Keep annotated results whole so
// that the marks and instruction counts on their closed cards still show.
export const SHELL_PREVIEW_LIMIT = 2048;
export function foldedShellOutput(text: string, exit: number): string | undefined {
  if (text.length <= SHELL_PREVIEW_LIMIT || /<(?:memory|nested-instructions|diagnostics)\b/.test(text)) return;
  const body = gptShellBody(text);
  if (body === text) return;
  const header = text.slice(0, text.length - body.length);
  const preview = exit === 0 ? header : header + preferredFailureLine(body, true);
  // Keep short results and single long lines in place when a second read would save little.
  return preview.length <= SHELL_PREVIEW_LIMIT && text.length - preview.length >= SHELL_PREVIEW_LIMIT ? preview : undefined;
}

// Keep the command, exit status and reason on the live card. The disclosure
// reads the recorded result with this call's session, parent and id.
export function shellPreview(call: CodeCall) {
  const { process_preview, ...recorded } = call;
  if (process_preview && call.result) return { ...recorded, result: { ...call.result, content: process_preview }, output_deferred: true };
}
