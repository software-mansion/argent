import { describe, it, expect, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const sharedHome = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "argent-shared-home-"));
  fs.chmodSync(home, 0o777);
  fs.symlinkSync(path.join(home, "elsewhere"), path.join(home, "secrets.env"));
  process.env.ARGENT_HOME_DIR = home;
  return home;
});

import { disable, enable } from "../src/flags.js";

const REGISTRY = [{ name: "x", description: "Test flag." }];

afterAll(() => {
  fs.rmSync(sharedHome, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")(
  "global flags in a home other users can write",
  () => {
    it.each([
      ["enable", enable],
      ["disable", disable],
    ] as const)("%s refuses to write flags.json", (_command, run) => {
      expect(() => run(["x"], REGISTRY)).toThrow(/writable by other users/);
      expect(fs.existsSync(path.join(sharedHome, "flags.json"))).toBe(false);
    });
  }
);
