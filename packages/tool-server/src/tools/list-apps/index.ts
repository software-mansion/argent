import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import {
  FAILURE_CODES,
  FailureError,
  subprocessFailureMetadata,
  type ToolCapability,
  type ToolDefinition,
} from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../utils/simctl-config";
import { DEFAULT_EXEC_MAX_BUFFER } from "../../utils/ios-profiler/run-with-timeout";
import { adbShell, isAndroidTv } from "../../utils/adb";
import { isTvOsSimulator } from "../../utils/ios-devices";
import { UnsupportedOperationError } from "../../utils/capability";

const execFileAsync = promisify(execFile);

interface InstalledApp {
  bundleId: string;
  name?: string;
  version?: string;
  system: boolean;
}

interface ListAppsResult {
  apps: InstalledApp[];
}

interface SimctlAppInfo {
  CFBundleIdentifier?: string;
  CFBundleDisplayName?: string;
  CFBundleName?: string;
  CFBundleShortVersionString?: string;
  ApplicationType?: string;
}

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
};

const LIST_TIMEOUT_MS = 30_000;

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  includeSystem: z
    .boolean()
    .optional()
    .describe(
      "Also list apps that ship with the OS. Default false: user-installed apps only. On Android this lists every package, some with no app to launch."
    ),
});

type Params = z.infer<typeof zodSchema>;

function byBundleId(a: InstalledApp, b: InstalledApp): number {
  return a.bundleId.localeCompare(b.bundleId);
}

function listAppsFailure(udid: string, err: unknown): FailureError {
  const detail = ((err as { stderr?: string }).stderr || (err as Error).message).trim();
  const hint = /current state:\s*shutdown/i.test(detail)
    ? ". Boot the simulator first, for example with boot-device."
    : "";
  return new FailureError(
    `Failed to list the apps on ${udid}: ${detail}${hint}`,
    {
      error_code: FAILURE_CODES.IOS_LIST_APPS_FAILED,
      failure_stage: "ios_list_apps_simctl_listapps",
      failure_area: "tool_server",
      error_kind: "subprocess",
      ...subprocessFailureMetadata(err, "xcrun_simctl"),
    },
    { cause: err as Error }
  );
}

async function readSimctlApps(udid: string): Promise<Record<string, SimctlAppInfo>> {
  const args = await simctlArgsForUdid(udid, ["listapps", udid]);
  const { stdout: plist } = await execFileAsync("xcrun", args, {
    timeout: LIST_TIMEOUT_MS,
    killSignal: SIMCTL_KILL_SIGNAL,
    maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
  }).catch((err: unknown) => {
    throw listAppsFailure(udid, err);
  });
  return JSON.parse(await runPlutilToJson(plist)) as Record<string, SimctlAppInfo>;
}

async function runPlutilToJson(plist: string): Promise<string> {
  const plutil = execFileAsync("plutil", ["-convert", "json", "-o", "-", "--", "-"], {
    timeout: LIST_TIMEOUT_MS,
    maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
  });
  plutil.child.stdin?.end(plist);
  const { stdout } = await plutil;
  return stdout;
}

function iosAppsFromListing(
  listing: Record<string, SimctlAppInfo>,
  includeSystem: boolean
): InstalledApp[] {
  return Object.entries(listing)
    .map(([key, info]) => ({
      bundleId: info.CFBundleIdentifier ?? key,
      name: info.CFBundleDisplayName ?? info.CFBundleName,
      version: info.CFBundleShortVersionString,
      system: info.ApplicationType !== "User",
    }))
    .filter((app) => includeSystem || !app.system)
    .sort(byBundleId);
}

function packagesFromListing(listing: string): string[] {
  return listing
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("package:"))
    .map((line) => line.slice("package:".length));
}

async function listAndroidPackages(udid: string, filter: "-3" | "-s"): Promise<string[]> {
  const listing = await adbShell(udid, `pm list packages ${filter}`, {
    timeoutMs: LIST_TIMEOUT_MS,
  });
  return packagesFromListing(listing);
}

async function listAndroidApps(udid: string, includeSystem: boolean): Promise<InstalledApp[]> {
  const [user, system] = await Promise.all([
    listAndroidPackages(udid, "-3"),
    includeSystem ? listAndroidPackages(udid, "-s") : Promise.resolve([]),
  ]);
  return [
    ...user.map((bundleId) => ({ bundleId, system: false })),
    ...system.map((bundleId) => ({ bundleId, system: true })),
  ].sort(byBundleId);
}

export const listAppsTool: ToolDefinition<Params, ListAppsResult> = {
  id: "list-apps",
  description: `List the apps installed on a device, to find the bundleId for launch-app and other app tools.
Returns { apps: [{ bundleId, name, version, system }] }, sorted by bundleId. name and version are iOS only.`,
  zodSchema,
  readOnly: true,
  interaction: {
    startedMsg: () => "Listing installed apps",
    completedMsg: () => "Listed installed apps",
    failedMsg: ({ failureSignal }) => `Failed to list installed apps: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform({
    toolId: "list-apps",
    capability,
    ios: {
      requires: ["xcrun"],
      handler: async (_services, { udid, includeSystem }, device) => {
        if (await isTvOsSimulator(udid)) {
          throw new UnsupportedOperationError("list-apps", device, "tvOS");
        }
        return { apps: iosAppsFromListing(await readSimctlApps(udid), includeSystem ?? false) };
      },
    },
    android: {
      requires: ["adb"],
      handler: async (_services, { udid, includeSystem }, device) => {
        if (await isAndroidTv(udid)) {
          throw new UnsupportedOperationError("list-apps", device, "Android TV");
        }
        return { apps: await listAndroidApps(udid, includeSystem ?? false) };
      },
    },
  }),
};
