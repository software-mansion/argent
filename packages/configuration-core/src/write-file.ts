import * as fs from "node:fs";
import { randomBytes } from "node:crypto";

/**
 * Replaces `file` through a new temp file and rename(2), so a reader never sees
 * a half-written file and an existing file or link at either path is never
 * written into. The one exception is a mount point, which rename cannot
 * replace: a regular file that the current user owns is then written in place.
 */
export function writeFileAtomicSync(file: string, data: string, mode = 0o666): void {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if ((err as NodeJS.ErrnoException).code !== "EBUSY" || !writeOwnFileInPlace(file, data, mode)) {
      throw err;
    }
  }
}

const IN_PLACE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

/**
 * False, without writing, unless `file` is a regular file (not a link) that the
 * current user owns. Root may write a file of another user: only a privileged
 * process can mount one over a path in the home.
 */
function writeOwnFileInPlace(file: string, data: string, mode: number): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  let fd: number;
  try {
    fd = fs.openSync(file, IN_PLACE_FLAGS);
  } catch {
    return false;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.uid !== uid && uid !== 0)) return false;
    fs.fchmodSync(fd, stat.mode & mode & 0o777);
    fs.ftruncateSync(fd);
    fs.writeFileSync(fd, data);
    return true;
  } finally {
    fs.closeSync(fd);
  }
}
