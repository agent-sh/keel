// Opening a file a repository or a command could have put there. An open of a
// named pipe waits for a writer, on whatever thread asked: so no open here
// waits, and what is no regular file is refused.
import { closeSync, constants, fstatSync, openSync } from "node:fs";

export function openRegular(path: string): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
