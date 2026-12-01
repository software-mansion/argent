import { describe, expect, it, vi } from "vitest";
import { rememberDeviceAlias, forgetDeviceAlias } from "../src/utils/debugger/device-alias";
import { cloudCallTargets, startCloudCall } from "../src/utils/cloud-android/activity";
import { noteCloudAndroidCall } from "../src/utils/cloud-android/leases";
vi.mock("../src/utils/cloud-android/leases", () => ({
  cloudAndroidLeases: () => [{ serial: "leased", instanceId: "emu" }],
  noteCloudAndroidCall: vi.fn(() => vi.fn()),
}));

const held = (tool: string, args: Record<string, unknown>) => {
  vi.mocked(noteCloudAndroidCall).mockClear();
  startCloudCall(tool, cloudCallTargets(tool, args), args)();
  return vi.mocked(noteCloudAndroidCall).mock.calls.map(([id]) => id);
};

describe("cloud lease activity", () => {
  it.each([
    ["e2e-execute", { name: "checkout" }],
    ["e2e-execute", { name: "checkout", platform: "android" }],
    ["e2e-add-step", { command: "describe", args: "{}" }],
  ])("holds the lease during a %s that picks its device itself", (tool, args) => {
    const finish = startCloudCall(tool, cloudCallTargets(tool, args), args);
    expect(noteCloudAndroidCall).toHaveBeenLastCalledWith("leased");
    const release = vi.mocked(noteCloudAndroidCall).mock.results.at(-1)!.value;
    expect(release).not.toHaveBeenCalled();
    finish();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each([
    ["e2e-execute", { name: "checkout", platform: "ios" }],
    ["debugger-status", { port: 8081 }],
    ["react-profiler-start", { port: 8081 }],
    ["await_user_selection", {}],
    ["propose_variant", {}],
    ["screenshot", {}],
    ["e2e-start-recording", {}],
  ])("leaves the lease alone during a %s that cannot run on it", (tool, args) => {
    expect(held(tool, args)).toEqual([]);
  });

  it("holds only the device a call names", () => {
    expect(held("e2e-execute", { name: "checkout", device: "emulator-5554" })).toEqual([
      "emulator-5554",
    ]);
  });

  it("resolves the debugger connection’s device id back to the leased serial", () => {
    rememberDeviceAlias("metro-id", "leased");
    try {
      expect(cloudCallTargets("debugger-status", { device_id: "metro-id" })).toEqual(["leased"]);
    } finally {
      forgetDeviceAlias("metro-id");
    }
  });

  it("keeps the explicit targets of recorded steps, including all devices", () => {
    expect(
      cloudCallTargets("e2e-add-step", { args: JSON.stringify({ devices: ["other", "leased"] }) })
    ).toEqual(["other", "leased"]);
  });
});
