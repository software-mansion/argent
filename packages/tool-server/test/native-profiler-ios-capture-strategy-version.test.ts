import { describe, it, expect, vi, beforeEach } from "vitest";

const xcode = vi.hoisted(() => ({ version: "" }));

vi.mock("child_process", () => ({
  execFileSync: () => xcode.version,
}));

import { deviceStrategy } from "../src/utils/ios-profiler/capture-strategy/device";
import { resolveIosCaptureStrategy } from "../src/utils/ios-profiler/capture-strategy/select";

describe("iOS capture strategy by Xcode version", () => {
  beforeEach(() => {
    delete process.env.ARGENT_IOS_CAPTURE;
  });

  it.each([
    ["Xcode 26.3\n", "device"],
    ["Xcode 26.4\n", "all-processes"],
    ["Xcode 27.0\n", "all-processes"],
    ["Xcode 27.1\nBuild version 27A9275\n", "device"],
    ["Xcode 27.2\n", "device"],
  ])("on %j records with the %s strategy", (output, strategy) => {
    xcode.version = output;
    expect(resolveIosCaptureStrategy().strategy.name).toBe(strategy);
  });
});

describe("deviceStrategy", () => {
  const input = {
    deviceId: "UDID",
    target: { executable: "MyApp", pid: 42 },
    outputFile: "/tmp/out.trace",
  };

  it("leaves the Allocations instrument out by default", () => {
    const args = deviceStrategy.buildRecordArgs(input);
    expect(args[args.indexOf("--template") + 1]).toBe("Time Profiler");
    expect(args[args.indexOf("--instrument") + 1]).toBe("Leaks");
  });

  it("records only the template the caller names", () => {
    const args = deviceStrategy.buildRecordArgs({ ...input, templatePath: "Allocations" });
    expect(args[args.indexOf("--template") + 1]).toBe("Allocations");
    expect(args).not.toContain("--instrument");
  });
});
