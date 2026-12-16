import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type Registry,
  type ToolCapability,
  type ToolDefinition,
} from "@argent/registry";
import { parseAdbDevices, runAdb } from "../../utils/adb";
import { assertSupported } from "../../utils/capability";
import { dispatchByPlatform, type PlatformImpl } from "../../utils/cross-platform-tool";
import { claimKey, deviceClaims } from "../../utils/device-claims";
import { resolveDevice } from "../../utils/device-info";
import { runEmuConsole } from "../../utils/emulator-console";
import { simctlArgsForUdid } from "../../utils/ios-device-sets";
import { REMOTE_ADB_CLOUDS } from "../../utils/remote-adb/clouds";
import { isRemoteAdbSerial, stopReleasedRemoteAdbDevice } from "../../utils/remote-adb/leases";
import { SIMCTL_KILL_SIGNAL } from "../../utils/simctl-config";

const execFileAsync = promisify(execFile);

const EMULATOR_EXIT_TIMEOUT_MS = 30_000;
const EMULATOR_EXIT_POLL_MS = 500;

const zodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe(
      "iOS simulator UDID, Android emulator serial, or cloud device serial from `list-devices`."
    ),
});

type Params = z.infer<typeof zodSchema>;

interface ShutdownDeviceResult {
  shutDown: true;
}

type Impl = PlatformImpl<Record<string, never>, Params, ShutdownDeviceResult>;

const remoteAdbClouds = REMOTE_ADB_CLOUDS.map((cloud) => cloud.label).join(" or ");

const localCapability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true },
};

/** Also admits network serials, so a cloud device of this tool server reaches `execute`. */
const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, device: true },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function shutdownFailure(udid: string, detail: string, stage: string, cause?: unknown) {
  return new FailureError(
    `Failed to shut down ${udid}: ${detail}`,
    {
      error_code: FAILURE_CODES.SHUTDOWN_DEVICE_FAILED,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "subprocess",
      ...(cause ? subprocessFailureMetadata(cause, "xcrun_simctl") : {}),
    },
    cause instanceof Error ? { cause } : undefined
  );
}

const iosImpl: Impl = {
  requires: ["xcrun"],
  async handler(_services, { udid }) {
    try {
      await execFileAsync("xcrun", await simctlArgsForUdid(udid, ["shutdown", udid]), {
        timeout: 60_000,
        killSignal: SIMCTL_KILL_SIGNAL,
      });
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr?.trim() ?? "";
      if (!/current state: Shutdown/i.test(stderr)) {
        throw shutdownFailure(udid, stderr || (err as Error).message, "ios_shutdown_simctl", err);
      }
    }
    return { shutDown: true };
  },
};

async function isAdbListed(serial: string): Promise<boolean> {
  const { stdout } = await runAdb(["devices"], { timeoutMs: 6_000 });
  return parseAdbDevices(stdout).some((entry) => entry.serial === serial);
}

async function waitForEmulatorExit(serial: string): Promise<boolean> {
  const deadline = Date.now() + EMULATOR_EXIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await isAdbListed(serial))) return true;
    await sleep(EMULATOR_EXIT_POLL_MS);
  }
  return false;
}

const androidImpl: Impl = {
  requires: ["adb"],
  async handler(_services, { udid }) {
    try {
      await runEmuConsole(udid, ["kill"]);
    } catch (err) {
      throw shutdownFailure(udid, (err as Error).message, "android_shutdown_emu_kill");
    }
    if (!(await waitForEmulatorExit(udid))) {
      throw shutdownFailure(
        udid,
        `the emulator was still listed by adb ${EMULATOR_EXIT_TIMEOUT_MS / 1000}s after the kill.`,
        "android_shutdown_wait_exit"
      );
    }
    return { shutDown: true };
  },
};

async function stopRemoteAdbDevice(serial: string): Promise<ShutdownDeviceResult> {
  await stopReleasedRemoteAdbDevice(serial, "shut down with shutdown-device");
  return { shutDown: true };
}

export function createShutdownDeviceTool(
  registry: Registry
): ToolDefinition<Params, ShutdownDeviceResult> {
  const dispatch = dispatchByPlatform<
    Record<string, never>,
    Record<string, never>,
    Params,
    ShutdownDeviceResult
  >({ toolId: "shutdown-device", capability: localCapability, ios: iosImpl, android: androidImpl });

  return {
    id: "shutdown-device",
    description: `Shut down an iOS simulator or Android emulator, after stopping the services Argent runs for it. Stops a ${remoteAdbClouds} device this tool server started.
Use when done with a device you booted, or to test a cold start. Never shut down a device the user started without asking. Boot it again with \`boot-device\`.
Returns \`{ shutDown: true }\`. Fails on physical devices.`,
    zodSchema,
    destructive: true,
    searchHint: "shutdown shut down power off stop kill simulator emulator device",
    interaction: {
      startedMsg: ({ params }) => `Shutting down ${params.udid}`,
      completedMsg: ({ params }) => `Shut down ${params.udid}`,
      failedMsg: ({ failureSignal }) => `Failed to shut down device: ${failureSignal.error_code}`,
    },
    capability,
    services: () => ({}),
    async execute(services, params, ctx) {
      const remote = isRemoteAdbSerial(params.udid);
      if (!remote) assertSupported("shutdown-device", localCapability, resolveDevice(params.udid));
      await registry.invokeTool("stop-all-simulator-servers", { devices: [params.udid] });
      const result = remote
        ? await stopRemoteAdbDevice(params.udid)
        : await dispatch(services, params, ctx);
      if (ctx?.session) deviceClaims.release(ctx.session, claimKey(params.udid));
      return result;
    },
  };
}
