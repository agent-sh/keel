import { expect, test } from "bun:test";
import { readShellPreview, shellPreview } from "./shell-preview.ts";

test("shell excerpts keep whole Unicode characters and distinguish printed fences from their own", () => {
  const head = "```\n" + "a".repeat(995);
  const tail = "b".repeat(994) + "\n````";
  const log = head + "🧪" + "m".repeat(30_000) + "🧪" + tail;
  const bytes = Buffer.byteLength(log);
  const text = shellPreview(log, bytes, "/folder with spaces/build.log");
  const note = "Exit code 1 (no match)\nShell cwd was reset to /project";
  expect(readShellPreview(`${text}\n${note}`)).toEqual({ bytes, beginning: head, end: tail, note });
});
