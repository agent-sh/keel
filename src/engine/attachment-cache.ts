import { readFileSync } from "node:fs";

// Follow-up requests often include the same attachments. Keep the bytes for
// text decoding or the wire encoding for a native PDF. A 32 MiB budget fits
// one maximum-size PDF after base64 expansion. File names and charsets stay
// on each reference, so two uploads of the same content can share this copy.
const MAX_BYTES = 32 * 1024 * 1024;
const files = new Map<string, Buffer | string>();
let bytes = 0;

export function clearAttachmentCache() {
  files.clear();
  bytes = 0;
}

export function forgetAttachment(id: string) {
  const file = files.get(id);
  if (file !== undefined) {
    files.delete(id);
    bytes -= file.length;
  }
}

export function readAttachment(id: string, path: string): Buffer;
export function readAttachment(id: string, path: string, encoding: "base64"): string;
export function readAttachment(id: string, path: string, encoding?: "base64"): Buffer | string {
  const kept = files.get(id);
  if (kept !== undefined && (typeof kept === "string") === (encoding === "base64")) {
    files.delete(id);
    files.set(id, kept);
    return kept;
  }
  const data = encoding ? readFileSync(path, encoding) : readFileSync(path);
  if (data.length > MAX_BYTES) return data;
  if (kept !== undefined) forgetAttachment(id);
  // Buffer length is in bytes and Bun's ASCII base64 strings use one byte per character.
  while (files.size >= 64 || bytes + data.length > MAX_BYTES) {
    forgetAttachment(files.keys().next().value!);
  }
  files.set(id, data);
  bytes += data.length;
  return data;
}
