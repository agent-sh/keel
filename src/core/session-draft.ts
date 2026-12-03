import type { AttachmentBlock } from "./types.ts";

export type DraftFile = { id: string; name: string; mime: string; origin: string | null; added_ms: number; bytes: number; file?: AttachmentBlock };
// `attachments` is the original image list. Older pages and capture tools
// read its entries as pictures. An uploaded file carries its stored reference.
export type Draft = { text?: string; origin?: string | null; text_ms?: number; attachments: DraftFile[]; uploads?: DraftFile[]; updated_ms?: number };

export function draftFiles(draft: Draft): DraftFile[] {
  if (!draft.uploads?.length) return draft.attachments;
  return [...draft.attachments, ...draft.uploads].sort((a, b) => a.added_ms - b.added_ms);
}
