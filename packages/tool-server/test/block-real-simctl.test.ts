import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

// With Xcode's component install pending, every real `xcrun simctl` or
// `xcrun devicectl` asks for an administrator password. test/setup/block-real-simctl.ts
// refuses both for the whole suite; this fails if it stops doing so.
describe.runIf(process.platform === "darwin")("real xcrun in unit tests", () => {
  it.each(["simctl", "devicectl"])("refuses xcrun %s", async (command) => {
    await expect(execFileAsync("xcrun", [command, "list"])).rejects.toMatchObject({
      stderr: expect.stringContaining("refused in argent unit tests"),
    });
  });
});
