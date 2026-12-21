import { describe, it, expect, vi, beforeEach } from "vitest";

const xcode = vi.hoisted(() => ({ version: "" }));

vi.mock("child_process", () => ({
  execFileSync: () => xcode.version,
}));

import { resolveIosCaptureStrategy } from "../src/utils/ios-profiler/capture-strategy/select";

describe("iOS capture strategy by Xcode version", () => {
  beforeEach(() => {
    delete process.env.ARGENT_IOS_CAPTURE;
  });

  it.each([["Xcode 27.1\nBuild version 27A9275\n"], ["Xcode 27.2\n"]])(
    "records with the device strategy on %s",
    (output) => {
      xcode.version = output;
      const decision = resolveIosCaptureStrategy();
      expect(decision.reason).toEqual({ kind: "default" });
      expect(decision.strategy.name).toBe("device");
    }
  );
});
