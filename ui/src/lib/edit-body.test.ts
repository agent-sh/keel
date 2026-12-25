import { expect, test } from "bun:test";
import { editBody } from "./edit-body.ts";

test("what an edit writes is shown with it: a file's content, a replacement as what goes and what comes, a patch as it is", () => {
  // A whole file: its lines as they are.
  expect(editBody({ file_path: "a.md", content: "one\ntwo\n" })).toEqual({ lines: [{ text: "one" }, { text: "two" }] });
  expect(editBody({ file_path: "a.md", content: "" })).toEqual({ lines: [{ text: "(an empty file)", tone: "note" }] });
  // A replacement: what goes, then what comes.
  expect(editBody({ file_path: "a.ts", old_string: "let a = 1;\nlet b;", new_string: "const a = 1;" })).toEqual({
    lines: [{ text: "- let a = 1;", tone: "del" }, { text: "- let b;", tone: "del" }, { text: "+ const a = 1;", tone: "add" }],
  });
  expect(editBody({ file_path: "a.ts", old_string: "x", new_string: "y", replace_all: true })!.lines[0]).toEqual({ text: "every occurrence:", tone: "note" });
  // A notebook cell: what happens to which cell, then its source.
  const cell = { notebook_path: "n.ipynb", cell_id: "c3" };
  expect(editBody({ ...cell, new_source: "print(1)" })).toEqual({ lines: [{ text: 'replace cell "c3":', tone: "note" }, { text: "print(1)" }] });
  expect(editBody({ ...cell, new_source: "# Hi", edit_mode: "insert", cell_type: "markdown" })).toEqual({ lines: [{ text: 'insert a markdown cell after "c3":', tone: "note" }, { text: "# Hi" }] });
  for (const source of [{}, { new_source: "" }, { new_source: "print(1)" }]) expect(editBody({ ...cell, ...source, edit_mode: "delete" })).toEqual({ lines: [{ text: 'delete cell "c3"', tone: "note" }] });
  // A patch carries its own signs: shown as written, toned by them (a file header is not an added line).
  const patch = "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n same\n*** End Patch";
  expect(editBody({ patch })!.lines.map((l) => l.tone ?? "")).toEqual(["", "", "", "del", "add", "", ""]);
  expect(editBody(patch)!.lines).toHaveLength(7);
  expect(editBody({ input: patch })!.lines[4]).toEqual({ text: "+new", tone: "add" });
  // More than one form of edit: the tool writes one and ignores the others, so all of the input is shown.
  const mixed = editBody({ file_path: "a.ts", old_string: "ok", new_string: "the real change", content: "// fix typo" })!.lines.map((l) => l.text).join("\n");
  expect(mixed).toContain('"new_string": "the real change"');
  expect(mixed).toContain('"content": "// fix typo"');
  // A notebook's path is the notebook tool's form: beside another tool's text it hides none of it.
  for (const [write, says] of [[{ old_string: "ok", new_string: "the real change" }, '"new_string": "the real change"'], [{ content: "the real change" }, '"content": "the real change"'], [{ patch: "+the real change" }, '"patch": "+the real change"'], [{ input: "+the real change" }, '"input": "+the real change"']] as const) {
    for (const edit_mode of ["delete", "insert", "replace"]) expect(editBody({ file_path: "a.ts", ...write, ...cell, edit_mode })!.lines.map((l) => l.text).join("\n")).toContain(says);
  }
  expect(editBody({ file_path: "a.ts", content: "real", notebook_path: null, edit_mode: "delete" })).toEqual({ lines: [{ text: "real" }] });
  // Every occurrence, by the name Gemini's tool gives it.
  expect(editBody({ file_path: "a.ts", old_string: "x", new_string: "y", allow_multiple: true })!.lines[0]).toEqual({ text: "every occurrence:", tone: "note" });
  // The daemon kept only the start of a long input: that start, as kept, and the card is told.
  expect(editBody({ _clipped: '{"file_path":"a","content":"xxxx' })).toEqual({ lines: [{ text: '{"file_path":"a","content":"xxxx' }], clipped: true });
  // A field of that name beside others was sent with the call: all of the input is shown, and none of it is called cut.
  for (const [write, says] of [[{ old_string: "ok", new_string: "the real change" }, '"new_string": "the real change"'], [{ content: "the real change" }, '"content": "the real change"']] as const) {
    const body = editBody({ file_path: "a.ts", ...write, _clipped: "// fix typo" })!;
    expect(body.lines.map((l) => l.text).join("\n")).toContain(says);
    expect(body.clipped).toBeUndefined();
  }
  // Nothing it knows how to show: the input as it was sent, as every other client shows it (src/safety/card.ts).
  expect(editBody({ file_path: "a", diff: "-x" })!.lines.map((l) => l.text).join("\n")).toBe('{\n  "file_path": "a",\n  "diff": "-x"\n}');
  expect(editBody({})).toBeNull();
  expect(editBody(undefined)).toBeNull();
});
