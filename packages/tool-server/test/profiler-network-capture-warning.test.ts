import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";

// Which apps have live native network capture, per device id asked about.
const live = vi.fn<(deviceId: string) => string[]>();
// Which devices have live native network capture, per app asked about.
const liveDevices = vi.fn<(packageName: string) => string[]>();
// Which serials have live native network capture for any app.
const liveSerials = vi.fn<() => string[]>();
vi.mock("../src/blueprints/android-network-inspector", async (importActual) => ({
  ...(await importActual<typeof import("../src/blueprints/android-network-inspector")>()),
  liveAndroidNetworkCaptures: (deviceId: string) => live(deviceId),
  liveAndroidNetworkCaptureDevices: (packageName: string) => liveDevices(packageName),
  liveAndroidNetworkCaptureSerials: () => liveSerials(),
}));

type ProbeOptions = { awaitSerials?: readonly string[]; waitSerials?: readonly string[] };

// Where the profiled runtime is found, for a logicalDeviceId session.
const { NOT_FOUND, foundOn } = vi.hoisted(() => ({
  NOT_FOUND: { found: [] as string[], unresolved: [] as string[] },
  foundOn: (...found: string[]) => ({ found, unresolved: [] as string[] }),
}));
const findRuntimeDevices = vi.fn(
  async (_cdp: unknown, _opts?: ProbeOptions): Promise<RuntimeDevices> => NOT_FOUND
);
vi.mock("../src/utils/debugger/runtime-device", () => ({
  findRuntimeDevices: (cdp: unknown, opts?: ProbeOptions) => findRuntimeDevices(cdp, opts),
}));

// The same two lookups for iOS apps.
const liveIos = vi.fn<(deviceId: string) => string[]>();
const liveIosDevices = vi.fn<(bundleId: string) => string[]>();
vi.mock("../src/blueprints/ios-network-records", async (importActual) => ({
  ...(await importActual<typeof import("../src/blueprints/ios-network-records")>()),
  liveIosNetworkCaptures: (deviceId: string) => liveIos(deviceId),
  liveIosNetworkCaptureDevices: (bundleId: string) => liveIosDevices(bundleId),
}));

// The real services the "after a stop" cases run reach no device: every adb
// call fails as on a device that went offline, and every simctl call succeeds.
vi.mock("../src/utils/adb", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/adb")>();
  const offline = async () => {
    throw new Error("adb: device offline");
  };
  return {
    ...actual,
    adbShell: vi.fn(offline),
    adbShellInput: vi.fn(offline),
    runAdb: vi.fn(offline),
    adbReverse: vi.fn(offline),
    removeAdbReverse: vi.fn(offline),
  };
});
type ExecCb = (err: Error | null, out: { stdout: string; stderr: string }) => void;
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (_cmd: string, args: readonly string[], opts: unknown, cb?: ExecCb) => {
      const callback = (typeof opts === "function" ? opts : cb!) as ExecCb;
      const stdout = args.join(" ").includes("simctl list") ? JSON.stringify({ devices: {} }) : "";
      callback(null, { stdout, stderr: "" });
    },
  };
});
vi.mock("@argent/native-devtools-ios", () => ({
  bootstrapDylibPath: () => "/fake/dylibs/libArgentInjectionBootstrap.dylib",
  bootstrapDylibPathTcp: () => "/fake/dylibs/tcp/libArgentInjectionBootstrap.dylib",
  bootstrapDylibPathTvos: () => "/fake/dylibs/tvos/libArgentInjectionBootstrap.dylib",
  tcpInjectionDylibs: () => [],
  axServiceBinaryPath: () => "/fake/ax-service",
  axServiceBinaryPathTcp: () => "/fake/ax-service-tcp",
}));
vi.mock("../src/utils/ios-devices", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: vi.fn(async () => false),
}));
vi.mock("../src/utils/check-deps", () => ({
  ensureDeps: vi.fn(async () => {}),
  ensureDep: vi.fn(async () => {}),
}));
vi.mock("../src/tools/profiler/native-profiler/platforms/android", () => ({
  startNativeProfilerAndroid: vi.fn(async () => ({
    status: "recording",
    pid: 2,
    traceFile: "/android.pftrace",
  })),
}));
vi.mock("../src/tools/profiler/native-profiler/platforms/ios", () => ({
  startNativeProfilerIos: vi.fn(async () => ({
    status: "recording",
    pid: 1,
    traceFile: "/ios.trace",
  })),
}));

import { nativeNetworkCaptureWarning } from "../src/utils/profiler-shared/network-capture-warning";
import { nativeProfilerStartTool } from "../src/tools/profiler/native-profiler/native-profiler-start";
import { startNativeProfilerAndroid } from "../src/tools/profiler/native-profiler/platforms/android";
import { createReactProfilerStartTool } from "../src/tools/profiler/react/react-profiler-start";
import {
  READ_STATE_SCRIPT,
  REACT_NATIVE_PROFILER_SETUP_SCRIPT,
} from "../src/utils/react-profiler/scripts";
import type { NativeProfilerSessionApi } from "../src/blueprints/native-profiler-session";
import type { RuntimeAppMetadata } from "../src/blueprints/js-runtime-debugger";
import type { RuntimeDevices } from "../src/utils/debugger/runtime-device";
import { rememberLogicalKeyedDevice, resetDeviceAliases } from "../src/utils/debugger/device-alias";
import { registerCaptureOnDemandSender } from "../src/utils/profiling-devices";
import {
  androidNetworkInspectorBlueprint,
  androidNetworkInspectorRef,
} from "../src/blueprints/android-network-inspector";
import { nativeDevtoolsBlueprint, type NativeDevtoolsApi } from "../src/blueprints/native-devtools";
import { resolveDevice } from "../src/utils/device-info";
import { processScopedUdid } from "./helpers/process-scoped-udid";

const SERIAL = "emulator-5554";
const IOS_UDID = "11111111-2222-3333-4444-555555555555";
const PKG = "com.example.networktest";
const OTHER_PKG = "com.example.other";
/** A Metro logicalDeviceId: what device_id is once two devices share one Metro. */
const LOGICAL = "a".repeat(64);
const ANDROID_APP: RuntimeAppMetadata = { appId: PKG, platform: "android" };

beforeEach(() => {
  live.mockReset();
  live.mockReturnValue([]);
  liveDevices.mockReset();
  liveDevices.mockReturnValue([]);
  liveIos.mockReset();
  liveIos.mockReturnValue([]);
  liveIosDevices.mockReset();
  liveIosDevices.mockReturnValue([]);
  liveSerials.mockReset();
  liveSerials.mockReturnValue([]);
  findRuntimeDevices.mockReset();
  findRuntimeDevices.mockResolvedValue(NOT_FOUND);
  resetDeviceAliases();
});

/** Capture is on for `apps` on SERIAL only, looked up the way the inspector keys it. */
function captureOnSerial(...apps: string[]): void {
  live.mockImplementation((deviceId) => (deviceId === SERIAL ? apps : []));
  liveDevices.mockImplementation((packageName) => (apps.includes(packageName) ? [SERIAL] : []));
}

/** What connecting the debugger with a logicalDeviceId records. */
function connectedWithLogicalId(): void {
  rememberLogicalKeyedDevice(LOGICAL, LOGICAL);
}

describe("nativeNetworkCaptureWarning", () => {
  it("is undefined when no app on the device has live capture", () => {
    expect(nativeNetworkCaptureWarning(SERIAL)).toBeUndefined();
    expect(live).toHaveBeenCalledWith(SERIAL);
  });

  it("names the app, says capture can change timings, and says how to end it", () => {
    live.mockReturnValue([PKG]);

    const warning = nativeNetworkCaptureWarning(SERIAL);

    expect(warning).toContain(`Native network capture is on for ${PKG} on this device`);
    expect(warning).toContain("Argent's in-app agent can run in the processes of that app");
    expect(warning).toContain("can slow the app");
    expect(warning).toContain("timings");
    expect(warning).toContain(
      "stop this profile, call network-capture-stop for that app, then restart-app and profile again"
    );
  });

  it("names every app when several have live capture", () => {
    live.mockReturnValue([PKG, "com.example.other"]);

    const warning = nativeNetworkCaptureWarning(SERIAL);

    expect(warning).toContain(`on for ${PKG}, com.example.other on this device`);
    expect(warning).toContain("in the processes of these apps");
    expect(warning).toContain("call network-capture-stop for each of these apps");
  });

  it("names an iOS app with the remedy that ends capture there", () => {
    liveIos.mockImplementation((deviceId) => (deviceId === IOS_UDID ? [PKG] : []));

    const warning = nativeNetworkCaptureWarning(IOS_UDID);

    expect(warning).toContain(`Native network capture is on for ${PKG} on this device`);
    expect(warning).toContain(
      "Argent's in-app agent captures the requests of that app's processes"
    );
    expect(warning).toContain("can slow the app");
    expect(warning).toContain(
      "stop this profile, call network-capture-stop for that app, then restart-app and profile again"
    );
    expect(warning).not.toContain("stop-all-simulator-servers");
  });

  it("is undefined, not a throw, when the lookup fails", () => {
    live.mockImplementation(() => {
      throw new Error("lookup failed");
    });

    expect(nativeNetworkCaptureWarning(SERIAL)).toBeUndefined();
  });

  describe("for a device_id that is a Metro logicalDeviceId", () => {
    it("names the devices with capture on for the profiled app, since the id names none", () => {
      connectedWithLogicalId();
      liveDevices.mockImplementation((packageName) =>
        packageName === PKG ? [SERIAL, "emulator-5556"] : []
      );

      const warning = nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP);

      expect(liveDevices).toHaveBeenCalledWith(PKG);
      expect(warning).toContain(
        `Native network capture is on for ${PKG} on ${SERIAL}, emulator-5556, one of which may be the device this profile runs on`
      );
      expect(warning).toContain("logicalDeviceId");
      expect(warning).toContain("can slow the app");
      expect(warning).toContain(
        `call network-capture-stop for ${PKG} on each of those devices, then restart-app`
      );
    });

    it("is undefined when capture is on only for other apps", () => {
      connectedWithLogicalId();
      captureOnSerial(OTHER_PKG);

      expect(nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP)).toBeUndefined();
    });

    it("is undefined for an iOS runtime, even when an Android device captures the same app id", () => {
      connectedWithLogicalId();
      captureOnSerial(PKG);

      expect(nativeNetworkCaptureWarning(LOGICAL, { appId: PKG, platform: "ios" })).toBeUndefined();
    });

    it("names the simulators with capture on for an iOS runtime's app", () => {
      connectedWithLogicalId();
      liveIosDevices.mockImplementation((bundleId) => (bundleId === PKG ? [IOS_UDID] : []));

      const warning = nativeNetworkCaptureWarning(LOGICAL, { appId: PKG, platform: "ios" });

      expect(liveIosDevices).toHaveBeenCalledWith(PKG);
      expect(liveDevices).not.toHaveBeenCalled();
      expect(warning).toContain(
        `Native network capture is on for ${PKG} on ${IOS_UDID}, which may be the device this profile runs on`
      );
      expect(warning).toContain("captures the requests of that app's processes there");
      expect(warning).toContain(
        `call network-capture-stop for ${PKG} on that device, then restart-app and profile again`
      );
    });

    it("is undefined for an Android runtime when only an iOS simulator captures the app id", () => {
      connectedWithLogicalId();
      liveIosDevices.mockReturnValue([IOS_UDID]);

      expect(nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP)).toBeUndefined();
    });

    it("is undefined when the runtime did not say its app or platform", () => {
      connectedWithLogicalId();
      captureOnSerial(PKG);

      expect(nativeNetworkCaptureWarning(LOGICAL)).toBeUndefined();
      expect(nativeNetworkCaptureWarning(LOGICAL, { platform: "android" })).toBeUndefined();
      expect(nativeNetworkCaptureWarning(LOGICAL, { appId: PKG })).toBeUndefined();
    });

    it("checks only the device the runtime was found on, and names it", () => {
      connectedWithLogicalId();
      captureOnSerial(PKG, OTHER_PKG);

      const warning = nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, foundOn(SERIAL));

      expect(live).toHaveBeenCalledWith(SERIAL);
      expect(liveDevices).not.toHaveBeenCalled();
      expect(warning).toContain(
        `Native network capture is on for ${PKG}, ${OTHER_PKG} on ${SERIAL}, the device this profile runs on:`
      );
      expect(warning).toContain(
        `network-capture-stop with udid ${SERIAL} for each of these apps, then restart-app on ${SERIAL}`
      );
    });

    it("is undefined when capture is on for the app only on a device the runtime was not found on", () => {
      connectedWithLogicalId();
      captureOnSerial(PKG);

      expect(
        nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, foundOn("emulator-5556"))
      ).toBeUndefined();
      expect(liveDevices).not.toHaveBeenCalled();
    });

    describe("on a device found under two adb transports", () => {
      const USB = "R58M123ABC";
      const WIRELESS = "192.168.1.5:5555";

      it("finds capture kept under either serial, in either order, and names that serial", () => {
        connectedWithLogicalId();
        live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [PKG] : []));

        for (const devices of [
          [USB, WIRELESS],
          [WIRELESS, USB],
        ]) {
          const warning = nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, foundOn(...devices));

          expect(warning).toContain(
            `Native network capture is on for ${PKG} on ${WIRELESS}, the device this profile runs on:`
          );
          expect(warning).toContain(
            `call network-capture-stop with udid ${WIRELESS} for that app, then restart-app on ${WIRELESS}`
          );
        }
        expect(liveDevices).not.toHaveBeenCalled();
      });

      it("names each app with the serial its capture is under when both serials have some", () => {
        connectedWithLogicalId();
        live.mockImplementation((deviceId) =>
          deviceId === USB ? [OTHER_PKG] : deviceId === WIRELESS ? [PKG] : []
        );

        const warning = nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, foundOn(USB, WIRELESS));

        expect(warning).toBe(
          `Native network capture is on for ${PKG}, ${OTHER_PKG} on ${USB} and ${WIRELESS}, ` +
            `adb serials of the device this profile runs on: Argent's in-app agent can run in the ` +
            `processes of these apps. It can slow the app, so the timings in this profile can differ ` +
            `from a run without it. To profile without it, stop this profile, call network-capture-stop ` +
            `for ${OTHER_PKG} with udid ${USB}, ${PKG} with udid ${WIRELESS}, then ` +
            `restart-app on ${USB} and profile again.`
        );
      });

      // An emulator has no hardware key, so the same app can be captured under both serials.
      it("names an app captured under both serials once", () => {
        connectedWithLogicalId();
        live.mockImplementation((deviceId) =>
          deviceId === USB || deviceId === WIRELESS ? [PKG] : []
        );

        const warning = nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, foundOn(USB, WIRELESS));

        expect(warning).toBe(
          `Native network capture is on for ${PKG} on ${USB} and ${WIRELESS}, adb serials of the ` +
            `device this profile runs on: Argent's in-app agent can run in the processes of that ` +
            `app. It can slow the app, so the timings in this profile can differ from a run without ` +
            `it. To profile without it, stop this profile, call network-capture-stop ` +
            `for ${PKG} with udid ${USB}, ${PKG} with udid ${WIRELESS}, then restart-app on ${USB} ` +
            `and profile again.`
        );
      });

      describe("with a serial whose logcat could not be read", () => {
        const unresolvedOn = (found: string, ...unresolved: string[]) => ({
          found: [found],
          unresolved,
        });

        // Capture for another app there is not named, nor stopped: the serial
        // may be another device.
        it("names it as one that may also be the profiled device when capture is on for the app there", () => {
          connectedWithLogicalId();
          live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [OTHER_PKG, PKG] : []));

          const warning = nativeNetworkCaptureWarning(
            LOGICAL,
            ANDROID_APP,
            unresolvedOn(USB, WIRELESS)
          );

          expect(warning).toBe(
            `Native network capture is on for ${PKG} on ${WIRELESS}, which may also be the device ` +
              `this profile runs on: its logcat could not be read to tell. Argent's in-app agent ` +
              `can run in the processes of that app there. It can slow the app, so the timings in this ` +
              `profile can differ from a run without it. To profile without it, stop this profile, ` +
              `call network-capture-stop for ${PKG} with udid ${WIRELESS}, then ` +
              `restart-app on ${USB} and profile again.`
          );
          expect(liveDevices).not.toHaveBeenCalled();
        });

        it("names each of several such serials, and how to stop capture under each", () => {
          const OTHER_WIRELESS = "10.0.0.8:5555";
          connectedWithLogicalId();
          live.mockImplementation((deviceId) =>
            deviceId === WIRELESS || deviceId === OTHER_WIRELESS ? [PKG] : []
          );

          const warning = nativeNetworkCaptureWarning(
            LOGICAL,
            ANDROID_APP,
            unresolvedOn(USB, WIRELESS, OTHER_WIRELESS)
          );

          expect(warning).toBe(
            `Native network capture is on for ${PKG} on ${WIRELESS}, ${OTHER_WIRELESS}, each of which ` +
              `may also be the device this profile runs on: their logcats could not be read to tell. ` +
              `Argent's in-app agent can run in the processes of that app there. It can slow the ` +
              `app, so the timings in this profile can differ from a run without it. To profile ` +
              `without it, stop this profile, call network-capture-stop for ${PKG} ` +
              `with udid ${WIRELESS}, ${PKG} with udid ${OTHER_WIRELESS}, then restart-app on ` +
              `${USB} and profile again.`
          );
        });

        // Two sets of steps would have the agent stop the run it just restarted,
        // and could name two serials of one device to restart.
        it("names it in the found device's warning, with one set of steps", () => {
          const OTHER_DEVICE = "10.0.0.7:5555";
          connectedWithLogicalId();
          live.mockImplementation((deviceId) =>
            deviceId === WIRELESS ? [OTHER_PKG] : deviceId === OTHER_DEVICE ? [PKG] : []
          );

          const warning = nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, {
            found: [USB, WIRELESS],
            unresolved: [OTHER_DEVICE],
          });

          expect(warning).toBe(
            `Native network capture is on for ${OTHER_PKG} on ${WIRELESS}, the device this profile ` +
              `runs on: Argent's in-app agent can run in the processes of that app. Native ` +
              `network capture is also on for ${PKG} on ${OTHER_DEVICE}, which may also be the ` +
              `device this profile runs on: its logcat could not be read to tell. Argent's ` +
              `in-app agent can run in the processes of that app there. It can slow the app, so the ` +
              `timings in this profile can differ from a run without it. To profile without it, ` +
              `stop this profile, call network-capture-stop for ${OTHER_PKG} with ` +
              `udid ${WIRELESS}, ${PKG} with udid ${OTHER_DEVICE}, then restart-app on ${WIRELESS} ` +
              `and profile again.`
          );
        });

        it("is undefined when capture there is only for other apps, or the runtime is not Android", () => {
          connectedWithLogicalId();
          live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [OTHER_PKG] : []));

          expect(
            nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP, unresolvedOn(USB, WIRELESS))
          ).toBeUndefined();

          live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [PKG] : []));

          expect(
            nativeNetworkCaptureWarning(
              LOGICAL,
              { appId: PKG, platform: "ios" },
              unresolvedOn(USB, WIRELESS)
            )
          ).toBeUndefined();
          expect(
            nativeNetworkCaptureWarning(LOGICAL, undefined, unresolvedOn(USB, WIRELESS))
          ).toBeUndefined();
        });
      });
    });
  });

  it("does not look at other devices for a device_id that names a device", () => {
    // Profiling the app on emulator-5556 while capture is on for it on SERIAL.
    captureOnSerial(PKG);

    expect(nativeNetworkCaptureWarning("emulator-5556", ANDROID_APP)).toBeUndefined();
    expect(liveDevices).not.toHaveBeenCalled();
  });
});

/** Dials the native-devtools service as the app's agent does, and acknowledges each request. */
function connectApp(socketPath: string): Promise<{ close(): void }> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const sock = net.createConnection(socketPath, () => {
      sock.write(JSON.stringify({ type: "Control", payload: { bundleId: PKG } }) + "\n");
      resolve({ close: () => sock.destroy() });
    });
    sock.once("error", reject);
    sock.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const frame = JSON.parse(line) as { type?: string; payload?: { id?: number } };
        if (frame.type === "CDP" && frame.payload?.id !== undefined) {
          sock.write(
            JSON.stringify({ type: "CDP", payload: { id: frame.payload.id, result: {} } }) + "\n"
          );
        }
      }
    });
  });
}

describe("native-profiler-start", () => {
  function session(platform: "ios" | "android"): NativeProfilerSessionApi {
    return { platform } as NativeProfilerSessionApi;
  }

  describe("after network-capture-stop, with the real capture services", () => {
    it("warns on Android while capture is started, and not once it is stopped", async () => {
      const actual = await vi.importActual<
        typeof import("../src/blueprints/android-network-inspector")
      >("../src/blueprints/android-network-inspector");
      live.mockImplementation(actual.liveAndroidNetworkCaptures);
      liveDevices.mockImplementation(actual.liveAndroidNetworkCaptureDevices);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      // The agent's binaries are gitignored build output, so stand in for them.
      const binRoot = fs.mkdtempSync(path.join(os.tmpdir(), "argent-profiler-network-"));
      for (const file of [
        "network-inspector.jar",
        "x86_64/libjvmti_network_inspector.so",
        "arm64-v8a/libjvmti_network_inspector.so",
      ]) {
        const at = path.join(binRoot, "network-inspector", file);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, file);
      }
      vi.stubEnv("ARGENT_NATIVE_DEVTOOLS_ANDROID_BIN_DIR", binRoot);
      const ref = androidNetworkInspectorRef(resolveDevice(SERIAL), PKG, 8081);
      const inspector = await androidNetworkInspectorBlueprint.factory(
        {},
        ref.urn.slice(ref.urn.indexOf(":") + 1),
        ref.options
      );
      try {
        // adb did not answer, so capture is started and the next launch attaches.
        await expect(inspector.api.startCapture(8081)).resolves.toMatchObject({ armed: false });
        expect(inspector.api.isStarted()).toBe(true);
        const during = await nativeProfilerStartTool.execute(
          { session: session("android") } as never,
          { device_id: SERIAL }
        );
        expect(during.warning).toContain(`Native network capture is on for ${PKG}`);

        await inspector.api.stopCapture();
        const after = await nativeProfilerStartTool.execute(
          { session: session("android") } as never,
          { device_id: SERIAL }
        );

        expect(after).toEqual({ status: "recording", pid: 2, traceFile: "/android.pftrace" });
        connectedWithLogicalId();
        expect(nativeNetworkCaptureWarning(LOGICAL, ANDROID_APP)).toBeUndefined();
      } finally {
        await inspector.dispose();
        stderr.mockRestore();
        vi.unstubAllEnvs();
        fs.rmSync(binRoot, { recursive: true, force: true });
      }
    });

    it("warns on iOS while capture is started, and not once it is stopped", async () => {
      const actual = await vi.importActual<typeof import("../src/blueprints/ios-network-records")>(
        "../src/blueprints/ios-network-records"
      );
      liveIos.mockImplementation(actual.liveIosNetworkCaptures);
      liveIosDevices.mockImplementation(actual.liveIosNetworkCaptureDevices);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const udid = processScopedUdid("-2222-3333-4444-555555555555");
      const device = resolveDevice(udid);
      const instance = await nativeDevtoolsBlueprint.factory({}, device, { device });
      const api = instance.api as NativeDevtoolsApi;
      try {
        const app = await connectApp(api.socketPath);
        await vi.waitFor(() => expect(api.isConnected(PKG)).toBe(true));
        await expect(api.startNetworkCapture(PKG, 8081)).resolves.toBe(true);
        const during = await nativeProfilerStartTool.execute({ session: session("ios") } as never, {
          device_id: udid,
        });
        expect(during.warning).toContain(`Native network capture is on for ${PKG}`);

        await expect(api.stopNetworkCapture(PKG)).resolves.toEqual({ confirmed: true });
        const after = await nativeProfilerStartTool.execute({ session: session("ios") } as never, {
          device_id: udid,
        });

        expect(after).toEqual({ status: "recording", pid: 1, traceFile: "/ios.trace" });
        connectedWithLogicalId();
        expect(
          nativeNetworkCaptureWarning(LOGICAL, { appId: PKG, platform: "ios" })
        ).toBeUndefined();
        app.close();
      } finally {
        await instance.dispose();
        stderr.mockRestore();
      }
    });
  });

  it("warns on Android when native network capture is live", async () => {
    live.mockReturnValue([PKG]);

    const result = await nativeProfilerStartTool.execute({ session: session("android") } as never, {
      device_id: SERIAL,
    });

    expect(live).toHaveBeenCalledWith(SERIAL);
    expect(result).toMatchObject({ status: "recording", pid: 2 });
    expect(result.warning).toContain(`Native network capture is on for ${PKG}`);
  });

  it("adds no warning on Android when no capture is live", async () => {
    const result = await nativeProfilerStartTool.execute({ session: session("android") } as never, {
      device_id: SERIAL,
    });

    expect(result).toEqual({ status: "recording", pid: 2, traceFile: "/android.pftrace" });
  });

  it("keeps the device's own warning alongside the capture warning", async () => {
    live.mockReturnValue([PKG]);
    vi.mocked(startNativeProfilerAndroid).mockResolvedValueOnce({
      status: "recording",
      pid: 2,
      traceFile: "/android.pftrace",
      warning: "This trace will have no CPU hotspots.",
    } as never);

    const result = await nativeProfilerStartTool.execute({ session: session("android") } as never, {
      device_id: SERIAL,
    });

    expect(result.warning).toContain("This trace will have no CPU hotspots.");
    expect(result.warning).toContain(`Native network capture is on for ${PKG}`);
  });

  it("keeps the device's own warning when no capture is live", async () => {
    vi.mocked(startNativeProfilerAndroid).mockResolvedValueOnce({
      status: "recording",
      pid: 2,
      traceFile: "/android.pftrace",
      warning: "This trace will have no CPU hotspots.",
    } as never);

    const result = await nativeProfilerStartTool.execute({ session: session("android") } as never, {
      device_id: SERIAL,
    });

    expect(result.warning).toBe("This trace will have no CPU hotspots.");
  });

  it("warns on iOS when native network capture is on for an app of the simulator", async () => {
    liveIos.mockImplementation((deviceId) => (deviceId === IOS_UDID ? [PKG] : []));

    const result = await nativeProfilerStartTool.execute({ session: session("ios") } as never, {
      device_id: IOS_UDID,
    });

    expect(result).toMatchObject({ status: "recording", pid: 1 });
    expect(result.warning).toContain(`Native network capture is on for ${PKG}`);
    expect(result.warning).toContain("call network-capture-stop for that app");
  });

  it("adds no warning on iOS when no capture is on", async () => {
    const result = await nativeProfilerStartTool.execute({ session: session("ios") } as never, {
      device_id: IOS_UDID,
    });

    expect(result).toEqual({ status: "recording", pid: 1, traceFile: "/ios.trace" });
  });
});

describe("react-profiler-start", () => {
  /** A registry whose React profiler session starts cleanly on the first try. */
  function registryWithRuntime(
    deviceId = SERIAL,
    runtimeApp: RuntimeAppMetadata | undefined = ANDROID_APP
  ): Registry {
    const cdp = {
      isConnected: () => true,
      evaluate: vi.fn(async (script: string) => {
        if (script === REACT_NATIVE_PROFILER_SETUP_SCRIPT) return undefined;
        if (script === READ_STATE_SCRIPT) {
          return JSON.stringify({
            hookExists: true,
            rendererInterfaceFound: true,
            isRunning: false,
            owner: null,
            nowEpochMs: 1_000,
          });
        }
        // The start script.
        return JSON.stringify({
          ok: true,
          startedAtEpochMs: 1_000,
          isProfilingFlagSet: true,
          ownerInstalled: true,
        });
      }),
      send: vi.fn(async () => ({})),
    };
    const api = {
      cdp,
      port: 8081,
      deviceId,
      hermesVersion: "0.12.0",
      detectedArchitecture: "bridgeless",
      profilingActive: false,
      runtimeApp,
    };
    return {
      getSnapshot: () => ({ services: new Map() }),
      resolveService: vi.fn(async () => api),
      getServiceState: () => null,
      disposeService: vi.fn(async () => {}),
    } as unknown as Registry;
  }

  it("warns when native network capture is live on the device", async () => {
    live.mockReturnValue([PKG]);

    const result = await createReactProfilerStartTool(registryWithRuntime()).execute(
      {},
      { device_id: SERIAL, port: 8081, sample_interval_us: 100, force: false }
    );

    expect(live).toHaveBeenCalledWith(SERIAL);
    expect(result.started_at).toBe(new Date(1_000).toISOString());
    expect(result.warning).toContain(`Native network capture is on for ${PKG}`);
  });

  it("says the warning is for iOS and Android, as a Mac app's capture is never named", () => {
    // A Mac app's capture is kept by its own service, which neither lookup reads.
    expect(nativeNetworkCaptureWarning("macos-app-com.example.mac")).toBeUndefined();
    expect(createReactProfilerStartTool(registryWithRuntime()).description).toContain(
      "On iOS and Android, a warning names the apps with native network capture on"
    );
  });

  it("adds no warning when no capture is live", async () => {
    const result = await createReactProfilerStartTool(registryWithRuntime()).execute(
      {},
      { device_id: SERIAL, port: 8081, sample_interval_us: 100, force: false }
    );

    expect(result.started_at).toBe(new Date(1_000).toISOString());
    expect(result).not.toHaveProperty("warning");
  });

  describe("with two devices on one Metro, connected by logicalDeviceId", () => {
    function start(runtimeApp: RuntimeAppMetadata | undefined) {
      connectedWithLogicalId();
      return createReactProfilerStartTool(registryWithRuntime(LOGICAL, runtimeApp)).execute(
        {},
        { device_id: LOGICAL, port: 8081, sample_interval_us: 100, force: false }
      );
    }

    describe("when the runtime's device is not found", () => {
      it("warns when capture is on for the profiled app on an Android device", async () => {
        captureOnSerial(PKG);

        const result = await start(ANDROID_APP);

        expect(result.started_at).toBe(new Date(1_000).toISOString());
        expect(result.warning).toContain(
          `Native network capture is on for ${PKG} on ${SERIAL}, which may be the device this profile runs on`
        );
        expect(result.warning).toContain(
          `call network-capture-stop for ${PKG} on that device, then restart-app`
        );
      });

      it("adds no warning when capture is on only for another app", async () => {
        captureOnSerial(OTHER_PKG);

        const result = await start(ANDROID_APP);

        expect(result).not.toHaveProperty("warning");
      });

      it("adds no warning for an iOS runtime when only an Android device captures the app id", async () => {
        captureOnSerial(PKG);

        const result = await start({ appId: PKG, platform: "ios" });

        expect(result).not.toHaveProperty("warning");
      });
    });

    describe("when the runtime's device is found", () => {
      const PROFILED_SERIAL = "emulator-5556";

      it("adds no warning when capture is on for the app only on another device", async () => {
        findRuntimeDevices.mockResolvedValue(foundOn(PROFILED_SERIAL));
        captureOnSerial(PKG);

        const result = await start(ANDROID_APP);

        expect(live).toHaveBeenCalledWith(PROFILED_SERIAL);
        expect(liveDevices).not.toHaveBeenCalled();
        expect(result).not.toHaveProperty("warning");
      });

      it("warns about that device alone, by its id, when capture is on there", async () => {
        findRuntimeDevices.mockResolvedValue(foundOn(SERIAL));
        captureOnSerial(PKG);

        const result = await start(ANDROID_APP);

        expect(result.warning).toContain(
          `Native network capture is on for ${PKG} on ${SERIAL}, the device this profile runs on:`
        );
        expect(result.warning).toContain(
          `call network-capture-stop with udid ${SERIAL} for that app, then restart-app on ${SERIAL} and profile again.`
        );
        expect(result.warning).not.toContain("logicalDeviceId");
      });

      it("checks the simulator, not Android devices by app, for an iOS runtime", async () => {
        findRuntimeDevices.mockResolvedValue(foundOn(IOS_UDID));
        captureOnSerial(PKG);

        const result = await start({ appId: PKG, platform: "ios" });

        expect(live).toHaveBeenCalledWith(IOS_UDID);
        expect(liveDevices).not.toHaveBeenCalled();
        expect(result).not.toHaveProperty("warning");
      });

      it("warns an iOS runtime when capture is on for its app on the simulator it runs on", async () => {
        findRuntimeDevices.mockResolvedValue(foundOn(IOS_UDID));
        liveIos.mockImplementation((deviceId) => (deviceId === IOS_UDID ? [PKG] : []));
        liveIosDevices.mockImplementation((bundleId) => (bundleId === PKG ? [IOS_UDID] : []));

        const result = await start({ appId: PKG, platform: "ios" });

        expect(result.started_at).toBe(new Date(1_000).toISOString());
        expect(result.warning).toContain(
          `Native network capture is on for ${PKG} on ${IOS_UDID}, the device this profile runs on:`
        );
        expect(result.warning).toContain("captures the requests of that app's processes");
        expect(result.warning).toContain(
          `call network-capture-stop with udid ${IOS_UDID} for that app, then restart-app on ${IOS_UDID} and profile again.`
        );
        expect(result.warning).not.toContain("stop: true");
        expect(result.warning).not.toContain("stop-all-simulator-servers");
        expect(result.warning).not.toContain("logicalDeviceId");
      });

      it("warns when capture is kept under the device's other adb serial", async () => {
        const WIRELESS = "192.168.1.5:5555";
        findRuntimeDevices.mockResolvedValue(foundOn(SERIAL, WIRELESS));
        live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [PKG] : []));

        const result = await start(ANDROID_APP);

        expect(result.warning).toContain(
          `Native network capture is on for ${PKG} on ${WIRELESS}, the device this profile runs on:`
        );
      });

      it("asks the probe to wait in full for the serials capture is kept under", async () => {
        const WIRELESS = "192.168.1.5:5555";
        liveSerials.mockReturnValue([WIRELESS]);
        findRuntimeDevices.mockResolvedValue({ found: [SERIAL], unresolved: [WIRELESS] });
        live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [PKG] : []));

        const result = await start(ANDROID_APP);

        expect(findRuntimeDevices).toHaveBeenCalledWith(expect.anything(), {
          awaitSerials: [WIRELESS],
          waitSerials: [],
        });
        expect(result.warning).toContain(
          `Native network capture is on for ${PKG} on ${WIRELESS}, which may also be the device this profile runs on`
        );
      });

      // A provider's emulator drives its simulator-server by its `ext:` id, which
      // adb does not list, although adb read the device under its serial.
      it("asks the probe to wait for a driven id's serial without reporting it", async () => {
        const PROVIDER_ID = "ext:acme-3f2a9c:emulator-5556";
        const unregister = registerCaptureOnDemandSender(
          PROVIDER_ID,
          "ws://127.0.0.1:9000",
          () => {}
        );
        try {
          findRuntimeDevices.mockResolvedValue(foundOn(SERIAL));

          await start(ANDROID_APP);

          expect(findRuntimeDevices).toHaveBeenCalledWith(expect.anything(), {
            awaitSerials: [],
            waitSerials: ["emulator-5556"],
          });
        } finally {
          unregister();
        }
      });

      // The agent passes one serial to every tool, so capture and the
      // simulator-server are usually under the same serial.
      it("names a driven serial the probe could not read when capture is kept under it", async () => {
        const WIRELESS = "192.168.1.5:5555";
        liveSerials.mockReturnValue([WIRELESS]);
        const unregister = registerCaptureOnDemandSender(WIRELESS, "ws://127.0.0.1:9000", () => {});
        try {
          findRuntimeDevices.mockResolvedValue({ found: [SERIAL], unresolved: [WIRELESS] });
          live.mockImplementation((deviceId) => (deviceId === WIRELESS ? [PKG] : []));

          const result = await start(ANDROID_APP);

          expect(result.warning).toContain(
            `Native network capture is on for ${PKG} on ${WIRELESS}, which may also be the device this profile runs on`
          );
        } finally {
          unregister();
        }
      });

      it("still probes when the capture lookup fails", async () => {
        liveSerials.mockImplementation(() => {
          throw new Error("registry unavailable");
        });
        findRuntimeDevices.mockResolvedValue(foundOn(SERIAL));

        const result = await start(ANDROID_APP);

        expect(findRuntimeDevices).toHaveBeenCalledWith(expect.anything(), {
          awaitSerials: [],
          waitSerials: [],
        });
        expect(result.started_at).toBe(new Date(1_000).toISOString());
      });
    });
  });
});
