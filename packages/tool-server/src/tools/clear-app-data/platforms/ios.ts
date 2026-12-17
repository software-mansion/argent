import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import {
  SIMCTL_NOTHING_TO_TERMINATE,
  tolerateNothingToTerminate,
} from "../../../utils/simctl-backend";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import type { ClearAppDataParams, ClearAppDataResult, ClearAppDataServices } from "../types";

const execFileAsync = promisify(execFile);

/** Folders a fresh data container has, which the app expects to exist. */
const CONTAINER_SKELETON = [
  "Documents",
  "Library/Caches",
  "Library/Preferences",
  "SystemData",
  "tmp",
];

const APP_DATA_CONTAINER_PATTERN = /\/data\/Containers\/Data\/Application\/[^/]+$/;
const CONTAINER_METADATA_PLIST = ".com.apple.mobile_container_manager.metadata.plist";

async function simctl(
  udid: string,
  args: string[],
  stage: string,
  describeFailure: (detail: string) => string = (detail) =>
    `simctl ${args[0]} failed on ${udid}: ${detail}`
): Promise<string> {
  const argv = await simctlArgsForUdid(udid, args);
  try {
    const { stdout } = await execFileAsync("xcrun", argv, {
      timeout: 30_000,
      killSignal: SIMCTL_KILL_SIGNAL,
    });
    return stdout.trim();
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    const killed = (err as { killed?: boolean }).killed === true;
    throw new FailureError(
      describeFailure(error.message.trim()),
      {
        error_code: FAILURE_CODES.IOS_CLEAR_APP_DATA_FAILED,
        failure_stage: stage,
        failure_area: "tool_server",
        error_kind: killed ? "timeout" : "subprocess",
        ...subprocessFailureMetadata(error, "xcrun_simctl"),
      },
      { cause: error }
    );
  }
}

const SHUTDOWN_PATTERN = /current state:\s*shutdown|unable to lookup|device is not booted/i;

function describeContainerFailure(udid: string, bundleId: string, detail: string): string {
  if (SHUTDOWN_PATTERN.test(detail)) {
    return `Cannot clear ${bundleId}: ${udid} is not booted. Boot it first with boot-device.`;
  }
  if (/No such file or directory/.test(detail)) return `${bundleId} is not installed on ${udid}.`;
  return `Cannot find the data container of ${bundleId} on ${udid}: ${detail}`;
}

async function hasContainerMetadata(container: string): Promise<boolean> {
  try {
    const stat = await lstat(join(container, CONTAINER_METADATA_PLIST));
    return stat.isFile();
  } catch {
    return false;
  }
}

function noDedicatedContainerError(
  udid: string,
  bundleId: string,
  container?: string
): FailureError {
  const detail = container ? ` (got ${container})` : "";
  return new FailureError(
    `${bundleId} has no dedicated app data container on ${udid}${detail}, so Argent refused to clear it.`,
    {
      error_code: FAILURE_CODES.IOS_CLEAR_APP_DATA_FAILED,
      failure_stage: "ios_clear_app_data_no_container",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

interface VerifiedContainer {
  /** Exact path returned by `simctl`, used for `defaults delete` so cfprefsd matches its cached domain path. */
  reported: string;
  /** Symlink-resolved path verified to be a per-app sandbox container, used for filesystem deletion. */
  resolved: string;
}

async function dataContainer(udid: string, bundleId: string): Promise<VerifiedContainer> {
  const container = await simctl(
    udid,
    ["get_app_container", udid, bundleId, "data"],
    "ios_clear_app_data_get_container",
    (detail) => describeContainerFailure(udid, bundleId, detail)
  );
  if (!isAbsolute(container)) {
    throw noDedicatedContainerError(udid, bundleId);
  }
  // Unsandboxed system apps (such as Messages or Photos) can resolve to the
  // simulator's shared `.../Devices/<UDID>/data` root rather than a per-app
  // sandbox container; emptying that directory would wipe the whole simulator.
  const resolved = await realpath(container).catch(() => undefined);
  if (
    !resolved ||
    !APP_DATA_CONTAINER_PATTERN.test(resolved) ||
    !(await hasContainerMetadata(resolved))
  ) {
    throw noDedicatedContainerError(udid, bundleId, container);
  }
  return { reported: container, resolved };
}

/**
 * The simulator's cfprefsd keeps the app's preferences cached and writes them
 * back after the file is gone, so each domain is deleted through `defaults`.
 */
async function clearPreferences(udid: string, container: string): Promise<void> {
  const folder = join(container, "Library/Preferences");
  const files = await readdir(folder).catch(() => [] as string[]);
  for (const file of files.filter((name) => name.endsWith(".plist"))) {
    await deleteDomain(udid, join(folder, file.slice(0, -".plist".length)));
  }
}

/** A domain with no keys reads as "not found", which leaves nothing to clear. */
async function deleteDomain(udid: string, domain: string): Promise<void> {
  try {
    await simctl(
      udid,
      ["spawn", udid, "defaults", "delete", domain],
      "ios_clear_app_data_defaults"
    );
  } catch (err) {
    if (!/Domain .* not found/.test(err instanceof Error ? err.message : String(err))) throw err;
  }
}

/**
 * Empties every folder of the container and keeps the container itself: its
 * hidden metadata plist is how the simulator ties the folder to the app.
 */
async function emptyContainer(udid: string, bundleId: string, container: string): Promise<void> {
  try {
    const entries = await readdir(container, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      await rm(join(container, entry.name), { recursive: true, force: true });
    }
    for (const folder of CONTAINER_SKELETON) {
      await mkdir(join(container, folder), { recursive: true });
    }
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    throw new FailureError(
      `Failed to clear the data container of ${bundleId} on ${udid}: ${error.message}`,
      {
        error_code: FAILURE_CODES.IOS_CLEAR_APP_DATA_FAILED,
        failure_stage: "ios_clear_app_data_empty_container",
        failure_area: "tool_server",
        error_kind: "unknown",
      },
      { cause: error }
    );
  }
}

export const iosImpl: PlatformImpl<ClearAppDataServices, ClearAppDataParams, ClearAppDataResult> = {
  requires: ["xcrun"],
  async handler(_services, { udid, bundleId, resetKeychain }): Promise<ClearAppDataResult> {
    const container = await dataContainer(udid, bundleId);
    await tolerateNothingToTerminate(
      simctl(udid, ["terminate", udid, bundleId], "ios_clear_app_data_terminate"),
      SIMCTL_NOTHING_TO_TERMINATE
    );
    await simctl(
      udid,
      ["privacy", udid, "reset", "all", bundleId],
      "ios_clear_app_data_privacy_reset"
    );
    await clearPreferences(udid, container.reported);
    await emptyContainer(udid, bundleId, container.resolved);
    if (!resetKeychain) return { bundleId, cleared: true };
    await simctl(udid, ["keychain", udid, "reset"], "ios_clear_app_data_keychain_reset");
    return { bundleId, cleared: true, keychainReset: true };
  },
};
