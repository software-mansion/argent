import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { adbShell, runAdb, shellQuote } from "../../../utils/adb";
import { isInstalled } from "../../reinstall-app/platforms/android";
import type { UninstallAppParams, UninstallAppResult } from "../schema";

function uninstallFailure(message: string, stage: string, cause?: unknown): FailureError {
  return new FailureError(
    message,
    {
      error_kind: "subprocess",
      ...getFailureSignal(cause),
      error_code: FAILURE_CODES.ANDROID_UNINSTALL_APP_FAILED,
      failure_stage: stage,
      failure_area: "tool_server",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function adbUninstall(udid: string, bundleId: string): Promise<string> {
  try {
    const { stdout, stderr } = await runAdb(["-s", udid, "uninstall", bundleId], {
      timeoutMs: 30_000,
    });
    return `${stdout}\n${stderr}`.trim();
  } catch (err) {
    return errorText(err);
  }
}

async function stillInstalledAfter(udid: string, bundleId: string, adbOutput: string) {
  try {
    return await isInstalled(udid, bundleId);
  } catch (err) {
    throw uninstallFailure(
      `Could not check whether \`adb uninstall\` removed ${bundleId} from ${udid}, so the app may be gone. adb said: ${adbOutput}. The check failed: ${errorText(err)}`,
      "android_uninstall_app_check",
      err
    );
  }
}

interface InstalledCode {
  path: string;
  versionCode: number;
}

async function installedCode(udid: string, bundleId: string): Promise<InstalledCode | null> {
  try {
    const listing = await adbShell(
      udid,
      `pm list packages -f --show-versioncode -u ${shellQuote(bundleId)}`,
      { timeoutMs: 15_000 }
    );
    const suffix = `=${bundleId} versionCode:`;
    const line = listing.split("\n").find((l) => l.startsWith("package:") && l.includes(suffix));
    const match = line?.match(/^package:(.*)=\S+ versionCode:(\d+)/);
    return match ? { path: match[1]!, versionCode: Number(match[2]) } : null;
  } catch {
    return null;
  }
}

function isUnpackedPreinstalledCopy(path: string): boolean {
  return path.startsWith("/data/") && !path.endsWith("/base.apk");
}

function isUnpackedAgain(before: InstalledCode, after: InstalledCode): boolean {
  return (
    after.versionCode === before.versionCode &&
    isUnpackedPreinstalledCopy(before.path) &&
    isUnpackedPreinstalledCopy(after.path)
  );
}

function updateRemovedNote(
  bundleId: string,
  before: InstalledCode | null,
  after: InstalledCode | null
): string {
  const reverted = `${bundleId} is a system app, so Android removed only its update and it is back to the version preinstalled on the device`;
  if (before === null || after === null) {
    return `${reverted}. Android deletes its data when the update was a newer version.`;
  }
  return after.versionCode < before.versionCode
    ? `${reverted} (versionCode ${after.versionCode}, was ${before.versionCode}). Its data was deleted.`
    : `${reverted} (versionCode ${after.versionCode}, same as the update). Its data was kept.`;
}

export const androidImpl: PlatformImpl<
  Record<string, never>,
  UninstallAppParams,
  UninstallAppResult
> = {
  requires: ["adb"],
  async handler(_services, { udid, bundleId }) {
    if (!(await isInstalled(udid, bundleId))) return { uninstalled: false };
    const before = await installedCode(udid, bundleId);
    const output = await adbUninstall(udid, bundleId);
    if (await stillInstalledAfter(udid, bundleId, output)) {
      if (/^Success\r?$/m.test(output)) {
        const after = await installedCode(udid, bundleId);
        if (before && after && isUnpackedAgain(before, after)) {
          throw uninstallFailure(
            `${bundleId} is still on ${udid}: it is a system app with no update. Android unpacked the same preinstalled version (versionCode ${after.versionCode}) to /data again after \`adb uninstall\`, so the app and its data stay.`,
            "android_uninstall_app_preinstalled"
          );
        }
        return {
          uninstalled: false,
          updateRemoved: true,
          note: updateRemovedNote(bundleId, before, after),
        };
      }
      throw uninstallFailure(
        `${bundleId} is still on ${udid} after \`adb uninstall\`. A system app, an active device admin, or a device policy can block the uninstall. adb said: ${output}`,
        "android_uninstall_app_adb"
      );
    }
    return { uninstalled: true };
  },
};
