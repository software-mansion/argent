import { describe, it, expect, vi, beforeEach } from "vitest";

// Discovery of Vega devices on adb transports needs only the adb-protocol client.
const resolveVegaBridge = vi.fn();
const vegaRun = vi.fn();
const vegaShell = vi.fn();
vi.mock("../src/utils/vega-bridge", () => ({
  resolveVegaBridge: () => resolveVegaBridge(),
  vegaRun: (...a: unknown[]) => vegaRun(...a),
  vegaShell: (...a: unknown[]) => vegaShell(...a),
}));

import { listVegaAdbDevices } from "../src/utils/vega-devices";
import { resolveDevice } from "../src/utils/device-info";

const DEVICES = [
  "List of devices attached",
  "emulator-5554\tdevice",
  "FIRETV0001\tdevice",
  "PIXEL0001\tdevice",
  "192.168.1.20:5555\tdevice",
  "OFFLINE01\toffline",
  "",
].join("\n");

// What the probe prints on each transport: two Vega devices, and nothing on an
// Android phone, which has no `vlcm`.
const PROBE_OUTPUT: Record<string, string> = {
  "FIRETV0001": "VEGA|ftv-product|OS 1.1 (Release/1)\n",
  "192.168.1.20:5555": "VEGA|tv-product|OS 1.1 (Release/2)\n",
  "PIXEL0001": "",
};

beforeEach(() => {
  vi.clearAllMocks();
  resolveVegaBridge.mockResolvedValue({ path: "/usr/bin/adb", flavor: "adb" });
  vegaRun.mockResolvedValue({ stdout: DEVICES, stderr: "" });
  vegaShell.mockImplementation(async (serial: string) => PROBE_OUTPUT[serial] ?? "");
});

describe("listVegaAdbDevices", () => {
  it("lists only the Vega transports, with `vega-` ids", async () => {
    const devices = await listVegaAdbDevices();
    expect(devices.map((d) => [d.serial, d.kind, d.product, d.buildDescription])).toEqual([
      ["vega-FIRETV0001", "device", "ftv-product", "OS 1.1 (Release/1)"],
      ["vega-192.168.1.20:5555", "device", "tv-product", "OS 1.1 (Release/2)"],
    ]);
  });

  it("never probes the local VVD's emulator transport or an offline one", async () => {
    await listVegaAdbDevices();
    const probed = vegaShell.mock.calls.map((c) => c[0]);
    expect(probed).not.toContain("emulator-5554");
    expect(probed).not.toContain("OFFLINE01");
  });

  it("drops a transport whose probe fails instead of failing the listing", async () => {
    vegaShell.mockImplementation(async (serial: string) => {
      if (serial === "FIRETV0001") throw new Error("device offline");
      return PROBE_OUTPUT[serial] ?? "";
    });
    const devices = await listVegaAdbDevices();
    expect(devices.map((d) => d.serial)).toEqual(["vega-192.168.1.20:5555"]);
  });

  it("lists nothing without an adb-protocol client", async () => {
    resolveVegaBridge.mockResolvedValue(null);
    await expect(listVegaAdbDevices()).resolves.toEqual([]);
    expect(vegaRun).not.toHaveBeenCalled();
  });
});

describe("vega- device ids", () => {
  it("resolve to platform vega, kind device; the VVD stays kind vvd", () => {
    expect(resolveDevice("vega-FIRETV0001")).toMatchObject({ platform: "vega", kind: "device" });
    expect(resolveDevice("amazon-4a27df03c9777152")).toMatchObject({
      platform: "vega",
      kind: "vvd",
    });
  });
});
