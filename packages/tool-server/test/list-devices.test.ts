import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const execFileMock = vi.fn();
/** Returned from execFileMock: the call never answers. */
const HANG = Symbol("hang");

// Production spawns `ps` by absolute path (PS_BIN); match on basename so the mock
// fires regardless.
const isPs = (cmd: string): boolean => cmd === "ps" || cmd.endsWith("/ps");

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: readonly string[],
      opts: unknown,
      cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void
    ) => {
      const callback = typeof opts === "function" ? opts : cb!;
      const options = typeof opts === "function" ? undefined : opts;
      let result = execFileMock(cmd, args, options);
      if (result === HANG) return;
      // A test that does not model the Argent Cloud client (spawned here as
      // `sim-remote`) gets a logged-out one, which adds no note on a Mac with Xcode.
      if (cmd === "sim-remote" && !(result instanceof Error) && !result?.stdout) {
        result = Object.assign(new Error("Command failed"), {
          code: 1,
          stderr: "error: not logged in\n  hint: Run: argent cloud login\n",
        });
      }
      if (result instanceof Error) callback(result, { stdout: "", stderr: "" });
      else callback(null, result ?? { stdout: "", stderr: "" });
    },
    // `runVega` now uses spawn (for `detached`), so route the vega CLI calls
    // through the same execFileMock and surface the result as a fake child that
    // emits stdout then `close`. An Error result emits `error` (mirrors a failed /
    // timed-out CLI). Only the vega path spawns here — adb/emulator/ps stay on
    // execFile above.
    spawn: (cmd: string, args: readonly string[]) => {
      const result = execFileMock(cmd, args, undefined);
      const mkStream = () => {
        const s = new EventEmitter() as any;
        s.setEncoding = () => {};
        s.destroy = () => {};
        return s;
      };
      const child = new EventEmitter() as any;
      // 0 (not a real OS pid) on purpose: this mock only drives the happy path
      // (`close`, code 0), so reapVegaGroup never runs — but if a future timeout-path
      // test were ever routed through it, `pid <= 1` makes the reap a no-op rather than
      // letting `process.kill(-pid)` signal a real process group.
      child.pid = 0;
      child.stdout = mkStream();
      child.stderr = mkStream();
      child.kill = () => true;
      setImmediate(() => {
        if (result instanceof Error) {
          child.emit("error", result);
          return;
        }
        const out = (result ?? { stdout: "", stderr: "" }) as { stdout?: string; stderr?: string };
        if (out.stdout) child.stdout.emit("data", out.stdout);
        if (out.stderr) child.stderr.emit("data", out.stderr);
        child.emit("close", 0, null);
      });
      return child;
    },
  };
});

// `runAdb` and `listAvds` resolve adb / emulator to an absolute path before
// spawning, so a bare `cmd === "adb" / "emulator"` matcher would never fire
// on real hosts. Stub the resolver to return the bare name so existing test
// mocks keep working regardless of host SDK install state.
vi.mock("../src/utils/android-binary", () => ({
  resolveAndroidBinary: vi.fn(async (name: "adb" | "emulator") => name),
  __resetAndroidBinaryCacheForTesting: () => {},
}));

// Chromium discovery probes real TCP ports (9222 plus any persisted by a
// previous tool-server on this machine). A developer actually running an
// Chromium app would leak it into this test's device list — stub discovery
// so the result only contains what the simctl / adb mocks define.
vi.mock("../src/utils/chromium-discovery", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/chromium-discovery")>(
    "../src/utils/chromium-discovery"
  );
  return { ...actual, discoverChromiumDevices: vi.fn(async () => []) };
});

// VVD image enumeration hits the real filesystem (~/vega SDK); stub it so `vvds`
// is deterministic. Defaults to none; the dedicated test overrides per-call.
vi.mock("../src/utils/vega-sdk", () => ({ listVvdImages: vi.fn(async () => []) }));

// Physical-device discovery shells out to `xcrun devicectl` with a JSON output
// file; mock the module seam and feed rows directly. Defaults to none; the
// physical-device test overrides per-call.
vi.mock("../src/utils/ios-device/devicectl", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/ios-device/devicectl")>(
    "../src/utils/ios-device/devicectl"
  );
  return {
    ...actual,
    listIosPhysicalDevices: vi.fn(async () => []),
  };
});

// Whether a provider's simulator is foldable is read from its device set; that
// read is the seam, off by default. The plain listing is wrapped so a test can
// hold it open.
vi.mock("../src/utils/ios-devices", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/ios-devices")>(
    "../src/utils/ios-devices"
  );

  return {
    ...actual,
    checkFoldableSimulator: vi.fn(async () => false),
    scanIosSimulators: vi.fn(actual.scanIosSimulators),
  };
});

// Whether Xcode's component install is pending, set per test. Defaults to installed.
const xcodePending = vi.hoisted(() => ({ simctl: false, devicectl: false }));
vi.mock("../src/utils/xcode-first-launch", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/xcode-first-launch")>(
    "../src/utils/xcode-first-launch"
  );
  return {
    ...actual,
    xcodeFirstLaunchPending: (wrapper: "simctl" | "devicectl") => xcodePending[wrapper],
  };
});

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { Registry, TypedEventEmitter } from "@argent/registry";
import type { ToolContext } from "@argent/registry";
import {
  BRANCH_DEADLINE_MS,
  EXTERNAL_FOLDABLE_BUDGET_MS,
  createListDevicesTool,
} from "../src/tools/devices/list-devices";
import { XcodeFirstLaunchPendingError } from "../src/utils/dependency-errors";
import { deviceClaims } from "../src/utils/device-claims";
import { listIosPhysicalDevices } from "../src/utils/ios-device/devicectl";
import { discoverChromiumDevices } from "../src/utils/chromium-discovery";
import {
  __resetSimulatorRuntimeKindCacheForTesting,
  checkFoldableSimulator,
  scanIosSimulators,
} from "../src/utils/ios-devices";
import { xcodeFirstLaunchHint, xcodeInstallInstruction } from "../src/utils/xcode-first-launch";
import {
  __resetExternalDeviceCacheForTesting,
  __resetProviderWarningsForTesting,
} from "../src/utils/external-devices";
import { __resetVegaBinaryCacheForTests } from "../src/utils/vega-cli";
import { listVvdImages } from "../src/utils/vega-sdk";
import { forgetCloudAndroidAccess } from "../src/utils/cloud-android/access";
import {
  CLOUD_ANDROID_DEVICE_ID,
  __setCloudAndroidAdbForTesting,
  __setCloudAndroidCliForTesting,
  __reopenCloudAndroidForTesting,
  leaseCloudAndroidEmulator,
  releaseCloudAndroidLeases,
} from "../src/utils/cloud-android/leases";
import { startFakeCloudRouter, type FakeCloudRouter } from "./helpers/fake-cloud-router";
import { fakeCloudCli } from "./helpers/fake-cloud-cli";
import { scopeCloudMarkers } from "./helpers/cloud-markers";
import { ArgentCloudUnavailableError, argentCloudBin } from "../src/utils/argent-cloud-bin";

const listDevicesTool = createListDevicesTool(new Registry());

/** A registry where `tap` resolves `SimulatorServer:<device_id>`, like the interaction tools. */
function registryWithTap(): Registry {
  const registry = new Registry();
  for (const namespace of ["SimulatorServer", "NativeDevtools", "ChromiumCdp"]) {
    registry.registerBlueprint({
      namespace,
      getURN: (id: string) => `${namespace}:${id}`,
      factory: async () => ({
        api: {},
        dispose: async () => {},
        events: new TypedEventEmitter(),
      }),
    });
  }
  registry.registerTool({
    id: "tap",
    services: (params: { urn: string }) => ({ service: params.urn }),
    execute: async () => ({}),
  });
  return registry;
}

function simctlJson(states: Record<string, string> = {}): string {
  const json = {
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
        {
          udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
          name: "iPhone 16",
          state: "Booted",
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
          isAvailable: true,
        },
        {
          udid: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB",
          name: "iPad Pro",
          state: "Shutdown",
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Pro",
          isAvailable: true,
        },
        {
          udid: "CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC",
          name: "iPhone 16 (unavailable)",
          state: "Shutdown",
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-16",
          isAvailable: false,
        },
      ],
      "com.apple.CoreSimulator.SimRuntime.tvOS-17-5": [
        {
          udid: "DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD",
          name: "Apple TV",
          state: "Shutdown",
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.Apple-TV",
          isAvailable: true,
        },
      ],
    },
  };
  for (const sims of Object.values(json.devices)) {
    for (const sim of sims) sim.state = states[sim.udid] ?? sim.state;
  }
  return JSON.stringify(json);
}

/**
 * A non-default adb server adds a sentence to `hint`, so the developer's own
 * adb variables would decide every assertion about it. Each test starts from
 * adb's default server and sets what it exercises itself.
 */
const ADB_ENV = ["ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"];
let savedAdbEnv: Record<string, string | undefined>;

beforeEach(() => {
  execFileMock.mockReset();
  // A test whose simctl never answers leaves its set listing in flight, and
  // later listings of that set would share it.
  __resetSimulatorRuntimeKindCacheForTesting();
  savedAdbEnv = Object.fromEntries(ADB_ENV.map((name) => [name, process.env[name]]));
  for (const name of ADB_ENV) delete process.env[name];
});

afterEach(() => {
  for (const name of ADB_ENV) {
    if (savedAdbEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedAdbEnv[name];
  }
});

describe("list-devices", () => {
  // These cases model a Mac with Xcode: the simctl mocks answer, and the cloud
  // client is logged out, which adds no note there. On a Linux CI runner the
  // real platform would add the "cannot run iOS simulators" note to each.
  const realPlatform = process.platform;
  beforeEach(() =>
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
  );
  afterEach(() =>
    Object.defineProperty(process, "platform", { value: realPlatform, configurable: true })
  );

  it("merges iOS simulators and Android devices into a single tagged array", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: simctlJson(), stderr: "" };
      }
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        const shellCmd = args[3] ?? "";
        if (shellCmd.includes("ro.product.model")) return { stdout: "Pixel_3a\n", stderr: "" };
        if (shellCmd.includes("ro.build.version.sdk")) return { stdout: "34\n", stderr: "" };
        if (shellCmd.includes("ro.kernel.qemu.avd_name"))
          return { stdout: "Pixel_3a_API_34\n", stderr: "" };
      }
      if (cmd === "emulator" && args[0] === "-list-avds") {
        return { stdout: "Pixel_3a_API_34\nPixel_7_API_34\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    // Every device has a `platform` discriminator; there is no separate iOS/Android
    // list the caller has to merge.
    for (const d of result.devices) {
      expect(d.platform === "ios" || d.platform === "android").toBe(true);
    }

    const ios = result.devices.filter((d) => d.platform === "ios") as Array<{
      platform: "ios";
      udid: string;
      name: string;
      state: string;
      runtimeKind?: "mobile" | "tv";
    }>;
    // Unavailable simulators are filtered out. tvOS simulators are now included
    // (tagged runtimeKind "tv") so Apple TV targets are discoverable; iOS
    // simulators are tagged "mobile".
    expect(ios.map((d) => d.name).sort()).toEqual(["Apple TV", "iPad Pro", "iPhone 16"]);
    // Booted iOS devices come before shut-down ones.
    expect(ios[0]!.state).toBe("Booted");
    expect(ios[0]!.name).toBe("iPhone 16");
    // The tvOS simulator carries the "tv" runtime kind; iOS ones are "mobile".
    expect(ios.find((d) => d.name === "Apple TV")?.runtimeKind).toBe("tv");
    expect(ios.find((d) => d.name === "iPhone 16")?.runtimeKind).toBe("mobile");

    const android = result.devices.filter((d) => d.platform === "android") as Array<{
      platform: "android";
      serial: string;
      sdkLevel: number | null;
      avdName: string | null;
      isEmulator: boolean;
    }>;
    expect(android).toHaveLength(2);
    expect(android[0]).toMatchObject({
      serial: "emulator-5554",
      sdkLevel: 34,
      avdName: "Pixel_3a_API_34",
      isEmulator: true,
    });

    // AVDs come from `emulator -list-avds`. The running one is listed once, as
    // its emulator; the other is an entry with no serial, booted by name.
    expect(android[1]).toEqual({
      platform: "android",
      kind: "avd",
      avdName: "Pixel_7_API_34",
      state: "stopped",
    });
    expect(result).not.toHaveProperty("avds");
  });

  it("lists a booting AVD once, as its emulator, while adb still reports it offline", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\toffline\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "emu") {
        return { stdout: "Pixel_3a_API_34\nOK\n", stderr: "" };
      }
      if (cmd === "emulator" && args[0] === "-list-avds") {
        return { stdout: "Pixel_3a_API_34\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.filter((d) => d.platform === "android")).toEqual([
      expect.objectContaining({
        kind: "emulator",
        serial: "emulator-5554",
        state: "offline",
        avdName: "Pixel_3a_API_34",
      }),
    ]);
  });

  it("tags remote iOS and tvOS simulators with their runtime kind and skips any other runtime, like the local listing", async () => {
    const devices = {
      "com.apple.CoreSimulator.SimRuntime.tvOS-18-0": [
        { udid: "TV-1", name: "Apple TV", state: "Booted" },
      ],
      "com.apple.CoreSimulator.SimRuntime.iOS-18-0": [
        { udid: "PHONE-1", name: "iPhone 16", state: "Booted" },
      ],
      "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
        { udid: "WATCH-1", name: "Apple Watch", state: "Shutdown" },
      ],
      "com.apple.CoreSimulator.SimRuntime.xrOS-2-0": [
        { udid: "VISION-1", name: "Apple Vision Pro", state: "Shutdown" },
      ],
    };
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "sim-remote" && args[0] === "simctl") {
        return { stderr: "", stdout: JSON.stringify({ devices }) };
      }
      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const remote = result.devices.filter((d) => d.platform === "ios-remote");
    expect(remote.map((d) => [d.name, "runtimeKind" in d ? d.runtimeKind : "missing"])).toEqual([
      ["Apple TV", "tv"],
      ["iPhone 16", "mobile"],
    ]);
  });

  it("asks this machine's Xcode once more, not once per device type it does not know", async () => {
    const types = ["iPhone-19", "iPhone-19-Pro", "iPhone-19-Air", "iPhone-20"];
    const devices = {
      "com.apple.CoreSimulator.SimRuntime.iOS-28-0": types.map((type, i) => ({
        udid: `NEW-${i}`,
        name: type,
        state: "Shutdown",
        deviceTypeIdentifier: `com.apple.CoreSimulator.SimDeviceType.${type}`,
      })),
    };
    let listings = 0;
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "sim-remote" && args[0] === "simctl") {
        return { stderr: "", stdout: JSON.stringify({ devices }) };
      }
      if (cmd === "xcrun" && args.includes("devicetypes")) {
        listings += 1;
        return { stderr: "", stdout: JSON.stringify({ devicetypes: [] }) };
      }
      return { stderr: "", stdout: "" };
    });

    await listDevicesTool.execute!({}, {});
    await listDevicesTool.execute!({}, {});

    expect(listings).toBeLessThanOrEqual(2);
  });

  it("marks a remote iPhone Duo foldable, on a machine whose Xcode does not know the device type", async () => {
    const devices = {
      "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
        {
          udid: "DUO-1",
          name: "iPhone Duo",
          state: "Booted",
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo",
        },
        {
          udid: "PHONE-1",
          name: "iPhone 18",
          state: "Booted",
          deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18",
        },
      ],
    };
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "sim-remote" && args[0] === "simctl") {
        return { stderr: "", stdout: JSON.stringify({ devices }) };
      }
      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const remote = result.devices.filter((d) => d.platform === "ios-remote");
    expect(remote.map((d) => [d.name, "foldable" in d ? d.foldable : "missing"])).toEqual([
      ["iPhone Duo", true],
      ["iPhone 18", "missing"],
    ]);
  });

  /**
   * The common case, which the suite-wide setup already models. No provider
   * registered, so the result must not carry a word about them.
   */
  it("says nothing about external devices when no provider is registered", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stderr: "", stdout: simctlJson() };
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty("notes");
  });

  /**
   * A cold CoreSimulatorService holds `simctl list` past its timeout, and the
   * tool-server can be serving by then, so an empty iOS list must not read as
   * "no simulators".
   */
  it("says the iOS list may be incomplete when simctl list is killed at its timeout", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return Object.assign(new Error("Command failed: xcrun simctl list devices --json"), {
          killed: true,
          signal: "SIGKILL",
        });
      }
      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.filter((d) => d.platform === "ios")).toEqual([]);
    expect(result.notes).toEqual([expect.stringContaining("did not answer within 10s")]);
    // Xcode 27.1's simctl wrapper hangs in a pending first launch, which no retry fixes.
    expect(result.notes![0]).toContain(`ask the user to ${xcodeInstallInstruction()};`);
  });

  it("kills simctl list with SIGKILL after 10s", async () => {
    execFileMock.mockImplementation(() => ({ stderr: "", stdout: "" }));

    await listDevicesTool.execute!({}, {});

    const list = execFileMock.mock.calls.find(
      ([cmd, args]) => cmd === "xcrun" && args.includes("list") && args.includes("devices")
    );
    expect(list?.[2]).toMatchObject({ timeout: 10_000, killSignal: "SIGKILL" });
  });

  it("counts an iOS branch cut off by the deadline as timed out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      execFileMock.mockImplementation((cmd: string, args: string[]) =>
        cmd === "xcrun" && args[0] === "simctl" ? HANG : { stderr: "", stdout: "" }
      );

      const pending = listDevicesTool.execute!({}, {});
      await vi.advanceTimersByTimeAsync(BRANCH_DEADLINE_MS);
      const result = await pending;

      expect(result.notes).toEqual([expect.stringContaining("did not answer within 10s")]);
    } finally {
      stderr.mockRestore();
      vi.useRealTimers();
    }
  });

  it("adds no note when simctl fails without timing out", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return Object.assign(new Error('xcrun: error: unable to find utility "simctl"'), {
          code: 72,
          killed: false,
        });
      }
      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result).not.toHaveProperty("notes");
  });

  /**
   * Issue #1721: after an Xcode update, every simctl call would start Xcode's
   * component install and wait for a password. The listing must not call it,
   * and must say why simulators are missing instead of implying Xcode is not
   * installed.
   */
  describe("while simctl would start Xcode's component install", () => {
    const simctlCalls = () =>
      execFileMock.mock.calls.filter(([cmd, args]) => cmd === "xcrun" && args[0] === "simctl");

    beforeEach(() => {
      xcodePending.simctl = true;
      execFileMock.mockImplementation((cmd: string, args: string[]) => {
        if (cmd === "xcrun" && args[0] === "simctl") return { stderr: "", stdout: simctlJson() };
        if (cmd === "adb" && args[0] === "devices") {
          return { stderr: "", stdout: "List of devices attached\nemulator-5554\tdevice\n" };
        }
        return { stderr: "", stdout: "" };
      });
    });

    afterEach(() => {
      xcodePending.simctl = false;
    });

    it("does not call simctl, lists no simulators, and says why", async () => {
      const result = await listDevicesTool.execute!({}, {});

      expect(simctlCalls()).toEqual([]);
      expect(result.devices.filter((d) => d.platform === "ios")).toEqual([]);
      // The text itself is pinned in xcode-first-launch.test.ts, on a fixture
      // Xcode: here it would depend on the host's.
      expect(result.notes).toEqual([xcodeFirstLaunchHint(["simctl"])]);
    });

    it("still lists the other platforms, and physical iPhones from devicectl", async () => {
      vi.mocked(listIosPhysicalDevices).mockResolvedValueOnce([
        {
          udid: "00008110-000000000000001E",
          name: "Test iPhone",
          osVersion: "26.0",
          model: "iPhone14,2",
          developerModeEnabled: true,
          pairingState: "paired",
          transportType: "wired",
          tunnelState: "connected",
        },
      ]);

      const result = await listDevicesTool.execute!({}, {});

      expect(result.devices.filter((d) => d.platform === "android")).toHaveLength(1);
      expect(result.devices.filter((d) => d.platform === "ios")).toEqual([
        expect.objectContaining({ kind: "device", udid: "00008110-000000000000001E" }),
      ]);
    });
  });

  // `listIosPhysicalDevices` itself answers [] while devicectl is refused; the
  // gates test pins that. Here: what the listing says, and that simulators stay.
  describe("while devicectl would start Xcode's component install", () => {
    beforeEach(() => {
      xcodePending.devicectl = true;
      execFileMock.mockImplementation((cmd: string, args: string[]) =>
        cmd === "xcrun" && args[0] === "simctl"
          ? { stderr: "", stdout: simctlJson() }
          : { stderr: "", stdout: "" }
      );
    });

    afterEach(() => {
      xcodePending.simctl = false;
      xcodePending.devicectl = false;
    });

    it("still lists simulators, and says why iPhones are missing", async () => {
      const result = await listDevicesTool.execute!({}, {});

      expect(result.devices.filter((d) => d.platform === "ios").length).toBeGreaterThan(0);
      expect(result.notes).toEqual([xcodeFirstLaunchHint(["devicectl"])]);
    });

    it("covers both when simctl would start it too", async () => {
      xcodePending.simctl = true;

      const result = await listDevicesTool.execute!({}, {});

      expect(result.devices.filter((d) => d.platform === "ios")).toEqual([]);
      expect(result.notes).toEqual([xcodeFirstLaunchHint(["simctl", "devicectl"])]);
    });
  });

  /**
   * The agent's own adb reaches the default server, where these serials do not
   * exist. No Android device is listed: the agent may boot one next.
   */
  it("tells the agent how to reach a non-default adb server", async () => {
    process.env.ANDROID_ADB_SERVER_PORT = "5038";
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.filter((d) => d.platform === "android")).toEqual([]);
    expect(result.notes).toEqual([
      expect.stringContaining("`ANDROID_ADB_SERVER_PORT=5038 adb -s <serial> ...`"),
    ]);
  });

  it("says nothing about the adb server when the environment names the default one", async () => {
    process.env.ANDROID_ADB_SERVER_PORT = "5037";
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\nemulator-5554\tdevice\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.some((d) => d.platform === "android")).toBe(true);
    expect(result).not.toHaveProperty("notes");
  });

  it("readAvdName prefers the modern avd_name prop over the legacy one (now probed concurrently)", async () => {
    // The two getprops run in parallel (so a wedged device costs 5s, not 10s), but
    // precedence must be unchanged: `ro.boot.qemu.avd_name` (modern, emulator 30+)
    // wins over `ro.kernel.qemu.avd_name` (legacy) when BOTH answer. The first test
    // above covers the legacy-only fallback; this pins the both-present ordering so the
    // parallelization can't silently flip it.
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        const shellCmd = args[3] ?? "";
        if (shellCmd.includes("ro.boot.qemu.avd_name"))
          return { stdout: "ModernName\n", stderr: "" };
        if (shellCmd.includes("ro.kernel.qemu.avd_name"))
          return { stdout: "LegacyName\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    const android = result.devices.filter((d) => d.platform === "android") as Array<{
      avdName: string | null;
    }>;
    expect(android).toHaveLength(1);
    expect(android[0]!.avdName).toBe("ModernName");
  });

  it("silently omits iOS when xcrun is unavailable — other platforms still returned", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun") {
        return new Error("xcrun: error: invalid active developer path");
      }
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        return { stdout: "", stderr: "" };
      }
      if (cmd === "emulator") {
        return { stdout: "Pixel_3a_API_34\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    expect(result.devices.filter((d) => d.platform === "ios")).toHaveLength(0);
    expect(result.devices.filter((d) => d.platform === "android")).toEqual([
      expect.objectContaining({ kind: "emulator", serial: "emulator-5554" }),
      expect.objectContaining({ kind: "avd", avdName: "Pixel_3a_API_34" }),
    ]);
  });

  it("silently omits Android when adb is unavailable — iOS still returned", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stdout: simctlJson(), stderr: "" };
      }
      if (cmd === "adb") {
        return new Error("adb: command not found");
      }
      if (cmd === "emulator") {
        return new Error("emulator: command not found");
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    expect(result.devices.filter((d) => d.platform === "android")).toHaveLength(0);
    expect(result.devices.filter((d) => d.platform === "ios").length).toBeGreaterThan(0);
  });

  // A running VVD surfaces on adb as `emulator-XXXX`; the dedup reads its console
  // port from the `vega-virtual-device` process (mocked via the `ps` branch).
  function mockVegaVvd(cmd: string, args: string[]): { stdout: string; stderr: string } | null {
    if (cmd === "/bin/sh" && args[0] === "-c" && args[1]?.includes("command -v vega")) {
      return { stdout: "/usr/bin/vega\n", stderr: "" };
    }
    if (cmd === "/bin/sh" && args[0] === "-c") return { stdout: "", stderr: "" }; // kepler probe
    if (cmd.endsWith("vega") && args[0] === "device" && args[1] === "list") {
      return {
        stdout:
          "Found the following device:\nVirtualDevice : tv - aarch64 - OS - amazon-4a27df03c9777152\n",
        stderr: "",
      };
    }
    if (cmd.endsWith("vega") && args[0] === "virtual-device" && args[1] === "status") {
      return { stdout: JSON.stringify({ running: true }), stderr: "" };
    }
    if (cmd.endsWith("vega") && args[0] === "device" && args[1] === "info") {
      // The adb probe gets no answer in these tests, so `device info` names the VVD.
      return {
        stdout: JSON.stringify({
          hostname: "amazon-4a27df03c9777152",
          product: "vvrp_aarch64",
          simulated: true,
        }),
        stderr: "",
      };
    }
    return null;
  }

  // A `ps` listing with a `vega-virtual-device` process per console port, with pids
  // (the `pid=,command=` form; the pid-less form parses the same way).
  function psWithVvds(...consolePorts: number[]): { stdout: string; stderr: string } {
    const lines = ["1 /sbin/launchd", "2 /usr/libexec/secd"];
    for (const p of consolePorts) {
      lines.push(
        `${4000 + p} /Users/me/vega/sdk/vega-sdk/main/0.22.6759/vvd/images/tv/vmtools/agent/qemu/` +
          `darwin-aarch64/vega-virtual-device -avd-arch arm64 -ports ${p},${p + 1} ` +
          `-qemu -qmp unix:/tmp/qmp-socket-${p}.sock,server,nowait`
      );
    }
    return { stdout: lines.join("\n") + "\n", stderr: "" };
  }

  it("de-duplicates a running VVD that also auto-registers on adb (shows only as vega)", async () => {
    __resetVegaBinaryCacheForTests();
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      const vega = mockVegaVvd(cmd, args);
      if (vega) return vega;
      if (isPs(cmd)) return psWithVvds(5554); // VVD on console port 5554
      if (cmd === "xcrun") return { stdout: simctlJson(), stderr: "" };
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        return { stdout: "", stderr: "" }; // enrichment getprops — irrelevant to dedup
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    const android = result.devices.filter((d) => d.platform === "android");
    const vega = result.devices.filter((d) => d.platform === "vega");

    expect(vega).toHaveLength(1);
    expect((vega[0] as { serial: string }).serial).toBe("amazon-4a27df03c9777152");
    // The emulator-5554 shadow row is dropped — the VVD appears exactly once.
    expect(android).toHaveLength(0);
  });

  it("de-duplicates a VVD reached via `adb connect` 127.0.0.1:5555 (edge 1)", async () => {
    __resetVegaBinaryCacheForTests();
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      const vega = mockVegaVvd(cmd, args);
      if (vega) return vega;
      if (isPs(cmd)) return psWithVvds(5554);
      if (cmd === "xcrun") return { stdout: simctlJson(), stderr: "" };
      if (cmd === "adb" && args[0] === "devices") {
        // adb port = console + 1, so the `adb connect` serial is 127.0.0.1:5555.
        return { stdout: "List of devices attached\n127.0.0.1:5555\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    expect(result.devices.filter((d) => d.platform === "android")).toHaveLength(0);
    expect(result.devices.filter((d) => d.platform === "vega")).toHaveLength(1);
  });

  it("keeps a real Android emulator running alongside the VVD (edge 2 / distinguishes QEMU)", async () => {
    // Real emulator on 5554, VVD on 5556 (from its process). Only the VVD's row is
    // dropped; a co-running emulator / QEMU is never mistaken for the VVD.
    __resetVegaBinaryCacheForTests();
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      const vega = mockVegaVvd(cmd, args);
      if (vega) return vega;
      if (isPs(cmd)) return psWithVvds(5556); // VVD on console port 5556
      if (cmd === "xcrun") return { stdout: simctlJson(), stderr: "" };
      if (cmd === "adb" && args[0] === "devices") {
        return {
          stdout: "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n",
          stderr: "",
        };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        const shellCmd = args[3] ?? "";
        if (shellCmd.includes("ro.product.model")) return { stdout: "Pixel_7\n", stderr: "" };
        if (shellCmd.includes("ro.build.version.sdk")) return { stdout: "34\n", stderr: "" };
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    const android = result.devices.filter((d) => d.platform === "android");
    const vega = result.devices.filter((d) => d.platform === "vega");

    expect(vega).toHaveLength(1);
    // The shadow (emulator-5556) is dropped; the real emulator stays.
    expect(android).toHaveLength(1);
    expect((android[0] as { serial: string }).serial).toBe("emulator-5554");
  });

  it("does not filter an emulator when no VVD process is running (e.g. mid-boot)", async () => {
    // Vega SDK present but no `vega-virtual-device` process → no running VVD. A
    // standalone emulator must NOT be mistaken for a shadow.
    __resetVegaBinaryCacheForTests();
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "/bin/sh" && args[0] === "-c" && args[1]?.includes("command -v vega")) {
        return { stdout: "/usr/bin/vega\n", stderr: "" };
      }
      if (cmd === "/bin/sh" && args[0] === "-c") return { stdout: "", stderr: "" };
      if (cmd.endsWith("vega") && args[0] === "device" && args[1] === "list") {
        return { stdout: "Found the following device:\n", stderr: "" }; // no devices
      }
      if (isPs(cmd)) return { stdout: "/sbin/launchd\n", stderr: "" }; // no VVD process
      if (cmd === "xcrun") return { stdout: simctlJson(), stderr: "" };
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    const android = result.devices.filter((d) => d.platform === "android");
    const vega = result.devices.filter((d) => d.platform === "vega");

    expect(vega).toHaveLength(0);
    expect(android).toHaveLength(1);
    expect((android[0] as { serial: string }).serial).toBe("emulator-5554");
  });

  it("does not re-list a running VVD as a phantom stopped image when its profile is absent", async () => {
    // `vega device info` omits `profile`, but an image named "tv" is installed.
    // The running VVD must dedup against that image (single installed image) so it
    // shows up once as running, not also as a stopped "tv".
    __resetVegaBinaryCacheForTests();
    vi.mocked(listVvdImages).mockResolvedValueOnce([{ name: "tv", path: "/sdk/vvd/images/tv" }]);
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      const vega = mockVegaVvd(cmd, args);
      if (vega) return vega;
      if (isPs(cmd)) return psWithVvds(5554);
      if (cmd === "xcrun") return { stdout: simctlJson(), stderr: "" };
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      if (cmd === "adb" && args[0] === "-s" && args[2] === "shell") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    const vega = result.devices.filter((d) => d.platform === "vega") as Array<{
      state: string;
      serial: string | null;
      vvdImage: string | null;
    }>;

    expect(vega).toHaveLength(1);
    expect(vega[0]).toMatchObject({ state: "running", vvdImage: "tv" });
  });

  it("lists an installed-but-stopped VVD under devices[] (state stopped, no serial)", async () => {
    __resetVegaBinaryCacheForTests();
    vi.mocked(listVvdImages).mockResolvedValueOnce([{ name: "tv", path: "/sdk/vvd/images/tv" }]);
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "/bin/sh" && args[0] === "-c" && args[1]?.includes("command -v vega")) {
        return { stdout: "/usr/bin/vega\n", stderr: "" };
      }
      if (cmd === "/bin/sh" && args[0] === "-c") return { stdout: "", stderr: "" };
      // No device connected and not running → the VVD is stopped.
      if (cmd.endsWith("vega") && args[0] === "device" && args[1] === "list") {
        return { stdout: "Found the following device:\n", stderr: "" };
      }
      if (cmd === "xcrun") return { stdout: simctlJson(), stderr: "" };
      return { stdout: "", stderr: "" };
    });
    // An unlisted device's service makes usage matching walk every id, the null serial included.
    const registry = registryWithTap();
    await registry.invokeTool("tap", { urn: "SimulatorServer:emulator-5580" });

    const result = await createListDevicesTool(registry).execute!({}, {});
    const vega = result.devices.filter((d) => d.platform === "vega") as Array<{
      kind: string;
      state: string;
      serial: string | null;
      vvdImage: string | null;
    }>;

    expect(vega).toHaveLength(1);
    expect(vega[0]).toMatchObject({
      kind: "vvd",
      state: "stopped",
      serial: null,
      vvdImage: "tv",
    });
    expect(vega[0]).not.toHaveProperty("inUse");
  });

  it("accepts reachable network phones and sorts usable phones first", async () => {
    vi.mocked(listIosPhysicalDevices).mockResolvedValueOnce([
      {
        udid: "00008120-000A44443333801E",
        name: "Office iPhone",
        model: "iPhone 14",
        osVersion: "18.5",
        developerModeEnabled: true,
        pairingState: "paired",
        transportType: null,
        tunnelState: "unavailable",
      },
      {
        udid: "00008110-000978540290401E",
        name: "Desk iPhone",
        model: "iPhone 13",
        osVersion: "26.0",
        developerModeEnabled: true,
        pairingState: "paired",
        transportType: "wired",
        tunnelState: "connected",
      },
      {
        udid: "00008120-000B55554444901E",
        name: "Tunnel iPhone",
        model: "iPhone 15",
        osVersion: "27.0",
        developerModeEnabled: true,
        pairingState: "paired",
        transportType: "localNetwork",
        tunnelState: "disconnected",
      },
    ]);
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: simctlJson(), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const result = await listDevicesTool.execute!({}, {});
    const byName = (name: string) =>
      result.devices.findIndex((d) => "name" in d && d.name === name);

    // Devices order doubles as the sort pin: the connected phone (rank 0)
    // precedes the paired one (rank 1) in this filtered projection.
    const physical = result.devices.filter((d) => "kind" in d && d.kind === "device") as Array<{
      name: string;
      state: string;
      pairingState: string | null;
      tunnelState: string | null;
    }>;
    expect(physical.map((d) => [d.name, d.state])).toEqual([
      ["Desk iPhone", "connected"],
      ["Tunnel iPhone", "connected"],
      ["Office iPhone", "paired"],
    ]);
    // pairingState/tunnelState ride along so callers can see WHY a row is paired.
    expect(physical[2]).toMatchObject({ pairingState: "paired", tunnelState: "unavailable" });
    expect(physical[1]).toMatchObject({ state: "connected", tunnelState: "disconnected" });
    // The paired phone sinks below every usable device, booted simulators
    // included; flow auto-bind keys on state "connected" and skips it.
    expect(byName("Desk iPhone")).toBeLessThan(byName("Office iPhone"));
    expect(byName("iPhone 16")).toBeLessThan(byName("Office iPhone"));
  });

  it("annotates each device a tool is driving with inUse and the seconds since that tool call", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return {
          stderr: "",
          stdout: simctlJson({ "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB": "Booted" }),
        };
      }
      if (cmd === "adb" && args[0] === "devices") {
        return {
          stderr: "",
          stdout: "List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n",
        };
      }
      return { stderr: "", stdout: "" };
    });
    vi.mocked(discoverChromiumDevices).mockResolvedValueOnce([
      {
        platform: "chromium",
        id: "chromium-cdp-9222",
        port: 9222,
        title: "App",
        url: "about:blank",
        browser: null,
        state: "Running",
      } as Awaited<ReturnType<typeof discoverChromiumDevices>>[number],
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    try {
      const registry = registryWithTap();
      // Agents pass UDIDs in whatever case they were given.
      await registry.invokeTool("tap", {
        urn: "SimulatorServer:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      });
      vi.setSystemTime(1_010_000);
      await registry.invokeTool("tap", { urn: "SimulatorServer:emulator-5554" });
      await registry.invokeTool("tap", { urn: "ChromiumCdp:chromium-cdp-9222" });
      // The simulator watcher's own attach, made outside any tool call.
      await registry.resolveService("NativeDevtools:BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB");
      vi.setSystemTime(1_042_900);

      const result = await createListDevicesTool(registry).execute!({}, {});

      const byId = (id: string) =>
        result.devices.find(
          (d) => ("id" in d ? d.id : "udid" in d ? d.udid : "serial" in d ? d.serial : null) === id
        );
      expect(byId("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA")).toMatchObject({
        inUse: true,
        idleSeconds: 42,
      });
      for (const id of ["emulator-5554", "chromium-cdp-9222"]) {
        expect(byId(id)).toMatchObject({ inUse: true, idleSeconds: 32 });
      }
      for (const id of ["BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB", "emulator-5556"]) {
        expect(byId(id)).toBeDefined();
        expect(byId(id)).not.toHaveProperty("inUse");
        expect(byId(id)).not.toHaveProperty("idleSeconds");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a shut-down simulator unmarked though a session a tool used outlived it", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") return { stderr: "", stdout: simctlJson() };
      return { stderr: "", stdout: "" };
    });
    const registry = registryWithTap();
    await registry.invokeTool("tap", {
      urn: "SimulatorServer:DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD",
    });

    const result = await createListDevicesTool(registry).execute!({}, {});

    const appleTv = result.devices.find(
      (d) => "udid" in d && d.udid === "DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD"
    );
    expect(appleTv).toMatchObject({ state: "Shutdown" });
    expect(appleTv).not.toHaveProperty("inUse");
  });

  it("keeps a device in use while a call disposes its dead service to retry", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") return { stderr: "", stdout: simctlJson() };
      return { stderr: "", stdout: "" };
    });
    const deadHandle = new Error("dead handle");
    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((resolve) => (releaseDispose = resolve));
    let disposing = false;
    const registry = new Registry();
    registry.registerBlueprint({
      namespace: "SimulatorServer",
      getURN: (id: string) => `SimulatorServer:${id}`,
      recoverable: (error) => error === deadHandle,
      factory: async () => ({
        api: {},
        dispose: async () => {
          disposing = true;
          await disposeGate;
        },
        events: new TypedEventEmitter(),
      }),
    });
    let attempts = 0;
    registry.registerTool({
      id: "tap",
      services: () => ({ sim: "SimulatorServer:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" }),
      execute: async () => {
        if (++attempts === 1) throw deadHandle;
        return {};
      },
    });

    const call = registry.invokeTool("tap");
    await vi.waitFor(() => expect(disposing).toBe(true));
    const result = await createListDevicesTool(registry).execute!({}, {});
    releaseDispose();
    await call;

    expect(
      result.devices.find((d) => "udid" in d && d.udid === "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA")
    ).toMatchObject({ inUse: true, idleSeconds: 0 });
    expect(attempts).toBe(2);
  });

  it("reports idleSeconds 0, not a negative value, after the wall clock steps back", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") return { stderr: "", stdout: simctlJson() };
      return { stderr: "", stdout: "" };
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    try {
      const registry = registryWithTap();
      await registry.invokeTool("tap", {
        urn: "SimulatorServer:AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
      });
      vi.setSystemTime(998_000);

      const result = await createListDevicesTool(registry).execute!({}, {});

      expect(
        result.devices.find((d) => "udid" in d && d.udid === "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA")
      ).toMatchObject({ inUse: true, idleSeconds: 0 });
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * A provider's device can reach this tool twice: once as an `ext:` entry, and
 * once through the platform's own discovery. `adb devices` always sees a
 * provider's emulator, and `simctl` sees its simulators as soon as the
 * provider's device set is listed in `ios.additionalDeviceSets`. Only the
 * external entry carries the attribution and the capability grants, and
 * driving the bare id would spawn a second simulator-server against a device
 * already in use, so the plain row is the one that goes.
 */
describe("list-devices — external provider shadows", () => {
  // Modeled on a Mac with Xcode, like the "list-devices" cases above.
  const realPlatform = process.platform;
  beforeEach(() =>
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
  );
  afterEach(() =>
    Object.defineProperty(process, "platform", { value: realPlatform, configurable: true })
  );

  const CLAIMED_UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

  let temporaryDirectory: string;
  let simulatorServer: http.Server;
  let descriptorPath: string;

  beforeEach(async () => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "argent-list-providers-"));
    /**
     * Discovery probes `apiUrl` for liveness, so the device needs something
     * actually listening or it is dropped before dedup is even reached.
     */
    simulatorServer = http.createServer((_request, response) => {
      response.statusCode = 404;
      response.end();
    });

    await new Promise<void>((resolve) => simulatorServer.listen(0, "127.0.0.1", resolve));

    const { port } = simulatorServer.address() as AddressInfo;

    descriptorPath = path.join(temporaryDirectory, "acme.json");

    fs.writeFileSync(
      descriptorPath,
      JSON.stringify({
        devices: [
          {
            capabilities: ["ax-service", "simctl", "simulator-server"],
            deviceSet: "/tmp/acme/Devices/iOS",
            kind: "simulator",
            name: "iPhone 16",
            nativeId: CLAIMED_UDID,
            platform: "ios",
            simulatorServer: {
              apiUrl: `http://127.0.0.1:${port}`,
              streamUrl: `http://127.0.0.1:${port}/stream.mjpeg`,
            },
            state: "Booted",
          },
        ],
        id: "acme-3f2a9c",
        name: "Acme IDE",
        schemaVersion: 1,
      })
    );

    /** Opt back into discovery, which the suite-wide setup switches off. */
    delete process.env.ARGENT_DISABLE_DEVICE_PROVIDERS;
    process.env.ARGENT_DEVICE_PROVIDERS = descriptorPath;
    __resetExternalDeviceCacheForTesting();
    __resetProviderWarningsForTesting();
    vi.mocked(checkFoldableSimulator).mockClear();
  });

  afterEach(async () => {
    delete process.env.ARGENT_DEVICE_PROVIDERS;
    process.env.ARGENT_DISABLE_DEVICE_PROVIDERS = "1";
    await new Promise<void>((resolve) => simulatorServer.close(() => resolve()));
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it("lists a claimed simulator once, as the external entry", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      /**
       * `simctl` sees the provider's simulator because its device set is
       * configured.
       */
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stderr: "", stdout: simctlJson() };
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.filter(
      (device) => "udid" in device && (device.udid as string).includes(CLAIMED_UDID)
    );

    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      external: true,
      udid: `ext:acme-3f2a9c:${CLAIMED_UDID}`,
    });
  });

  it("marks a claimed foldable simulator with foldable: true", async () => {
    /**
     * The provider's device set is not configured, so the plain listing does
     * not see the device; the verdict is read from the provider's set.
     */
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    vi.mocked(checkFoldableSimulator).mockResolvedValueOnce(true);

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.find(
      (device) => "udid" in device && device.udid === `ext:acme-3f2a9c:${CLAIMED_UDID}`
    );

    expect(claimed).toMatchObject({ external: true, foldable: true });
    expect(checkFoldableSimulator).toHaveBeenCalledWith(`ext:acme-3f2a9c:${CLAIMED_UDID}`);
  });

  it("leaves foldable off a claimed simulator that is not foldable", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stderr: "", stdout: simctlJson() };
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.find(
      (device) => "udid" in device && device.udid === `ext:acme-3f2a9c:${CLAIMED_UDID}`
    );

    expect(claimed).toBeDefined();
    expect(claimed).not.toHaveProperty("foldable");
    expect(checkFoldableSimulator).toHaveBeenCalledWith(`ext:acme-3f2a9c:${CLAIMED_UDID}`);
  });

  it("checks foldables while the plain simulator listing is still running", async () => {
    /**
     * A wedged CoreSimulator holds every `simctl` call until its timeout. The
     * foldable check must overlap the plain listing rather than wait for it or
     * the two timeouts add up. Here the listing settles only once the check has
     * run, so a check that waited for it would hang this test.
     */
    let releaseListing: (() => void) | undefined;

    vi.mocked(scanIosSimulators).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseListing = () => resolve({ simulators: [], timedOut: false });
        })
    );

    vi.mocked(checkFoldableSimulator).mockImplementationOnce(async () => {
      releaseListing?.();
      return true;
    });

    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.find(
      (device) => "udid" in device && device.udid === `ext:acme-3f2a9c:${CLAIMED_UDID}`
    );

    expect(claimed).toMatchObject({ external: true, foldable: true });
  });

  it("lists every lent device, without the flag, when the foldable check overruns its budget", async () => {
    /**
     * A slow CoreSimulator can hold the foldable check's `simctl` calls past
     * the branch deadline, which would drop the whole external result. The
     * check has its own budget, so the lent devices (the Android one too) are
     * listed without the flag instead.
     */
    const descriptor = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));

    descriptor.devices.push({
      capabilities: ["adb"],
      kind: "emulator",
      name: "Pixel 8",
      nativeId: "emulator-5554",
      platform: "android",
      state: "Booted",
    });

    fs.writeFileSync(descriptorPath, JSON.stringify(descriptor));

    let checkStarted: (() => void) | undefined;

    const started = new Promise<void>((resolve) => {
      checkStarted = resolve;
    });

    vi.mocked(checkFoldableSimulator).mockImplementationOnce(() => {
      checkStarted?.();
      return new Promise<boolean>(() => {});
    });

    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    /**
     * Only `setTimeout` is faked, so I/O still runs and time moves only once
     * the liveness probe has passed and the check has started.
     */
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      const pending = listDevicesTool.execute!({}, {});
      await started;
      await vi.advanceTimersByTimeAsync(EXTERNAL_FOLDABLE_BUDGET_MS);
      const result = await pending;

      const lent = result.devices.filter((device) => "external" in device);
      expect(lent.map((device) => ("udid" in device ? device.udid : device.serial))).toEqual(
        expect.arrayContaining([`ext:acme-3f2a9c:${CLAIMED_UDID}`, "ext:acme-3f2a9c:emulator-5554"])
      );
      expect(lent.some((device) => "foldable" in device)).toBe(false);
      expect(result.notes).toContainEqual(
        expect.stringContaining("The foldable check did not finish in time for iPhone 16")
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds no foldable retry notice when the check settles in time", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.some((device) => "external" in device)).toBe(true);
    expect(result.notes ?? []).not.toContainEqual(expect.stringContaining("foldable check"));
  });

  it("adds the foldable retry notice when the set listing times out inside the budget", async () => {
    /**
     * A retry joins the listing the previous call left running, which can be
     * killed at its own timeout inside this call's budget. The device is then
     * unknown, not "not foldable".
     */
    vi.mocked(checkFoldableSimulator).mockResolvedValueOnce("timed-out");

    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.find(
      (device) => "udid" in device && device.udid === `ext:acme-3f2a9c:${CLAIMED_UDID}`
    );

    expect(claimed).toBeDefined();
    expect(claimed).not.toHaveProperty("foldable");
    expect(result.notes).toContainEqual(
      expect.stringContaining("The foldable check did not finish in time for iPhone 16")
    );
  });

  it("lists every device when the foldable check rejects", async () => {
    /**
     * While Xcode's component install is pending, reading the provider's set
     * throws. The external branch catches errors before this check, so a
     * rejection that escaped would fail the whole call, plain devices included.
     */
    vi.mocked(checkFoldableSimulator).mockRejectedValueOnce(
      new XcodeFirstLaunchPendingError("simctl")
    );

    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\nemulator-5556\tdevice\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.find(
      (device) => "udid" in device && device.udid === `ext:acme-3f2a9c:${CLAIMED_UDID}`
    );

    expect(claimed).toBeDefined();
    expect(claimed).not.toHaveProperty("foldable");
    expect(
      result.devices.some((device) => "serial" in device && device.serial === "emulator-5556")
    ).toBe(true);
    expect(result.notes ?? []).not.toContainEqual(expect.stringContaining("foldable check"));
  });

  it("marks a foldable whose check settles on a later timer, well inside the budget", async () => {
    /**
     * A real `simctl` call settles on a later macrotask, not in microtasks, so
     * the budget has to leave it room. A budget near zero would drop the flag.
     */
    vi.mocked(checkFoldableSimulator).mockImplementationOnce(
      () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 20))
    );

    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const claimed = result.devices.find(
      (device) => "udid" in device && device.udid === `ext:acme-3f2a9c:${CLAIMED_UDID}`
    );

    expect(claimed).toMatchObject({ external: true, foldable: true });
  });

  it("runs no foldable check when the provider lends no iOS simulator", async () => {
    /** A provider may lend only Android devices. None of them is foldable. */
    fs.writeFileSync(
      descriptorPath,
      JSON.stringify({
        devices: [
          {
            capabilities: ["adb"],
            kind: "emulator",
            name: "Pixel 8",
            nativeId: "emulator-5554",
            platform: "android",
            state: "Booted",
          },
          {
            capabilities: ["adb"],
            kind: "device",
            name: "Pixel 9",
            nativeId: "R58M123ABCD",
            platform: "android",
            state: "Booted",
          },
        ],
        id: "acme-3f2a9c",
        name: "Acme IDE",
        schemaVersion: 1,
      })
    );

    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const lent = result.devices.filter((device) => "external" in device);
    expect(lent.map((device) => ("udid" in device ? device.udid : device.serial))).toEqual(
      expect.arrayContaining(["ext:acme-3f2a9c:emulator-5554", "ext:acme-3f2a9c:R58M123ABCD"])
    );
    expect(lent.some((device) => "foldable" in device)).toBe(false);
    expect(checkFoldableSimulator).not.toHaveBeenCalled();
  });

  it("leaves an unclaimed simulator in the plain listing", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stderr: "", stdout: simctlJson() };
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    const iPad = result.devices.filter(
      (device) => "udid" in device && device.udid === "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB"
    );

    expect(iPad).toHaveLength(1);
    expect(iPad[0]).not.toHaveProperty("external");
  });

  it.each([
    [
      "the raw udid",
      `SimulatorServer:ext:acme-3f2a9c:${CLAIMED_UDID}`,
      `SimulatorServer:${CLAIMED_UDID}`,
    ],
    [
      "the listed id",
      `SimulatorServer:${CLAIMED_UDID}`,
      `SimulatorServer:ext:acme-3f2a9c:${CLAIMED_UDID}`,
    ],
  ])(
    "marks a claimed simulator in use by its latest tool call, made under %s",
    async (_label, earlier, later) => {
      execFileMock.mockImplementation((cmd: string, args: string[]) => {
        if (cmd === "xcrun" && args[0] === "simctl") {
          return { stderr: "", stdout: simctlJson() };
        }

        if (cmd === "adb" && args[0] === "devices") {
          return { stderr: "", stdout: "List of devices attached\n" };
        }

        return { stderr: "", stdout: "" };
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000);
      try {
        const registry = registryWithTap();
        await registry.invokeTool("tap", { urn: earlier });
        vi.setSystemTime(1_020_000);
        await registry.invokeTool("tap", { urn: later });
        vi.setSystemTime(1_025_000);

        const result = await createListDevicesTool(registry).execute!({}, {});

        const claimed = result.devices.filter(
          (device) => "udid" in device && (device.udid as string).includes(CLAIMED_UDID)
        );
        expect(claimed).toHaveLength(1);
        expect(claimed[0]).toMatchObject({ external: true, inUse: true, idleSeconds: 5 });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  /** The rules ride on the result, so they cost nothing until one is listed. */
  it("explains the provider rules in the result once an external device is listed", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stderr: "", stdout: simctlJson() };
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.notes).toHaveLength(1);
    /** The two rules that differ from a device argent booted itself. */
    expect(result.notes![0]).toContain("boot-device");
    expect(result.notes![0]).toContain("provider.workspace.path");
  });

  it("gives the provider rules and the adb server as two notes when both apply", async () => {
    process.env.ANDROID_ADB_SERVER_PORT = "5038";
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return { stderr: "", stdout: simctlJson() };
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.notes).toEqual([
      expect.stringContaining("provider.workspace.path"),
      expect.stringContaining("`ANDROID_ADB_SERVER_PORT=5038 adb -s <serial> ...`"),
    ]);
  });

  it("keeps the provider rules alongside the iOS timeout notice", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return Object.assign(new Error("Command failed: xcrun simctl list devices --json"), {
          killed: true,
        });
      }

      if (cmd === "adb" && args[0] === "devices") {
        return { stderr: "", stdout: "List of devices attached\n" };
      }

      return { stderr: "", stdout: "" };
    });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.notes).toEqual([
      expect.stringContaining("did not answer within 10s"),
      expect.stringContaining("provider.workspace.path"),
    ]);
  });
});

/**
 * Notes about a platform this machine cannot reach. They ride on the result only
 * when they apply, so an agent on a Mac with Xcode never pays for them.
 */
describe("list-devices — platform reach notes", () => {
  const realPlatform = process.platform;
  const setPlatform = (platform: NodeJS.Platform) =>
    Object.defineProperty(process, "platform", { value: platform, configurable: true });

  afterEach(() => setPlatform(realPlatform));

  const NO_BUILD =
    "There is no Argent Cloud client for linux on ia32. The Argent Cloud client runs on macOS on Apple silicon, and on Linux on x64 or arm64 with glibc 2.35 or later.";
  const NOT_INSTALLED =
    "The Argent Cloud client is not installed: @swmansion/argent-cloud-darwin-arm64 is missing, which happens when optional dependencies are turned off. Reinstall Argent with optional dependencies enabled (without --omit=optional, --no-optional, or --ignore-optional).";
  const REFUSED =
    "the Argent Cloud daemon is not responding: the running daemon is from a release before 1.6.0, which cannot hand its session to this client's (1.6.0); stop it with `argent cloud daemon stop` (this releases your machine, if it holds one) and retry";

  afterEach(() => vi.mocked(argentCloudBin).mockReset().mockResolvedValue("sim-remote"));

  /** The cloud client answers per `cloud`; adb lists nothing; the emulator lists one AVD. */
  function mockHost(opts: {
    simctl: "ok" | "missing";
    cloud:
      | "unsupported"
      | "not-installed"
      | "logged-out"
      | "logged-in"
      | "refused"
      | "no-machine"
      | "no-daemon"
      | "invalid-session";
  }) {
    vi.mocked(argentCloudBin).mockReset().mockResolvedValue("sim-remote");
    if (opts.cloud === "unsupported") {
      vi.mocked(argentCloudBin).mockRejectedValue(new ArgentCloudUnavailableError(NO_BUILD, true));
    }
    if (opts.cloud === "not-installed") {
      vi.mocked(argentCloudBin).mockRejectedValue(new ArgentCloudUnavailableError(NOT_INSTALLED));
    }
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl") {
        return opts.simctl === "ok" ? { stderr: "", stdout: simctlJson() } : new Error("no xcrun");
      }
      if (cmd === "xcrun" && args[0] === "--find") {
        return opts.simctl === "ok"
          ? { stderr: "", stdout: "/x/simctl\n" }
          : new Error("no simctl");
      }
      if (cmd === "sim-remote") {
        if (opts.cloud === "logged-out") {
          return Object.assign(new Error("Command failed"), {
            code: 1,
            stderr: "error: not logged in\n  hint: Run: argent-cloud login\n",
          });
        }
        if (opts.cloud === "no-machine") {
          return Object.assign(new Error("Command failed"), {
            code: 1,
            stderr: "error: you no longer hold a machine\n  hint: Run: argent-cloud acquire\n",
          });
        }
        if (opts.cloud === "invalid-session") {
          return Object.assign(new Error("Command failed"), {
            code: 1,
            stderr:
              "error: ARGENT_CLOUD_SESSION=\"My Session\" is not a valid session name: use 1 to 32 characters from [a-z0-9._-], not starting with '.'\n",
          });
        }
        if (opts.cloud === "no-daemon") {
          return Object.assign(new Error("Command failed"), {
            code: 1,
            stderr:
              "error: the Argent Cloud daemon is not responding: timed out waiting for the Argent Cloud daemon to start\n  hint: Try: argent cloud daemon stop, then re-run the command.\n",
          });
        }
        if (opts.cloud === "refused") {
          return Object.assign(new Error("Command failed"), {
            code: 1,
            stderr: `error: ${REFUSED}\n  hint: Try: argent cloud daemon stop, then re-run the command.\n`,
          });
        }
        return {
          stderr: "",
          stdout: JSON.stringify({
            devices: {
              "com.apple.CoreSimulator.SimRuntime.iOS-26-1": [
                { udid: "REMOTE-1", name: "iPhone 17 Pro", state: "Booted" },
              ],
            },
          }),
        };
      }
      if (cmd === "adb" && args[0] === "devices")
        return { stderr: "", stdout: "List of devices attached\n" };
      if (cmd === "emulator" && args[0] === "-list-avds")
        return { stderr: "", stdout: "Pixel_7_API_34\n" };
      return { stderr: "", stdout: "" };
    });
  }

  it("offers Argent Cloud with its login commands on Linux, where iOS simulators cannot run", async () => {
    setPlatform("linux");
    mockHost({ simctl: "missing", cloud: "logged-out" });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.notes).toEqual([
      expect.stringMatching(
        /^iOS: this machine cannot run iOS simulators \(they need macOS with Xcode\)\. Argent Cloud/
      ),
    ]);
    expect(result.notes![0]).toContain(
      "`argent cloud login` and `argent cloud acquire --platform ios`"
    );
    expect(result.notes![0]).toContain("https://argent.swmansion.com/cloud/");
  });

  it("names selecting or installing Xcode first on a Mac where simctl is not found", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "missing", cloud: "logged-out" });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.notes).toEqual([
      expect.stringMatching(
        /^iOS: no local simulators because `simctl` was not found in the active developer directory\. Select your Xcode installation, or install Xcode if needed\. Argent Cloud/
      ),
    ]);
  });

  it("says nothing about iOS on a Mac with Xcode that never used Argent Cloud, or that has no client build", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "logged-out" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");

    mockHost({ simctl: "ok", cloud: "unsupported" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");
  });

  it("tells a recent Argent Cloud user on a Mac with Xcode that the login ended", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "logged-in" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");

    mockHost({ simctl: "ok", cloud: "logged-out" });
    expect((await listDevicesTool.execute!({}, {})).notes).toEqual([
      "iOS: the Argent Cloud client is not logged in, so no Argent Cloud simulators are listed. To list them again, the user runs `argent cloud login` and then `argent cloud acquire --platform ios` in their own terminal.",
    ]);
  });

  it("says nothing on a Mac with Xcode about a login that holds no iOS machine", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "no-machine" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");
    // Not a record of an iOS user: when that login lapses, no note either.
    mockHost({ simctl: "ok", cloud: "logged-out" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");

    setPlatform("linux");
    mockHost({ simctl: "missing", cloud: "no-machine" });
    expect((await listDevicesTool.execute!({}, {})).notes![0]).toBe(
      "iOS: this machine cannot run iOS simulators (they need macOS with Xcode). The Argent Cloud client is logged in but holds no iOS machine. To list Argent Cloud simulators, the user runs `argent cloud acquire --platform ios` in their own terminal."
    );
  });

  it("does not record a login whose listing has no iOS simulators", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "logged-in" });
    const listing = execFileMock.getMockImplementation()!;
    execFileMock.mockImplementation((cmd: string, args: string[]) =>
      cmd === "sim-remote"
        ? { stderr: "", stdout: JSON.stringify({ devices: {} }) }
        : listing(cmd, args)
    );
    await listDevicesTool.execute!({}, {});
    mockHost({ simctl: "ok", cloud: "logged-out" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");
  });

  it("always reports a session name the client refuses, on a Mac with Xcode too", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "invalid-session" });
    expect((await listDevicesTool.execute!({}, {})).notes).toEqual([
      "iOS: Argent Cloud simulators could not be listed: ARGENT_CLOUD_SESSION=\"My Session\" is not a valid session name: use 1 to 32 characters from [a-z0-9._-], not starting with '.'.",
    ]);
  });

  it("reports a refused session name that reads like another client error", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "logged-out" });
    const listing = execFileMock.getMockImplementation()!;
    execFileMock.mockImplementation((cmd: string, args: string[]) =>
      cmd === "sim-remote"
        ? Object.assign(new Error("Command failed"), {
            code: 1,
            stderr:
              "error: ARGENT_CLOUD_SESSION=\"not logged in\" is not a valid session name: use 1 to 32 characters from [a-z0-9._-], not starting with '.'\n",
          })
        : listing(cmd, args)
    );
    expect((await listDevicesTool.execute!({}, {})).notes).toEqual([
      expect.stringContaining('ARGENT_CLOUD_SESSION="not logged in" is not a valid session name'),
    ]);
  });

  it("does not bother someone who does not use Argent Cloud with a client failure on a Mac with Xcode", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "no-daemon" });
    expect(await listDevicesTool.execute!({}, {})).not.toHaveProperty("notes");
  });

  it("asks to stop only the process that owns the daemon socket, not every daemon", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "refused" });
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "sim-remote") {
        return Object.assign(new Error("Command failed"), {
          code: 1,
          stderr:
            "error: the Argent Cloud daemon is not responding: something that does not speak this CLI's protocol owns the daemon socket (likely a daemon from an older build); stop it (`pkill -f '(sim-remote|argent-cloud) daemon'`) and retry\n",
        });
      }
      if (cmd === "xcrun" && args[0] === "simctl") return { stderr: "", stdout: simctlJson() };
      if (cmd === "xcrun" && args[0] === "--find") return { stderr: "", stdout: "/x/simctl\n" };
      return { stderr: "", stdout: "" };
    });
    const [note] = (await listDevicesTool.execute!({}, {})).notes!;
    expect(note).not.toContain("pkill");
    expect(note).toContain("owns the daemon socket (likely a daemon from an older build).");
    expect(note).toMatch(
      /they stop only the process that owns \S+\.sim-remote-daemon\.sock \(`lsof /
    );
  });

  it("does not advise stopping a daemon that could not start", async () => {
    setPlatform("linux");
    mockHost({ simctl: "missing", cloud: "no-daemon" });
    const [note] = (await listDevicesTool.execute!({}, {})).notes!;
    expect(note).toContain("timed out waiting for the Argent Cloud daemon to start.");
    expect(note).toContain("cannot start when HOME is not writable");
    expect(note).not.toContain("daemon stop");
  });

  it("says why on a Mac with Xcode when Argent cannot run its client", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "not-installed" });
    expect((await listDevicesTool.execute!({}, {})).notes).toEqual([
      `iOS: Argent Cloud simulators are not listed because Argent cannot run its Argent Cloud client: ${NOT_INSTALLED}`,
    ]);
  });

  it("tells a user on a Mac with Xcode whose Node runs under Rosetta why the client cannot run", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "logged-out" });
    const rosetta =
      "Node runs under Rosetta, so Argent cannot run the Argent Cloud client, which is built for Apple silicon. Install the arm64 build of Node, then reinstall Argent with it.";
    vi.mocked(argentCloudBin).mockRejectedValue(new ArgentCloudUnavailableError(rosetta, false));
    expect((await listDevicesTool.execute!({}, {})).notes).toEqual([
      `iOS: Argent Cloud simulators are not listed because Argent cannot run its Argent Cloud client: ${rosetta}`,
    ]);
  });

  it("keeps the client's hints, with its update advice as an Argent update", async () => {
    setPlatform("darwin");
    // A recent Argent Cloud user: a failing client is news to them.
    mockHost({ simctl: "ok", cloud: "logged-in" });
    await listDevicesTool.execute!({}, {});
    mockHost({ simctl: "ok", cloud: "logged-out" });
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "sim-remote") {
        return Object.assign(new Error("Command failed"), {
          code: 1,
          stderr:
            "error: the server does not support this client\n  hint: Update argent-cloud: this build is not compatible with the server.\n",
        });
      }
      if (cmd === "xcrun" && args[0] === "simctl") return { stderr: "", stdout: simctlJson() };
      if (cmd === "xcrun" && args[0] === "--find") return { stderr: "", stdout: "/x/simctl\n" };
      return { stderr: "", stdout: "" };
    });
    expect((await listDevicesTool.execute!({}, {})).notes).toContainEqual(
      "iOS: Argent Cloud simulators could not be listed: the server does not support this client. Update Argent (`argent update`): this build is not compatible with the server."
    );
  });

  it("passes on a daemon's refusal, on a Mac with Xcode too, and leaves stopping it to the user", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "refused" });
    const [note] = (await listDevicesTool.execute!({}, {})).notes!;
    expect(note).toMatch(
      /^iOS: Argent Cloud simulators could not be listed: the Argent Cloud daemon is not responding: the running daemon is from a release before 1\.6\.0/
    );
    expect(note).toContain(
      "ask the user first: they run `argent cloud daemon stop` in their own terminal"
    );

    setPlatform("linux");
    mockHost({ simctl: "missing", cloud: "refused" });
    expect((await listDevicesTool.execute!({}, {})).notes![0]).toMatch(
      /^iOS: this machine cannot run iOS simulators \(they need macOS with Xcode\)\. Argent Cloud simulators could not be listed either: the Argent Cloud daemon is not responding/
    );
  });

  it("gives the reason Argent Cloud cannot run instead of offering it", async () => {
    setPlatform("linux");
    mockHost({ simctl: "missing", cloud: "unsupported" });

    expect((await listDevicesTool.execute!({}, {})).notes).toEqual([
      `iOS: this machine cannot run iOS simulators (they need macOS with Xcode). Argent Cloud simulators cannot be used here either: ${NO_BUILD}`,
    ]);
  });

  it("lists cloud simulators and adds no note once the cloud client is logged in", async () => {
    setPlatform("linux");
    mockHost({ simctl: "missing", cloud: "logged-in" });

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices).toContainEqual(
      expect.objectContaining({
        platform: "ios-remote",
        kind: "simulator",
        udid: "remote:REMOTE-1",
      })
    );
    expect(result).not.toHaveProperty("notes");
  });

  it("says no Android SDK was found when neither adb nor emulator resolves", async () => {
    setPlatform("darwin");
    mockHost({ simctl: "ok", cloud: "logged-out" });
    const { resolveAndroidBinary } = await import("../src/utils/android-binary");
    vi.mocked(resolveAndroidBinary).mockResolvedValue(null);
    try {
      const result = await listDevicesTool.execute!({}, {});

      expect(result.devices.filter((d) => d.platform === "android")).toEqual([]);
      expect(result.notes).toEqual([expect.stringMatching(/^Android: no SDK found/)]);
    } finally {
      vi.mocked(resolveAndroidBinary).mockImplementation(async (name) => name);
    }
  });

  it("marks a claimed device with the session that holds it", async () => {
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { stdout: simctlJson(), stderr: "" };
      }
      if (cmd === "adb" && args[0] === "devices") {
        return { stdout: "List of devices attached\nemulator-5554\tdevice\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
    await deviceClaims.claim("a", ["AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"]);
    try {
      const claimOf = async (session?: string) => {
        const ctx = session ? ({ session } as ToolContext) : undefined;
        const result = await listDevicesTool.execute!({}, {}, ctx);
        return Object.fromEntries(
          result.devices.map((d) => [
            "udid" in d ? d.udid : "serial" in d ? d.serial : d.platform,
            d.claim,
          ])
        );
      };
      const mine = await claimOf("a");
      expect(mine["AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"]).toBe("this session");
      expect(mine["emulator-5554"]).toBeUndefined();
      expect((await claimOf("b"))["AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"]).toBe("another session");
      expect((await claimOf())["AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"]).toBe("another session");

      deviceClaims.holdUntilRelease("a", "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA");
      const listed = await listDevicesTool.execute!({}, {}, { session: "b" } as ToolContext);
      const sim = listed.devices.find((d) => "udid" in d && d.udid?.startsWith("AAAAAAAA"));
      expect(sim?.holder).toEqual({
        session: "a",
        since: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        hold: true,
        endsInSeconds: expect.any(Number),
      });
    } finally {
      deviceClaims.release("a");
    }
  });
});

// Android on Argent Cloud is invitation-only. Only `GET /leases` listing
// `android` in its `platforms`, or a login answering `android_only: true`,
// confirms the grant. An uninvited runner key, a refused key, an outage and a
// router without the field must leave the answer exactly as without the
// integration.
describe("list-devices and Argent Cloud Android", () => {
  // Leases write markers beside the shared adb server: never the real one's.
  scopeCloudMarkers();

  let router: FakeCloudRouter;
  let client: ReturnType<typeof fakeCloudCli>;
  let disconnected: string[];
  /** The rows `adb devices` prints, below its header. */
  let adbRows: string[];

  const useKey = (key: string) => {
    process.env.ARGENT_CLOUD_URL = router.url;
    process.env.ARGENT_CLOUD_API_KEY = key;
    forgetCloudAndroidAccess();
  };

  beforeEach(async () => {
    __reopenCloudAndroidForTesting();
    router = await startFakeCloudRouter();
    disconnected = [];
    adbRows = [];
    __setCloudAndroidAdbForTesting({
      readPublicKey: async () => "QUFBQQ== user@host",
      connect: async () => {},
      disconnect: async (serial) => void disconnected.push(serial),
      state: async () => "device",
      bootCompleted: async () => true,
      disconnectOrphan: async () => {},
    });
    client = fakeCloudCli();
    __setCloudAndroidCliForTesting(client.cli);
    execFileMock.mockImplementation((cmd: string, args: string[]) =>
      cmd === "adb" && args[0] === "devices"
        ? { stdout: `List of devices attached\n${adbRows.join("\n")}\n`, stderr: "" }
        : { stdout: "", stderr: "" }
    );
  });

  afterEach(async () => {
    await releaseCloudAndroidLeases();
    __setCloudAndroidAdbForTesting(null);
    __setCloudAndroidCliForTesting(null);
    delete process.env.ARGENT_CLOUD_URL;
    delete process.env.ARGENT_CLOUD_API_KEY;
    forgetCloudAndroidAccess();
    await router.close();
  });

  it("changes nothing unless the router confirmed the Android grant", async () => {
    const baseline = await listDevicesTool.execute!({}, {});

    for (const key of ["paid", "uninvited"]) {
      useKey(key);
      expect(await listDevicesTool.execute!({}, {})).toEqual(baseline);
    }
    useKey("paid-invited");
    router.behavior.access = { status: 503, body: { error: "unavailable", code: "unavailable" } };
    expect(await listDevicesTool.execute!({}, {})).toEqual(baseline);
    // A router that predates the platforms field.
    useKey("paid-invited");
    router.behavior.access = { status: 200, body: { leases: [] } };
    expect(await listDevicesTool.execute!({}, {})).toEqual(baseline);
    useKey("invited-android-only");
    router.behavior.loginStatus = 503;
    expect(await listDevicesTool.execute!({}, {})).toEqual(baseline);
  });

  it.each(["paid-invited", "invited-android-only"])(
    "offers a lease to a key with a confirmed Android grant (%s)",
    async (key) => {
      useKey(key);

      const result = await listDevicesTool.execute!({}, {});

      expect(result.devices).toContainEqual({
        platform: "android",
        kind: "cloud",
        udid: CLOUD_ANDROID_DEVICE_ID,
        name: "Argent Cloud Android emulator",
        state: "stopped",
        cloud: true,
      });
      expect(result.notes?.some((note) => note.includes(`'${CLOUD_ANDROID_DEVICE_ID}'`))).toBe(
        true
      );
      // Without a catalog, do not advertise preset udids or config overrides.
      expect(result.notes?.some((note) => note.includes("androidApiLevel"))).toBe(false);
    }
  );

  it("keeps local AVDs bootable before the offer even when a network emulator shares the name", async () => {
    useKey("paid-invited");
    execFileMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "adb" && args[0] === "devices")
        return { stdout: "List of devices attached\n127.0.0.1:23456\tdevice\n", stderr: "" };
      if (cmd === "adb" && args.join(" ").includes("getprop ro.boot.qemu.avd_name"))
        return { stdout: "Pixel_Review", stderr: "" };
      if (cmd === "emulator" && args[0] === "-list-avds")
        return { stdout: "Pixel_Review\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const result = await listDevicesTool.execute!({}, {});
    expect(result.devices.filter((d) => d.platform === "android")).toEqual([
      expect.objectContaining({ kind: "device", avdName: "Pixel_Review" }),
      expect.objectContaining({ kind: "avd", avdName: "Pixel_Review" }),
      expect.objectContaining({ kind: "cloud", udid: CLOUD_ANDROID_DEVICE_ID }),
    ]);
  });

  it("labels a leased emulator only while the grant is confirmed", async () => {
    useKey("paid-invited");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    adbRows = [`${serial}\tdevice`];
    const row = (result: Awaited<ReturnType<NonNullable<typeof listDevicesTool.execute>>>) =>
      result.devices.find((d) => "serial" in d && d.serial === serial) as
        Record<string, unknown> | undefined;

    const granted = await listDevicesTool.execute!({}, {});
    expect(row(granted)).toMatchObject({ cloud: true, instanceId: "host1/emu-1" });
    expect(granted.notes?.some((note) => note.includes(`'${serial}'`))).toBe(true);
    // Without a catalog, once a lease is held, do not emit a redundant stopped generic target.
    expect(granted.devices.some((d) => "kind" in d && d.kind === "cloud")).toBe(false);

    router.behavior.access = { status: 503, body: { error: "unavailable", code: "unavailable" } };
    forgetCloudAndroidAccess();
    const unknown = await listDevicesTool.execute!({}, {});
    expect(row(unknown)).toBeDefined();
    expect(row(unknown)).not.toHaveProperty("cloud");
    expect(row(unknown)).not.toHaveProperty("instanceId");
    // The iOS note may name Argent Cloud on a host without Xcode; nothing may name its Android side.
    expect(JSON.stringify(unknown)).not.toMatch(
      /argent-cloud:android|Argent Cloud (Android|emulator)/
    );
  });

  it("hides and disconnects an ended lease that adb still lists", async () => {
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    await releaseCloudAndroidLeases();
    disconnected = [];
    adbRows = [`${serial}\toffline`];

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices.some((d) => "serial" in d && d.serial === serial)).toBe(false);
    expect(disconnected).toEqual([serial]);
  });

  it("emits per-preset cloud entries and enriches running cloud rows with config and foldable", async () => {
    useKey("paid-invited");
    router.behavior.configs = {
      status: 200,
      body: {
        default_device: "pixel_7",
        default_api_level: 35,
        custom_screen_supported: true,
        presets: [
          {
            id: "pixel_7",
            label: "Pixel 7",
            form_factor: "phone",
            width: 1080,
            height: 2400,
            density: 420,
            api_levels: [34, 35],
            has_snapshot: true,
          },
          {
            id: "pixel_fold",
            label: "Pixel Fold",
            form_factor: "foldable",
            width: 2208,
            height: 1840,
            density: 420,
            foldable: true,
            api_levels: [35],
          },
        ],
      },
    };
    const foldConfig = {
      device: "pixel_fold",
      label: "Pixel Fold",
      form_factor: "foldable" as const,
      api_level: 35,
      width: 2208,
      height: 1840,
      density: 420,
      foldable: true,
    };
    client.acquire.push({ config: foldConfig });
    const { serial } = (await leaseCloudAndroidEmulator({
      timeoutMs: 10_000,
      config: { device: "pixel_fold" },
    }))!;
    adbRows = [`${serial}\tdevice`];

    const result = await listDevicesTool.execute!({}, {});

    expect(result.devices).toContainEqual(
      expect.objectContaining({
        platform: "android",
        serial,
        cloud: true,
        instanceId: "host1/emu-1",
        foldable: true,
        config: foldConfig,
      })
    );
    expect(result.devices).toContainEqual({
      platform: "android",
      kind: "cloud",
      udid: "argent-cloud:android:pixel_7",
      name: "Pixel 7",
      state: "stopped",
      cloud: true,
      formFactor: "phone",
      screen: { width: 1080, height: 2400, density: 420 },
      apiLevels: [34, 35],
    });
    expect(result.devices).toContainEqual({
      platform: "android",
      kind: "cloud",
      udid: "argent-cloud:android:pixel_fold",
      name: "Pixel Fold",
      state: "stopped",
      cloud: true,
      formFactor: "foldable",
      screen: { width: 2208, height: 1840, density: 420 },
      apiLevels: [35],
      foldable: true,
    });
    // One combined cloud Android note (no duplicated lifetime/shell text).
    const cloudNotes = (result.notes ?? []).filter((n) => n.includes("Argent Cloud emulator"));
    expect(cloudNotes).toHaveLength(1);
    expect(cloudNotes[0]).toContain(`'${serial}'`);
    expect(cloudNotes[0]).toContain("reuse a matching emulator or lease another configuration");
  });
});
