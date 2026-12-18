import { FAILURE_CODES, wrapFailure } from "@argent/registry";
import { uninstallApp } from "./devicectl";
import { TEAM_OVERRIDE_HINT } from "./runner-signing";

/**
 * Apple caps the apps a phone holds under free (Personal Team) developer
 * profiles. The runner takes two slots: the UI-test runner and its host app.
 */
const FREE_PROFILE_LIMIT = "maximum number of installed apps using a free developer profile";

export function isFreeProfileLimit(text: string): boolean {
  return text.toLowerCase().includes(FREE_PROFILE_LIMIT);
}

/**
 * Bundle IDs of the apps that hold the slots. Xcode prints them after the cap
 * text inside `{( ... )}`, each quoted with its team prefix.
 */
function appsHoldingSlots(text: string): string[] {
  const blocks = [...text.matchAll(/free developer profile[^\n]*?\{\(([\s\S]*?)\)\}/gi)];
  const ids = blocks.flatMap(([, block]) =>
    [...block!.matchAll(/"(?:[A-Z0-9]{10}\.)?([^"]+)"/g)].map(([, id]) => id!)
  );
  return [...new Set(ids)];
}

/** A runner app: the host app, or the UI-test runner that adds `.uitests.xctrunner`. */
const RUNNER_APP = /^(com\.argent\.runner\.t[a-z0-9]+)(?:\.uitests\.xctrunner)?$/i;

function runnerHostOf(bundleId: string): string | null {
  return RUNNER_APP.exec(bundleId)?.[1] ?? null;
}

/** Both apps of each other team whose runner holds a slot. */
export function leftoverRunnerApps(text: string, ownAppBundleId: string): string[] {
  const hosts = new Set(
    appsHoldingSlots(text)
      .map(runnerHostOf)
      .filter(
        (host): host is string => !!host && host.toLowerCase() !== ownAppBundleId.toLowerCase()
      )
  );
  return [...hosts].flatMap((host) => [`${host}.uitests.xctrunner`, host]);
}

/**
 * Uninstall runners other teams left on the phone. They are Argent's own apps,
 * and a later run under their team installs them again.
 */
export async function removeLeftoverRunners(udid: string, apps: readonly string[]): Promise<void> {
  for (const app of apps) {
    try {
      await uninstallApp(udid, app);
    } catch (error) {
      throw wrapFailure(
        error,
        {
          error_code: FAILURE_CODES.IOS_DEVICECTL_COMMAND_FAILED,
          failure_stage: "ios_device_remove_leftover_runner",
          failure_area: "tool_server",
          error_kind: "subprocess",
        },
        `The iPhone's free developer profile has no slot for Argent's UI-test runner, and ` +
          `uninstalling ${app}, a runner another team left there, failed: ${(error as Error).message}`
      );
    }
  }
}

/**
 * The error for a runner the cap kept off the phone, or null for other
 * failures. `removed` lists the leftover runners already uninstalled for it.
 */
export function freeProfileLimitMessage(
  text: string,
  options: { udid: string; logPath: string; ownAppBundleId: string; removed: readonly string[] }
): string | null {
  if (!isFreeProfileLimit(text)) return null;
  const own = options.ownAppBundleId.toLowerCase();
  // Deleting the own runner frees nothing: the next run installs it again.
  const holders = appsHoldingSlots(text).filter((id) => runnerHostOf(id)?.toLowerCase() !== own);
  return [
    "The iPhone's free developer profile has no slot for Argent's UI-test runner.",
    options.removed.length > 0
      ? `Argent removed the runners other teams left there (${options.removed.join(", ")}), and that was not enough.`
      : "",
    holders.length > 0 ? `The slots hold ${holders.join(", ")}.` : "",
    "Delete an app the user picks, on the phone or with " +
      `xcrun devicectl device uninstall app --device ${options.udid} <bundle-id>, ` +
      `or sign under a paid team. ${TEAM_OVERRIDE_HINT}`,
    `Log: ${options.logPath}`,
  ]
    .filter(Boolean)
    .join(" ");
}
