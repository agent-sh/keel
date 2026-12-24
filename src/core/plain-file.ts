// Files the daemon keeps in a folder a session's commands may have written in (a command's log, its record, the file
// that says where it ended). A name there can be a link to a file of the owner's, or a named pipe whose open would hold
// the daemon's loop for good: only a regular file under its own name is opened, and never waited for.
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";

const MAX = 64 * 1024 * 1024;

export function openPlain(path: string, flags = constants.O_RDONLY): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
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

const put = (path: string, data: string | Uint8Array, how: number) => {
  const fd = openPlain(path, constants.O_WRONLY | constants.O_CREAT | how);
  try { writeFileSync(fd, data); } finally { closeSync(fd); }
};
export const writePlain = (path: string, data: string | Uint8Array) => put(path, data, constants.O_TRUNC);
export const appendPlain = (path: string, data: string | Uint8Array) => put(path, data, constants.O_APPEND);
