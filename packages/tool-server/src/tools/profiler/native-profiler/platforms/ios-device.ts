import type { ChildProcess } from "child_process";
import { FAILURE_CODES, FailureError, wrapFailure } from "@argent/registry";
import type { NativeProfilerSessionApi } from "../../../../blueprints/native-profiler-session";
import {
  ensureDeviceReady,
  isAppExecutable,
  launchApp,
  listDeveloperApps,
  listDeviceProcesses,
  terminateDeviceProcess,
  type DeveloperApp,
} from "../../../../utils/ios-device/devicectl";
import {
  currentIosDeviceApp,
  setCurrentIosDeviceApp,
} from "../../../../utils/ios-device/app-session";
import { deviceStrategy } from "../../../../utils/ios-profiler/capture-strategy/device";
import {
  assertNoCaptureRunning,
  commitXctraceRecording,
  newTraceOutputPath,
  resolveDefaultTemplatePath,
  spawnXctraceRecording,
  waitForStop,
} from "./xctrace";

/**
 * Native profiling of an app on a physical iPhone. Instruments records the device
 * itself (`xctrace record --device <udid>`); devicectl finds the app and its pid,
 * which simctl does on a simulator.
 *
 * The simulator's capture strategies do not apply: the `--device` recording-start
 * deadlock of Xcode 26.4 and later is in the simulator's handshake, and the
 * all-processes fallback would record the Mac.
 */

interface DeviceApp extends DeveloperApp {
  /** The running process, or null when the app is not running. */
  pid: number | null;
  /** The process's executable name, when it runs. */
  executable: string | null;
}

/** Name for messages and the session's appProcess. */
function appLabel(app: DeviceApp): string {
  return app.executable ?? app.name;
}

function describeApps(apps: DeviceApp[]): string {
  return apps.map((app) => `  - ${app.bundleId} ("${app.name}")`).join("\n");
}

/**
 * The developer apps on the device, each with its running process if it has one.
 * XCUITest runners (Argent's own included) are left out: they are test hosts.
 */
async function deviceApps(udid: string): Promise<DeviceApp[]> {
  const [apps, processes] = await Promise.all([
    listDeveloperApps(udid).catch((err: unknown) => {
      throw wrapFailure(err, {
        error_code: FAILURE_CODES.NATIVE_PROFILER_APP_LIST_FAILED,
        failure_stage: "native_profiler_device_list_apps",
        failure_area: "tool_server",
        error_kind: "subprocess",
        failure_command: "devicectl",
      });
    }),
    listDeviceProcesses(udid).catch((err: unknown) => {
      throw wrapFailure(err, {
        error_code: FAILURE_CODES.NATIVE_PROFILER_APP_PROCESS_LIST_FAILED,
        failure_stage: "native_profiler_device_list_processes",
        failure_area: "tool_server",
        error_kind: "subprocess",
        failure_command: "devicectl",
      });
    }),
  ]);
  return apps
    .filter((app) => !app.bundleId.endsWith(".xctrunner"))
    .map((app) => {
      const process = processes.find((p) => isAppExecutable(p.executable, app.url));
      const executable = process ? executableName(process.executable) : null;
      return { ...app, pid: process?.pid ?? null, executable };
    });
}

/** The last path component of an executable's file URL, percent-decoded. */
function executableName(url: string): string | null {
  const last = url.split("/").pop() ?? "";
  try {
    return decodeURIComponent(last) || null;
  } catch {
    return last || null;
  }
}

function matchesApp(app: DeviceApp, name: string): boolean {
  return app.bundleId === name || app.name === name || app.executable === name;
}

/**
 * The installed app `appProcess` names: a bundle id first, then a unique display or
 * executable name.
 */
function findNamedApp(udid: string, apps: DeviceApp[], appProcess: string): DeviceApp {
  const byBundleId = apps.find((app) => app.bundleId === appProcess);
  if (byBundleId) return byBundleId;
  const matches = apps.filter((app) => matchesApp(app, appProcess));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new FailureError(
      `app_process "${appProcess}" matches several apps on iPhone ${udid}:\n${describeApps(matches)}\n` +
        "Pass the bundle id of the one to profile.",
      {
        error_code: FAILURE_CODES.NATIVE_PROFILER_LAUNCH_APP_AMBIGUOUS,
        failure_stage: "native_profiler_device_resolve_app",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  const installed = apps.length > 0 ? `Apps that can be profiled:\n${describeApps(apps)}\n` : "";
  throw new FailureError(
    `No app matching "${appProcess}" that you built and installed is on iPhone ${udid}. ` +
      "Instruments can profile only development builds, not system or App Store apps. " +
      `${installed}Pass a bundle id, display name, or executable name.`,
    {
      error_code: FAILURE_CODES.NATIVE_PROFILER_LAUNCH_APP_NOT_FOUND,
      failure_stage: "native_profiler_device_resolve_app",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

/**
 * The running app to profile when `app_process` is omitted: the app launch-app
 * started if it still runs, else the only running developer app.
 */
function detectRunningApp(udid: string, apps: DeviceApp[]): DeviceApp {
  const running = apps.filter((app) => app.pid !== null);
  const current = currentIosDeviceApp(udid);
  const launched = running.find((app) => app.bundleId === current);
  if (launched) return launched;
  if (running.length === 1) return running[0]!;
  if (running.length === 0) {
    throw new FailureError(
      `No app that you built and installed is running on iPhone ${udid}. ` +
        "Launch it with `launch-app`, then retry.",
      {
        error_code: FAILURE_CODES.NATIVE_PROFILER_NO_RUNNING_USER_APPS,
        failure_stage: "native_profiler_device_detect_app",
        failure_area: "tool_server",
        error_kind: "not_found",
      }
    );
  }
  throw new FailureError(
    `Several apps you built are running on iPhone ${udid}:\n${describeApps(running)}\n` +
      "Pass `app_process` with the bundle id of the one to profile, or launch it with `launch-app`.",
    {
      error_code: FAILURE_CODES.NATIVE_PROFILER_MULTIPLE_RUNNING_USER_APPS,
      failure_stage: "native_profiler_device_detect_app",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

function notRunningError(udid: string, app: DeviceApp): FailureError {
  return new FailureError(
    `${app.bundleId} is not running on iPhone ${udid}. Launch it with \`launch-app\`, then retry.`,
    {
      error_code: FAILURE_CODES.NATIVE_PROFILER_APP_PROCESS_NOT_FOUND,
      failure_stage: "native_profiler_device_resolve_app",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

interface IosDeviceStartParams {
  device_id: string;
  app_process?: string;
  template_path?: string;
  malloc_stack_logging?: boolean;
}

export async function startNativeProfilerIosDevice(
  api: NativeProfilerSessionApi,
  params: IosDeviceStartParams
): Promise<{ status: "recording"; pid: number; traceFile: string }> {
  const udid = params.device_id;
  await waitForStop(api);
  assertNoCaptureRunning(api);
  await ensureDeviceReady(udid);

  const malloc = params.malloc_stack_logging === true;
  // The bundled template's Allocations instrument costs a phone so much CPU that
  // Instruments stops reporting most hangs, and its traces grow by gigabytes a minute.
  // A plain capture records the same data without it; malloc_stack_logging needs it.
  const plainDefault = params.template_path === undefined && !malloc;
  const templatePath = plainDefault
    ? "Time Profiler"
    : (params.template_path ?? resolveDefaultTemplatePath());
  // Before the malloc path terminates the app: a failure after that would leave it dead.
  const outputFile = await newTraceOutputPath();
  const apps = await deviceApps(udid);
  const app = params.app_process
    ? findNamedApp(udid, apps, params.app_process)
    : detectRunningApp(udid, apps);

  let start: () => Promise<{ child: ChildProcess; pid: number }>;
  // Bundle id the malloc path terminated, so a failed start can launch it again.
  let relaunchBundleId: string | null = null;

  if (malloc) {
    // `--env` reaches the app only when xctrace launches it, so a running instance
    // must end first; xctrace launches by bundle id on a device.
    if (app.pid !== null) {
      await terminateDeviceProcess(udid, app.pid);
      relaunchBundleId = app.bundleId;
    }
    start = () =>
      spawnXctraceRecording(api, (notifyName) => {
        const args = [
          "record",
          "--template",
          templatePath,
          "--device",
          udid,
          "--output",
          outputFile,
          "--no-prompt",
          "--env",
          "MallocStackLogging=1",
        ];
        if (notifyName) args.push("--notify-tracing-started", notifyName);
        args.push("--launch", "--", app.bundleId);
        return args;
      });
  } else {
    if (app.pid === null) throw notRunningError(udid, app);
    const target = { executable: appLabel(app), pid: app.pid };
    start = () =>
      spawnXctraceRecording(api, (notifyName) => [
        ...deviceStrategy.buildRecordArgs({
          templatePath,
          deviceId: udid,
          target,
          outputFile,
          notifyName,
        }),
        ...(plainDefault ? ["--instrument", "Leaks"] : []),
      ]);
  }

  let started: { child: ChildProcess; pid: number };
  try {
    started = await start();
  } catch (err) {
    if (relaunchBundleId) {
      // Best effort: the start failure is the error to report.
      await launchApp(udid, relaunchBundleId).catch(() => undefined);
    }
    throw err;
  }
  const result = commitXctraceRecording(api, started, {
    appProcess: appLabel(app),
    traceFile: outputFile,
    mallocStackLogging: malloc,
    // `--attach` and `--launch` scope the recording to the app.
    cpuFilterPid: null,
  });
  // xctrace launched the app in front, as launch-app would, so the interaction
  // tools now target it.
  if (malloc) setCurrentIosDeviceApp(udid, app.bundleId);
  return result;
}
