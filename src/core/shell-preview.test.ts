import { expect, test } from "bun:test";
import { readShellPreview, shellPreview, terminalExcerpt } from "./shell-preview.ts";

test("shell excerpts keep whole Unicode characters and distinguish printed fences from their own", () => {
  const head = "```\n" + "a".repeat(995);
  const tail = "b".repeat(994) + "\n````";
  const log = head + "🧪" + "m".repeat(30_000) + "🧪" + tail;
  const bytes = Buffer.byteLength(log);
  const text = shellPreview(log, bytes, "/folder with spaces/build.log");
  const note = "Exit code 1 (no match)\nShell cwd was reset to /project";
  expect(readShellPreview(`${text}\n${note}`)).toEqual({ bytes, beginning: head, end: tail, note });
});

test("terminal cuts preserve whole styles and characters and leave literal diagnostic text alone", () => {
  for (const token of ["\x1b[m", "\x1b[0m", "\x1b[38:2::153:1:2m", "🧪"]) {
    const text = `L${token}middle${token}R`;
    for (let i = 1; i < token.length; i++) {
      expect(terminalExcerpt(text, 1 + i, 1 + token.length - i)).toEqual({ beginning: "L", end: "R", omitted: text.length - 2 });
    }
    expect(terminalExcerpt(text, 1 + token.length, 1 + token.length)).toEqual({ beginning: `L${token}`, end: `${token}R`, omitted: 6 });
  }
  for (const text of ["before\\x1b[38;5;32mafter", "before[38;5;32mafter", "before\x1b[38;5;32Kafter", "before\x1b[38;5;32"]) {
    for (let i = 1; i < text.length; i++) {
      expect(terminalExcerpt(text, i, 0).beginning).toBe(text.slice(0, i));
      expect(terminalExcerpt(text, 0, i).end).toBe(text.slice(-i));
    }
  }
});
