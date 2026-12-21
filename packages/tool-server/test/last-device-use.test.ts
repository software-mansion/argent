import { afterEach, describe, expect, it } from "vitest";
import { ServiceState, type ServiceSnapshot } from "@argent/registry";
import { deviceUsage, lastDeviceUse } from "../src/tools/simulator/device-services";
import { rememberLogicalKeyedDevice, resetDeviceAliases } from "../src/utils/debugger/device-alias";

const UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

function snapshot(entries: Record<string, Partial<ServiceSnapshot>>): Map<string, ServiceSnapshot> {
  return new Map(
    Object.entries(entries).map(([urn, entry]) => [
      urn,
      { state: ServiceState.RUNNING, dependents: [], ...entry },
    ])
  );
}

describe("lastDeviceUse", () => {
  it("takes the latest use across a device's services, port-keyed debugger URNs included", () => {
    const services = snapshot({
      [`SimulatorServer:${UDID}`]: { lastUsedAt: 100 },
      [`JsRuntimeDebugger:8081:${UDID}`]: { lastUsedAt: 300 },
      [`AXService:${UDID}`]: { lastUsedAt: 200 },
    });

    expect(lastDeviceUse(services, [UDID])).toEqual(new Map([[UDID, 300]]));
  });

  it("keys the result in the caller's spelling of a differently-cased URN", () => {
    const services = snapshot({ [`SimulatorServer:${UDID.toLowerCase()}`]: { lastUsedAt: 100 } });

    expect(lastDeviceUse(services, [UDID])).toEqual(new Map([[UDID, 100]]));
  });

  it("ignores services no tool used and non-device namespaces", () => {
    const services = snapshot({
      [`NativeDevtools:${UDID}`]: {},
      [`MetroProbe:${UDID}`]: { lastUsedAt: 300 },
    });

    expect(lastDeviceUse(services, [UDID]).size).toBe(0);
  });

  it.each([
    "IosDeviceRunner",
    "NativeDevtools",
    "AndroidDevtools",
    "ChromiumCdp",
    "ChromiumJsRuntimeDebugger",
    "TvControl",
    "AXService",
    "NetworkInspector:8081",
    "ReactProfilerSession:8081",
  ])("marks a device used only through %s", (prefix) => {
    const services = snapshot({ [`${prefix}:${UDID}`]: { lastUsedAt: 100 } });

    expect(lastDeviceUse(services, [UDID])).toEqual(new Map([[UDID, 100]]));
  });

  /** A stamp on a service that is not live means a call is using it now. */
  it.each([ServiceState.STARTING, ServiceState.TERMINATING])(
    "counts a stamped service that is %s",
    (state) => {
      const services = snapshot({ [`SimulatorServer:${UDID}`]: { lastUsedAt: 100, state } });

      expect(lastDeviceUse(services, [UDID])).toEqual(new Map([[UDID, 100]]));
    }
  );

  /** Their nodes stay RUNNING after the device shuts down, and serials are reused. */
  it("ignores session services that outlive their device", () => {
    const services = snapshot({
      [`ScreenRecordingSession:${UDID}`]: { lastUsedAt: 100 },
      [`NativeProfilerSession:${UDID}`]: { lastUsedAt: 200 },
      "AndroidTvControl:emulator-5554": { lastUsedAt: 300 },
      "AndroidNetworkInspector:emulator-5554:com.example": { lastUsedAt: 400 },
      "AndroidNetworkShaper:emulator-5554": { lastUsedAt: 500 },
      "AndroidChromeCdp:emulator-5554": { lastUsedAt: 600 },
    });

    expect(lastDeviceUse(services, [UDID, "emulator-5554"]).size).toBe(0);
  });
});

describe("deviceUsage", () => {
  afterEach(() => resetDeviceAliases());

  it("lists a device once across its services, ext: id, case and :tcp, with the latest use", () => {
    const services = snapshot({
      [`SimulatorServer:ext:acme-3f2a9c:${UDID}`]: { lastUsedAt: 100, busy: true },
      [`AXService:${UDID.toLowerCase()}`]: { lastUsedAt: 300 },
      [`NativeDevtools:${UDID}:tcp`]: { lastUsedAt: 200 },
      "AndroidDevtools:emulator-5554": { lastUsedAt: 50 },
      "JsRuntimeDebugger:8081:emulator-5554": { lastUsedAt: 70 },
    });

    expect(deviceUsage(services)).toEqual([
      { id: UDID, platform: "ios", lastUsedAt: 300, busy: true },
      { id: "emulator-5554", platform: "android", lastUsedAt: 70, busy: false },
    ]);
  });

  it("adds the holder of a held device, and lists a held device no tool call used from its claim", () => {
    const services = snapshot({ [`SimulatorServer:${UDID}`]: { lastUsedAt: 300 } });
    const held = [
      { device: UDID.toLowerCase(), session: "a", since: 400, until: 900 },
      { device: "emulator-5554", session: "b", since: 50, until: 800 },
      { device: "emulator-5556", session: "b", since: 70, until: 800 },
    ];
    const used = [{ device: "emulator-5556", lastUsedAt: 60, busy: true }];

    expect(deviceUsage(services, held, used)).toEqual([
      {
        id: UDID,
        platform: "ios",
        lastUsedAt: 300,
        busy: false,
        heldBy: { session: "a", until: 900 },
      },
      {
        id: "emulator-5556",
        platform: "android",
        lastUsedAt: 60,
        busy: true,
        heldBy: { session: "b", until: 800 },
      },
      {
        id: "emulator-5554",
        platform: "android",
        lastUsedAt: 50,
        busy: false,
        heldBy: { session: "b", until: 800 },
      },
    ]);
  });

  it("leaves out a Metro logicalDeviceId a call named", () => {
    rememberLogicalKeyedDevice("logical-abc", "logical-abc");
    const used = [
      { device: "logical-abc", lastUsedAt: 10, busy: false },
      { device: "emulator-5554", lastUsedAt: 20, busy: false },
    ];
    expect(deviceUsage(snapshot({}), [], used).map((use) => use.id)).toEqual(["emulator-5554"]);
  });

  it("reports a physical or remote UDID in upper case and a serial as its latest use spelled it", () => {
    const services = snapshot({
      "IosDeviceRunner:00008110-001a2b3c4d5e801e": { lastUsedAt: 100 },
      [`SimulatorServer:remote:${UDID.toLowerCase()}`]: { lastUsedAt: 100 },
      "AndroidDevtools:R58M12ABCDE": { lastUsedAt: 100 },
      "SimulatorServer:r58m12abcde": { lastUsedAt: 200 },
    });

    expect(deviceUsage(services)).toEqual([
      { id: "00008110-001A2B3C4D5E801E", platform: "ios", lastUsedAt: 100, busy: false },
      { id: `remote:${UDID}`, platform: "ios-remote", lastUsedAt: 100, busy: false },
      { id: "r58m12abcde", platform: "android", lastUsedAt: 200, busy: false },
    ]);
  });

  it("merges the calls that used a device with its service stamps and holds", () => {
    const services = snapshot({
      [`SimulatorServer:${UDID.toLowerCase()}`]: { lastUsedAt: 100 },
      "ChromiumCdp:chromium-cdp-9333": { lastUsedAt: 400 },
    });
    const used = [
      { device: UDID, lastUsedAt: 200, busy: false },
      { device: "emulator-5554", lastUsedAt: 300, busy: true },
      { device: "chromium-cdp-9333", lastUsedAt: 50, busy: false },
    ];
    const held = [{ device: UDID, session: "a", since: 150, until: 900 }];

    expect(deviceUsage(services, held, used)).toEqual([
      {
        id: UDID,
        platform: "ios",
        lastUsedAt: 200,
        busy: false,
        heldBy: { session: "a", until: 900 },
      },
      { id: "chromium-cdp-9333", platform: "chromium", lastUsedAt: 400, busy: false },
      { id: "emulator-5554", platform: "android", lastUsedAt: 300, busy: true },
    ]);
  });

  it("ignores unstamped services, non-device namespaces and sessions that outlive their device", () => {
    const services = snapshot({
      [`NativeDevtools:${UDID}`]: {},
      [`MetroProbe:${UDID}`]: { lastUsedAt: 300 },
      [`ScreenRecordingSession:${UDID}`]: { lastUsedAt: 100 },
      "AndroidTvControl:emulator-5554": { lastUsedAt: 300 },
    });

    expect(deviceUsage(services)).toEqual([]);
  });

  it("leaves out a debugger session keyed by a Metro logicalDeviceId", () => {
    rememberLogicalKeyedDevice("3f9a1c2b-logical", "3f9a1c2b-logical");
    const services = snapshot({ "JsRuntimeDebugger:8081:3f9a1c2b-logical": { lastUsedAt: 100 } });

    expect(deviceUsage(services)).toEqual([]);
  });
});
