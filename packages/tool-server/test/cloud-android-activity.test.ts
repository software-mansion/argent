import { describe, expect, it, vi } from "vitest";
import { cloudCallTargets, startCloudCall } from "../src/utils/cloud-android/activity";
import { noteCloudAndroidCall } from "../src/utils/cloud-android/leases";
vi.mock("../src/utils/cloud-android/leases", () => ({
  cloudAndroidLeases: () => [{ serial: "leased", instanceId: "emu" }],
  noteCloudAndroidCall: vi.fn(() => vi.fn()),
}));
describe("cloud lease activity", () => {
  it.each(["e2e-start-recording", "e2e-execute", "await_user_selection", "debugger-status"])(
    "holds the caller's lease during an implicit %s",
    (tool) => {
      const finish = startCloudCall(tool, cloudCallTargets(tool, { port: 8081 }));
      expect(noteCloudAndroidCall).toHaveBeenLastCalledWith("leased");
      const release = vi.mocked(noteCloudAndroidCall).mock.results.at(-1)!.value;
      expect(release).not.toHaveBeenCalled();
      finish();
      expect(release).toHaveBeenCalledOnce();
    }
  );
  it("keeps the explicit targets of recorded steps, including all devices", () => {
    expect(
      cloudCallTargets("e2e-add-step", { args: JSON.stringify({ devices: ["other", "leased"] }) })
    ).toEqual(["other", "leased"]);
  });
});
