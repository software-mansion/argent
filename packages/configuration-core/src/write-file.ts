import * as fs from "node:fs";
import { randomBytes } from "node:crypto";

/**
 * Replaces `file` through a new temp file and rename(2), so a reader never sees
 * a half-written file and an existing file or link at either path is never
 * written into.
 */
export function writeFileAtomicSync(file: string, data: string, mode = 0o666): void {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
