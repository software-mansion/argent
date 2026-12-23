import { closeSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openEmulatorLog, readEmulatorProblems } from "../src/utils/emulator-log";

vi.unmock("../src/utils/emulator-log");

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "argent-emulator-log-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("emulator log", () => {
  it("keeps the warning that explains a fatal error and drops the startup chatter", () => {
    const log = join(dir, "missing-image.log");
    writeFileSync(
      log,
      [
        "INFO         | Android emulator version 36.5.10.0 (build_id 15081367) (CL:N/A)",
        "INFO         | Graphics backend: gfxstream",
        "WARNING      | /sdk/system-images/android-99/google_apis/arm64-v8a/ is not a valid directory.",
        "FATAL        | Cannot find AVD system path. Please define ANDROID_SDK_ROOT",
        "",
      ].join("\n")
    );
    expect(readEmulatorProblems(log)).toEqual([
      "WARNING: /sdk/system-images/android-99/google_apis/arm64-v8a/ is not a valid directory.",
      "FATAL: Cannot find AVD system path. Please define ANDROID_SDK_ROOT",
    ]);
  });

  it("keeps an error that many warnings follow", () => {
    const log = join(dir, "noisy.log");
    const warnings = Array.from({ length: 8 }, (_, i) => `WARNING | adb command ${i} failed`);
    writeFileSync(log, ["ERROR | Not enough space to create userdata", ...warnings].join("\n"));
    expect(readEmulatorProblems(log)).toContain("ERROR: Not enough space to create userdata");
  });

  it("leaves out lines with keys and tokens", () => {
    const log = join(dir, "credentials.log");
    writeFileSync(
      log,
      [
        "INFO  | Sending adb public key [QAAAAJkYdXhX dev@laptop]",
        "INFO  |   androidboot.qemu.adb.pubkey=QAAAAJkYdXhX dev@laptop",
        "FATAL | No validator that can handle token: Bearer abc123",
        "INFO  | Boot stalled",
      ].join("\n")
    );
    expect(readEmulatorProblems(log)).toEqual(["INFO: Boot stalled"]);
  });

  it("does not report the output of an earlier boot", () => {
    const log = join(dir, "reused.log");
    writeFileSync(log, "FATAL | from the last boot\n");
    closeSync(openEmulatorLog(log)!);
    expect(readEmulatorProblems(log)).toEqual([]);
  });
});
