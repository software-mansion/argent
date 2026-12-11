import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { NativeProfilerSessionApi } from "../../src/blueprints/native-profiler-session";

// startNativeProfilerIosDevice with devicectl and xctrace faked: which app it
// records, and the xctrace argv it records it with.

const UDID = "00008120-000000000000001E";
const CONTAINER = "file:///private/var/containers/Bundle/Application";

const apps = [
  { bundleId: "com.example.beacon", name: "Beacon", url: `${CONTAINER}/A/Beacon.app/` },
  { bundleId: "com.example.notes", name: "Notes Dev", url: `${CONTAINER}/B/Notes.app/` },
  { bundleId: "com.example.idle", name: "Idle", url: `${CONTAINER}/C/Idle.app/` },
  {
    bundleId: "com.argent.runner.tabc.uitests.xctrunner",
    name: "Argent Runner",
    url: `${CONTAINER}/D/ArgentRunnerUITests-Runner.app/`,
  },
];

const processes = [
  { pid: 101, executable: `${CONTAINER}/A/Beacon.app/Beacon` },
  { pid: 102, executable: `${CONTAINER}/B/Notes.app/Notes` },
  // Only an extension of Idle runs, so Idle does not.
  { pid: 103, executable: `${CONTAINER}/C/Idle.app/PlugIns/Widget.appex/Widget` },
  {
    pid: 104,
    executable: `${CONTAINER}/D/ArgentRunnerUITests-Runner.app/ArgentRunnerUITests-Runner`,
  },
];

class FakeXctrace extends EventEmitter {
  pid = 4242;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn();
}

function fakeApi(): NativeProfilerSessionApi {
  return {
    deviceId: UDID,
    platform: "ios",
    appProcess: null,
    capturePid: null,
    captureProcess: null,
    cpuFilterPid: null,
    recordingMallocStackLogging: null,
    mallocStackLogging: null,
    recordingAppPid: null,
    recordingAppEnded: false,
    appEndedDuringCapture: false,
    exportSkipReason: null,
    recordedMs: null,
    stopInProgress: null,
    suspensionWatch: null,
    appSuspensions: null,
    traceFile: null,
    exportedFiles: null,
    disposed: false,
    profilingActive: false,
    wallClockStartMs: null,
    parsedData: null,
    recordingTimeout: null,
    recordingTimedOut: false,
    recordingExitedUnexpectedly: false,
    lastExitInfo: null,
    androidOnDeviceTracePath: null,
  };
}

const terminateDeviceProcess = vi.fn(async () => {});
const launchApp = vi.fn(async () => {});
let spawnFn: ReturnType<typeof vi.fn>;
let ready: ReturnType<typeof vi.fn>;

async function importStart() {
  vi.doMock("child_process", async (importOriginal) => ({
    ...(await importOriginal<typeof import("child_process")>()),
    spawn: spawnFn,
  }));
  vi.doMock("../../src/utils/ios-device/devicectl", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../src/utils/ios-device/devicectl")>()),
    ensureDeviceReady: vi.fn(async () => null),
    listDeveloperApps: vi.fn(async () => apps),
    listDeviceProcesses: vi.fn(async () => processes),
    terminateDeviceProcess,
    launchApp,
  }));
  vi.doMock("../../src/utils/react-profiler/debug/dump", () => ({
    getDebugDir: vi.fn(async () => "/tmp/argent-profiler-test"),
  }));
  vi.doMock("../../src/utils/ios-profiler/notify", () => ({
    listenForDarwinNotification: vi.fn(() => {
      throw new Error("notifyutil unavailable in tests");
    }),
  }));
  vi.doMock("../../src/utils/ios-profiler/startup", () => ({ waitForXctraceReady: ready }));
  const mod = await import("../../src/tools/profiler/native-profiler/platforms/ios-device");
  const session = await import("../../src/utils/ios-device/app-session");
  return { start: mod.startNativeProfilerIosDevice, session };
}

function xctraceArgs(): string[] {
  return spawnFn.mock.calls[0]![1] as string[];
}

describe("native-profiler-start on a physical iPhone", () => {
  beforeEach(() => {
    vi.resetModules();
    terminateDeviceProcess.mockClear();
    launchApp.mockClear();
    spawnFn = vi.fn(() => new FakeXctrace());
    ready = vi.fn(async () => ({ stderrBuffer: "" }));
  });

  afterEach(() => {
    vi.doUnmock("child_process");
    vi.doUnmock("../../src/utils/ios-device/devicectl");
    vi.doUnmock("../../src/utils/react-profiler/debug/dump");
    vi.doUnmock("../../src/utils/ios-profiler/notify");
    vi.doUnmock("../../src/utils/ios-profiler/startup");
  });

  it("attaches by pid to the running app launch-app started, among several", async () => {
    const { start, session } = await importStart();
    session.setCurrentIosDeviceApp(UDID, "com.example.notes");
    const api = fakeApi();

    await start(api, { device_id: UDID });

    const args = xctraceArgs();
    expect(args[args.indexOf("--device") + 1]).toBe(UDID);
    expect(args[args.indexOf("--attach") + 1]).toBe("102");
    expect(api.appProcess).toBe("Notes");
    expect(api.cpuFilterPid).toBeNull();
    // Without the Allocations instrument, which makes a phone miss hangs.
    expect(args[args.indexOf("--template") + 1]).toBe("Time Profiler");
    expect(args[args.indexOf("--instrument") + 1]).toBe("Leaks");
  });

  it("records a template the caller names as it is", async () => {
    const { start } = await importStart();

    await start(fakeApi(), {
      device_id: UDID,
      app_process: "Beacon",
      template_path: "Allocations",
    });

    const args = xctraceArgs();
    expect(args[args.indexOf("--template") + 1]).toBe("Allocations");
    expect(args).not.toContain("--instrument");
  });

  it("refuses to guess between several running apps, leaving out the runner and extensions", async () => {
    const { start } = await importStart();

    const error = await start(fakeApi(), { device_id: UDID }).catch((e: unknown) => e);

    expect(getFailureSignal(error)?.error_code).toBe(
      FAILURE_CODES.NATIVE_PROFILER_MULTIPLE_RUNNING_USER_APPS
    );
    const message = (error as Error).message;
    expect(message).toContain("com.example.beacon");
    expect(message).toContain("com.example.notes");
    expect(message).not.toContain("com.example.idle");
    expect(message).not.toContain("xctrunner");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses an installed app that is not running, without starting xctrace", async () => {
    const { start } = await importStart();

    const error = await start(fakeApi(), { device_id: UDID, app_process: "Idle" }).catch(
      (e: unknown) => e
    );

    expect(getFailureSignal(error)?.error_code).toBe(
      FAILURE_CODES.NATIVE_PROFILER_APP_PROCESS_NOT_FOUND
    );
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("with malloc_stack_logging, ends the running app and has xctrace launch it by bundle id", async () => {
    const { start, session } = await importStart();
    const api = fakeApi();

    await start(api, { device_id: UDID, app_process: "Beacon", malloc_stack_logging: true });

    expect(terminateDeviceProcess).toHaveBeenCalledWith(UDID, 101);
    const args = xctraceArgs();
    expect(args[args.indexOf("--env") + 1]).toBe("MallocStackLogging=1");
    expect(args.slice(-3)).toEqual(["--launch", "--", "com.example.beacon"]);
    expect(args).not.toContain("--attach");
    // Allocation history needs the bundled template's Allocations instrument.
    expect(args[args.indexOf("--template") + 1]).toMatch(/Argent\.tracetemplate$/);
    expect(api.recordingMallocStackLogging).toBe(true);
    // The interaction tools now target the app xctrace put in front.
    expect(session.currentIosDeviceApp(UDID)).toBe("com.example.beacon");
  });

  it("with malloc_stack_logging, launches the app it ended again when xctrace does not start", async () => {
    ready = vi.fn(async () => {
      throw new Error("xctrace exited before it started recording");
    });
    const { start } = await importStart();

    await expect(
      start(fakeApi(), {
        device_id: UDID,
        app_process: "com.example.beacon",
        malloc_stack_logging: true,
      })
    ).rejects.toThrow("xctrace exited before it started recording");

    expect(terminateDeviceProcess).toHaveBeenCalledWith(UDID, 101);
    expect(launchApp).toHaveBeenCalledWith(UDID, "com.example.beacon");
  });
});
