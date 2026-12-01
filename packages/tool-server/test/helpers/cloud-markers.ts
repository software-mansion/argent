import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { redirectTmpdir } from "./tmpdir-env";

/**
 * Argent Cloud Android markers live in a per-user directory under
 * `os.tmpdir()`, beside the adb server every tool-server shares. Point that at
 * a fresh directory around each test of the calling scope, so a test never
 * leaves a marker a real tool-server would act on.
 */
export function scopeCloudMarkers(): void {
  let dir = "";
  let restore = () => {};
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "argent-cloud-markers-"));
    restore = redirectTmpdir(dir);
  });
  afterEach(() => {
    restore();
    rmSync(dir, { recursive: true, force: true });
  });
}
