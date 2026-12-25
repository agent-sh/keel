// Files the daemon keeps in a folder a session's commands may have written in (a command's log, its record, the file
// that says where it ended). A name there can be a link to a file of the owner's, or a named pipe whose open would hold
// the daemon's loop for good: only a regular file under its own name is opened, and never waited for.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

const MAX = 64 * 1024 * 1024;

// The folders of a session's spill folder that only the daemon writes: its commands' logs and records, the last lines
// of its monitors, pages, results, findings and images kept as files, pages of a PDF drawn for a call, and results
// cleared from the context. A sandboxed command has the spill folder writable and these read-only (Gate.keptShut), so
// it cannot put a link in the place of one, or in one, between a look and a write here. A new folder the daemon writes
// there goes in this list.
export const KEPT = ["jobs", "monitors", "web", "files", "readers", "pdf", "images", "cleared"] as const;
// One of them, made when missing. Refused when the name is no folder itself: what is written there would land wherever
// a link leads.
export function keptFolder(spillDir: string, name: (typeof KEPT)[number]): string {
  const dir = join(spillDir, name);
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder, and Keel keeps files of this session there. Remove it and try again.`);
  return dir;
}

export function openPlain(path: string, flags = constants.O_RDONLY, mode = 0o666): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode);
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw new Error(`${path} is not a regular file`);
}

// The whole of a small file, as text.
export function readPlain(path: string): string {
  const fd = openPlain(path);
  try {
    if (fstatSync(fd).size > MAX) throw new Error(`${path} is larger than ${MAX} bytes`);
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

const put = (path: string, data: string | Uint8Array, how: number, mode?: number) => {
  const fd = openPlain(path, constants.O_WRONLY | constants.O_CREAT | how, mode);
  try { writeFileSync(fd, data); } finally { closeSync(fd); }
};
export const writePlain = (path: string, data: string | Uint8Array, mode?: number) => put(path, data, constants.O_TRUNC, mode);
export const appendPlain = (path: string, data: string | Uint8Array) => put(path, data, constants.O_APPEND);
// The same off the loop, for content of any size.
export async function savePlain(path: string, data: string | Uint8Array) {
  const f = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    if (!(await f.stat()).isFile()) throw new Error(`${path} is not a regular file`);
    await f.writeFile(data);
  } finally { await f.close(); }
}
