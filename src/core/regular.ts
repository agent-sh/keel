// Opening a file a repository or a command could have put there. An open of a
// named pipe waits for a writer, on whatever thread asked: so no open here
// waits, and what is no regular file is refused.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

// Its text, or its bytes, read from the file that was looked at; undefined for one past `max` bytes.
export function readRegular(path: string, max = Infinity, flags = 0): Buffer | undefined {
  const fd = openRegular(path, flags);
  try { return fstatSync(fd).size > max ? undefined : readFileSync(fd); } finally { closeSync(fd); }
}
// `flags`: O_NOFOLLOW for a path that must be no link itself.
export function openRegular(path: string, flags = 0): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
