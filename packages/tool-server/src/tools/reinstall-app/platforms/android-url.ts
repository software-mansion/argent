import { FAILURE_CODES, FailureError, type InvokeToolOptions } from "@argent/registry";
import { adbShell, shellQuote } from "../../../utils/adb";
import { InvalidToolInputError } from "../../../utils/capability";
import { ensureDeps } from "../../../utils/check-deps";
import { argentCloudCommand } from "../../../utils/argent-cloud-bin";
import {
  cloudAndroidLeaseId,
  cloudAndroidUrlInstaller,
  endedCloudAndroidReason,
  type UrlInstall,
} from "../../../utils/cloud-android/leases";
import type { ReinstallAppResult } from "../types";
import { uninstallForReinstall } from "./android";

export interface ReinstallFromUrlParams {
  udid: string;
  bundleId: string;
  appUrl: string;
  sha256?: string;
}

const NOTHING_UNINSTALLED = "Nothing was uninstalled.";
const USE_APP_PATH = "download the APK and pass its path as `appPath`";

/** Refuses what the instance would refuse, without repeating the URL: it may be a presigned link. */
function assertFetchableUrl(appUrl: string): void {
  let url: URL | undefined;
  try {
    url = new URL(appUrl);
  } catch {
    // Reported below.
  }
  const problem = !url
    ? "is not a URL"
    : url.protocol !== "https:"
      ? "must be an https:// URL"
      : url.username || url.password
        ? "must not hold a user name or a password"
        : /\.(aab|apks)$/i.test(url.pathname)
          ? "names an app bundle, and only a single .apk can be installed"
          : undefined;
  if (problem) throw new InvalidToolInputError(`appUrl ${problem}. ${NOTHING_UNINSTALLED}`);
}

function installFailed(message: string, stage: string, cause?: unknown): FailureError {
  return new FailureError(
    message,
    {
      error_code: FAILURE_CODES.ANDROID_REINSTALL_INSTALL_FAILED,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "subprocess",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

/** The client's refusal, the package manager's output and the client's hint, as one sentence. */
function refusal(result: Extract<UrlInstall, { installed: false }>): string {
  return [result.message, result.output, result.hint && `Hint: ${result.hint}`]
    .filter(Boolean)
    .join(". ");
}

/**
 * Whether `bundleId` is installed for the current user. `pm list packages`
 * exits 0 for a package that is absent and fails when the package manager
 * does, so an empty listing is never a lookup that went wrong.
 */
async function isListed(udid: string, bundleId: string): Promise<boolean> {
  const out = await adbShell(udid, `pm list packages ${shellQuote(bundleId)}`, {
    timeoutMs: 15_000,
  });
  return out.split("\n").some((line) => line.trim() === `package:${bundleId}`);
}

/**
 * Where the installed `bundleId` lives. Every install moves the app to a new
 * directory, so a path that did not change means the package was not
 * installed again. Throws when the package manager names no path: that is a
 * failed lookup, not an absent app.
 */
async function installedPath(udid: string, bundleId: string): Promise<string> {
  const out = await adbShell(udid, `pm path ${shellQuote(bundleId)}`, { timeoutMs: 15_000 });
  const paths = out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("package:"));
  if (paths.length === 0) throw new Error(`\`pm path ${bundleId}\` printed no path`);
  return paths.join("\n");
}

/** A lookup that must succeed before the uninstall may run. */
async function beforeUninstall<T>(bundleId: string, lookup: Promise<T>): Promise<T> {
  try {
    return await lookup;
  } catch (err) {
    throw installFailed(
      `Could not read the state of ${bundleId} on the emulator: ${err instanceof Error ? err.message : String(err)}. ` +
        `${NOTHING_UNINSTALLED} Try again.`,
      "android_reinstall_url_lookup",
      err
    );
  }
}

/** A refusal that only says the new build cannot replace the installed `bundleId`: an uninstall resolves it. */
function conflictsWithInstalled(output: string, bundleId: string): boolean {
  if (!/INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(output)) return false;
  const escaped = bundleId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_.])${escaped}($|[^A-Za-z0-9_.])`).test(output);
}

/**
 * `reinstall-app` with `appUrl`: an Argent Cloud Android instance downloads
 * the APK itself (`argent-cloud install <lease> <url>`), so the file never
 * passes through this computer.
 *
 * With no file here, nothing about the APK can be read before the uninstall.
 * So while `bundleId` is installed, the URL is first installed over it: only
 * a URL the instance fetched, checked and installed as `bundleId` (or one the
 * package manager refused solely because of the installed build) gets the
 * app uninstalled, and is then installed again for the clean state.
 */
export async function reinstallFromUrl(
  params: ReinstallFromUrlParams,
  options?: InvokeToolOptions
): Promise<ReinstallAppResult> {
  const { udid, bundleId, appUrl, sha256 } = params;
  assertFetchableUrl(appUrl);
  const leaseId = cloudAndroidLeaseId(udid);
  if (leaseId === undefined) {
    const ended = endedCloudAndroidReason(udid);
    throw new InvalidToolInputError(
      `\`appUrl\` installs only on a running Argent Cloud Android emulator that \`boot-device\` started` +
        (ended ? `, and ${udid} no longer is one (${ended})` : `, and ${udid} is not one`) +
        `. For another device, ${USE_APP_PATH}. ${NOTHING_UNINSTALLED}`
    );
  }
  await ensureDeps(["adb"]);
  const installer = cloudAndroidUrlInstaller(udid, leaseId);
  const signal = options?.signal;
  if (!(await installer.supported(signal))) {
    throw installFailed(
      `This Argent's Argent Cloud client (\`${argentCloudCommand()}\`) does not install from a URL yet. ` +
        `Update Argent, or ${USE_APP_PATH}. ${NOTHING_UNINSTALLED}`,
      "android_reinstall_url_client_outdated"
    );
  }
  const install = () => installer.install(appUrl, { sha256, signal });

  const wasInstalled = await beforeUninstall(bundleId, isListed(udid, bundleId));
  if (wasInstalled) {
    const before = await beforeUninstall(bundleId, installedPath(udid, bundleId));
    const trial = await install();
    if (trial.installed) {
      if ((await beforeUninstall(bundleId, installedPath(udid, bundleId))) === before) {
        throw new InvalidToolInputError(
          `The APK at appUrl is not ${bundleId}: the emulator installed it, and ${bundleId} did not change. ` +
            `It is on the device under its own package name. Pass that name as bundleId. ${NOTHING_UNINSTALLED}`
        );
      }
    } else if (!conflictsWithInstalled(trial.output, bundleId)) {
      throw installFailed(
        `The emulator did not install the APK at appUrl over the installed ${bundleId}: ${refusal(trial)}. ` +
          NOTHING_UNINSTALLED +
          // Only a verdict of the package manager can be about the installed build.
          (trial.output
            ? ` If only the installed build stands in the way (an older version, for example), ${USE_APP_PATH}.`
            : ""),
        "android_reinstall_url_trial_install"
      );
    }
  }

  // A cancelled call would uninstall and then never start the install.
  signal?.throwIfAborted();
  await uninstallForReinstall(udid, bundleId);

  const gone = wasInstalled ? ` ${bundleId} was uninstalled before this install` : "";
  let result: UrlInstall;
  try {
    result = await install();
  } catch (err) {
    throw installFailed(
      `The install of the APK at appUrl did not finish: ${err instanceof Error ? err.message : String(err)}.` +
        (gone ? `${gone}, and whether it is on the device now is unknown.` : ""),
      "android_reinstall_url_install",
      err
    );
  }
  if (!result.installed) {
    throw installFailed(
      `The emulator did not install the APK at appUrl: ${refusal(result)}.` +
        (gone ? `${gone} and is gone.` : ""),
      "android_reinstall_url_install"
    );
  }
  if (!(await isListed(udid, bundleId))) {
    throw new InvalidToolInputError(
      `The APK at appUrl is not ${bundleId}: the emulator installed it, and ${bundleId} is not on the device. ` +
        `It is on the device under its own package name. Pass that name as bundleId.`
    );
  }
  return {
    reinstalled: true,
    bundleId,
    ...(result.warnings.length > 0 ? { warning: result.warnings.join(" ") } : {}),
  };
}
