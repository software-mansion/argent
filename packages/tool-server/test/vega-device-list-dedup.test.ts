import { describe, it, expect, vi, beforeEach } from "vitest";

// listVegaDevices reads the process table, probes each running VVD over adb, and
// falls back to `vega device info`; mock those boundaries and the SDK image dir.
const resolveVegaBinary = vi.fn();
const runVegaDevice = vi.fn();
const listVvdImages = vi.fn();
const listRunningVvds = vi.fn();
const vegaShell = vi.fn();

vi.mock("../src/utils/vega-cli", () => ({
  resolveVegaBinary: (...a: unknown[]) => resolveVegaBinary(...a),
  runVegaDevice: (...a: unknown[]) => runVegaDevice(...a),
}));
vi.mock("../src/utils/vega-sdk", () => ({
  listVvdImages: (...a: unknown[]) => listVvdImages(...a),
}));
vi.mock("../src/utils/vega-process", () => ({
  listRunningVvds: (...a: unknown[]) => listRunningVvds(...a),
}));
vi.mock("../src/utils/vega-bridge", () => ({
  resolveVegaBridge: vi.fn(),
  vegaRun: vi.fn(),
  vegaShell: (...a: unknown[]) => vegaShell(...a),
}));

import { listVegaDevices } from "../src/utils/vega-devices";

const TWO_IMAGES = [
  { name: "tablet", path: "/sdk/vvd/images/tablet" },
  { name: "tv", path: "/sdk/vvd/images/tv" },
];

// A VVD process started from `image`'s directory (or from elsewhere).
function vvd(port: number, binaryDir = "/sdk/vvd/images/tv/vmtools/agent/qemu/darwin-aarch64") {
  return {
    pid: 4000 + port,
    port,
    command: `${binaryDir}/vega-virtual-device -ports ${port},${port + 1}`,
  };
}
const PROBE_OK = "VVD|amazon-abc|vvrp-tv-arm64|OS 2.0 (TV Ship/102289440)\n";
function info(profile: string) {
  return {
    stdout: JSON.stringify({ profile, simulated: true, hostname: "amazon-abc", product: "p" }),
    stderr: "",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveVegaBinary.mockResolvedValue("/usr/bin/vega");
  listVvdImages.mockResolvedValue(TWO_IMAGES);
  listRunningVvds.mockResolvedValue([vvd(5554)]);
  vegaShell.mockResolvedValue(PROBE_OK);
});

describe("listVegaDevices — running VVD over adb", () => {
  it("reads the id and build over adb and the image from the VVD's binary path", async () => {
    const devices = await listVegaDevices();
    expect(devices).toEqual([
      {
        platform: "vega",
        serial: "amazon-abc",
        vvdImage: "tv",
        kind: "vvd",
        state: "running",
        product: "vvrp-tv-arm64",
        profile: "tv",
        buildDescription: "OS 2.0 (TV Ship/102289440)",
        simulated: true,
      },
      expect.objectContaining({ serial: null, vvdImage: "tablet", state: "stopped" }),
    ]);
    // The probe targets the VVD's own transport, so a stray `adb connect` is harmless.
    expect(vegaShell.mock.calls[0]![0]).toBe("emulator-5554");
    expect(runVegaDevice).not.toHaveBeenCalled();
  });

  it("reports vvdImage: null when neither the path nor a single image confirms it", async () => {
    listRunningVvds.mockResolvedValue([vvd(5554, "/elsewhere/bin")]);
    const devices = await listVegaDevices();
    const running = devices.find((d) => d.state === "running");
    expect(running?.serial).toBe("amazon-abc");
    expect(running?.vvdImage).toBeNull();
  });
});

describe("listVegaDevices — `vega device info` recovery", () => {
  it("recovers the running VVD when the adb probe gets no answer", async () => {
    vegaShell.mockRejectedValue(new Error("device 'emulator-5554' not found"));
    listRunningVvds.mockResolvedValue([vvd(5554, "/elsewhere/bin")]);
    runVegaDevice.mockResolvedValue(info("tv"));

    const devices = await listVegaDevices();
    expect(devices.map((d) => [d.serial, d.state, d.vvdImage])).toEqual([
      ["amazon-abc", "running", "tv"],
      [null, "stopped", "tablet"],
    ]);
  });

  it("reports vvdImage: null (not a bogus profile) when the running image can't be confirmed", async () => {
    vegaShell.mockResolvedValue("");
    listRunningVvds.mockResolvedValue([vvd(5554, "/elsewhere/bin")]);
    runVegaDevice.mockResolvedValue(info("vvrp_internal_xyz"));

    const running = (await listVegaDevices()).find((d) => d.state === "running");
    expect(running?.kind).toBe("vvd");
    expect(running?.vvdImage).toBeNull();
  });

  it("lists the image as stopped when neither the probe nor `device info` answers", async () => {
    vegaShell.mockResolvedValue("");
    runVegaDevice.mockRejectedValue(new Error("timed out"));
    listVvdImages.mockResolvedValue([{ name: "tv", path: "/sdk/vvd/images/tv" }]);

    const devices = await listVegaDevices();
    expect(devices.map((d) => [d.serial, d.state])).toEqual([[null, "stopped"]]);
  });
});

describe("listVegaDevices — no running VVD", () => {
  it("lists the installed images without probing a device", async () => {
    listRunningVvds.mockResolvedValue([]);
    listVvdImages.mockResolvedValue([{ name: "tv", path: "/sdk/vvd/images/tv" }]);

    const devices = await listVegaDevices();
    expect(devices.map((d) => [d.serial, d.state, d.vvdImage])).toEqual([[null, "stopped", "tv"]]);
    expect(vegaShell).not.toHaveBeenCalled();
    expect(runVegaDevice).not.toHaveBeenCalled();
  });
});
