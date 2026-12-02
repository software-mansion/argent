import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { __setCloudAndroidMarkersDirForTesting } from "@argent/configuration-core";

/**
 * Argent Cloud Android markers live in one directory per OS account. Point it
 * at a fresh private one around each test of the calling scope, so a test never
 * leaves a marker a real tool-server would act on. The parent is private too,
 * as the account's `~/.argent` is, so the directory passes the privacy check.
 */
export function scopeCloudMarkers(): void {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "argent-cloud-markers-"));
    __setCloudAndroidMarkersDirForTesting(join(root, ".argent", "cloud-android-leases"));
  });
  afterEach(() => {
    __setCloudAndroidMarkersDirForTesting(null);
    rmSync(root, { recursive: true, force: true });
  });
}
