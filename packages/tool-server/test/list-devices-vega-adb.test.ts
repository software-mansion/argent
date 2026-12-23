import { describe, it, expect, vi, beforeEach } from "vitest";

// A Fire TV on USB is also an adb transport, so the Android branch lists it too.
const ANDROID_ROWS = [
  {
    serial: "FIRETV0001",
    state: "device",
    isEmulator: false,
    model: null,
    avdName: null,
    sdkLevel: null,
  },
  {
    serial: "PIXEL0001",
    state: "device",
    isEmulator: false,
    model: "Pixel 8",
    avdName: null,
    sdkLevel: 35,
  },
];
vi.mock("../src/utils/adb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/adb")>();
  return {
    ...actual,
    listAndroidDevices: vi.fn(async () => ANDROID_ROWS),
    listAvds: vi.fn(async () => []),
  };
});
vi.mock("../src/utils/ios-devices", () => ({
  scanIosSimulators: vi.fn(async () => ({ simulators: [], timedOut: false })),
  simctlListTimeoutAdvice: () => "",
}));
vi.mock("../src/utils/sim-remote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/sim-remote")>()),
  simctlListDevices: vi.fn(async () => ({ devices: {} })),
}));
vi.mock("../src/utils/chromium-discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/chromium-discovery")>();
  return { ...actual, discoverChromiumDevices: vi.fn(async () => []) };
});
vi.mock("../src/utils/vega-devices", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/vega-devices")>();
  return {
    ...actual,
    listVegaDevices: vi.fn(async () => []),
    listVegaAdbDevices: vi.fn(async () => [
      {
        platform: "vega",
        serial: "vega-FIRETV0001",
        vvdImage: null,
        kind: "device",
        state: "running",
        product: "ftv-product",
        profile: null,
        buildDescription: "OS 1.1 (Release/1)",
      },
    ]),
  };
});

import { Registry } from "@argent/registry";
import { createListDevicesTool } from "../src/tools/devices/list-devices";

const listDevicesTool = createListDevicesTool(new Registry());

beforeEach(() => {
  vi.clearAllMocks();
});

describe("list-devices with a Vega device on adb", () => {
  it("lists the device once, as Vega, and keeps the other Android devices", async () => {
    const { devices } = await listDevicesTool.execute!({}, {});
    const rows = devices.map((d) => [d.platform, "serial" in d ? d.serial : undefined]);
    expect(rows).toContainEqual(["vega", "vega-FIRETV0001"]);
    expect(rows).toContainEqual(["android", "PIXEL0001"]);
    expect(rows).not.toContainEqual(["android", "FIRETV0001"]);
  });
});
