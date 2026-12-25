// What an approval card shows of a call that is neither a command, nor file
// paths, nor a message to a session: the start of its input. Shared by the
// gate, which cuts it, and the page, which says so. No imports: the page
// loads this file too.

// The input is shown up to this many characters.
export const SUMMARY_LIMIT = 400;

// The kinds whose summary is the whole of what they do (the command, the paths, the message).
const WHOLE = ["shell", "edit", "drive", "send"];

// The card shows only the start of its input: it says so, opens to all the
// daemon kept, and is answered alone. A card written before cards were marked
// has no flag: one whose summary is exactly as long as the cut is taken for cut.
export const shownInPart = (a: { cut?: boolean; kind: string; summary: string }): boolean =>
  !!a.cut || (!WHOLE.includes(a.kind) && a.summary.length === SUMMARY_LIMIT);

// The start the gate kept of an input too long to keep whole (its `clip`), or null for an input kept as it was
// sent. The gate's mark stands alone: beside other fields it is a field the call was sent with, and hides none of them.
export const keptStart = (input: unknown): string | null => {
  const i = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return typeof i._clipped === "string" && Object.keys(i).length === 1 ? i._clipped : null;
};

// An edit's input that holds more than one form of edit: a replacement, a whole file, a notebook's cell, a patch.
// A tool reads its own form and leaves the others, so a card that showed one could show the one that is
// not written: such an input is shown as it was sent. So is one with a field of the gate's own mark, which no tool reads.
export const mixedEdit = (i: Record<string, unknown>): boolean =>
  i._clipped !== undefined || [i.old_string ?? i.new_string, i.content, i.new_source ?? i.notebook_path, i.patch, i.input].filter((v) => v !== undefined && v !== null).length > 1;

// What an edit of a notebook does, and to which cell: the source alone reads the same for a cell that is
// replaced, added or removed. `source`: what is written, null when the cell goes. Null for no notebook edit,
// or one whose source is not text.
export function notebookEdit(i: Record<string, unknown>): { note: string; source: string | null } | null {
  if (i.notebook_path === undefined || i.notebook_path === null) return null;
  const cell = i.cell_id === undefined ? "" : JSON.stringify(i.cell_id);
  if (i.edit_mode === "delete") return { note: `delete cell ${cell || "(none named)"}`, source: null };
  const source = i.new_source ?? "";
  if (typeof source !== "string") return null;
  const type = typeof i.cell_type === "string" ? i.cell_type : "";
  return i.edit_mode === "insert"
    ? { note: `insert a ${type ? `${type} ` : ""}cell ${cell ? `after ${cell}` : "at the start"}:`, source }
    : { note: `replace cell ${cell || "(none named)"}${type ? ` as ${type}` : ""}:`, source };
}

// The part of a chained command that asked: its text as the parser read it, and which of the parts
// with that text it is (`nth`, from the first). The card marks it in the command's text.
export type AskedPart = { text: string; nth: number };

// Where the asking part stands in the command's text, as [from, to), or undefined when the text
// does not hold it (the command was cut, or read in another form than it is shown in).
export function partSpan(text: string, part: AskedPart | undefined): [number, number] | undefined {
  if (!part || !part.text) return undefined;
  let at = -1;
  for (let n = 0; n <= part.nth; n++) { at = text.indexOf(part.text, at + 1); if (at < 0) return undefined; }
  return [at, at + part.text.length];
}
