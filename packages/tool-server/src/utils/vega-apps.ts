/**
 * App lifecycle on every Vega device over adb, with the on-device `vlcm` (lifecycle)
 * and `vpm` (package manager) tools. Each operation is one shell round trip: the
 * `vega` CLI that the VVD used before costs about 1-2 s per call, a shell about 0.1 s.
 *
 * `appId` is the interactive component id from the package's manifest.toml (the
 * `….main` entry), the same id `vega device launch-app -a` takes.
 */
import { basename } from "node:path";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { shellQuote } from "./adb";
import { vegaPush, vegaShell } from "./vega-bridge";

function lifecycleError(stage: string, message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.VEGA_DEVICE_COMMAND_FAILED,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: "subprocess",
  });
}

function notInstalledError(stage: string, appId: string): FailureError {
  return new FailureError(
    `${appId} is not installed on the device. Install it with \`reinstall-app\` and retry.`,
    {
      error_code: FAILURE_CODES.VEGA_DEVICE_COMMAND_FAILED,
      failure_stage: stage,
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

// Sets `$pkg` to the package id of the component in `$a`. `vpm info --package`
// prints the package record, whose first line is `id: <package id>`; for a component
// that is not installed it says "no info available". Any other reply ends the script
// with a lookup failure, so an unreadable state never passes as "not installed".
const PACKAGE_OF_APP =
  `info=$(vpm info "$a" --package 2>&1); ` +
  `pkg=$(printf '%s\n' "$info" | sed -n 's/^id:[[:space:]]*//p' | head -n 1); ` +
  `if [ -z "$pkg" ]; then case "$info" in ` +
  `*"no info available"*) echo argent-not-installed ;; ` +
  `*) printf 'argent-lookup-failed: %s\n' "$info" ;; esac; exit 0; fi`;

function checkLookup(stage: string, appId: string, out: string): void {
  const failed = /argent-lookup-failed: ([\s\S]*)/.exec(out);
  if (failed) {
    throw lifecycleError(stage, `vpm info could not read ${appId}: ${failed[1]!.trim()}`);
  }
}

// The on-device automation toolkit (the accessibility server `describe` reads, on
// device port 8383) stays off until this flag file exists, and it reads the flag at
// app launch, so every launch creates it first. Best effort: a failure here must not
// stop the launch.
const ENABLE_TOOLKIT = "touch /tmp/automation-toolkit.enable 2>/dev/null";

const LAUNCH = `vlcm launch-app "orpheus://$a" 2>&1; echo "argent-rc=$?"`;

function launchFailed(out: string): boolean {
  return !/argent-rc=0\s*$/.test(out.trim());
}

export async function vegaLaunchApp(serial: string, appId: string): Promise<void> {
  const out = await vegaShell(serial, `a=${shellQuote(appId)}; ${ENABLE_TOOLKIT}; ${LAUNCH}`, {
    timeoutMs: 60_000,
  });
  if (launchFailed(out)) {
    throw lifecycleError("vega_launch_app", `vlcm launch-app failed for ${appId}: ${out.trim()}`);
  }
}

// `vlcm terminate-app` returns before the app's process is gone, and a launch in that
// window fails. Wait up to about 5 s for `vlcm list` to stop showing the component.
const WAIT_UNTIL_GONE =
  `i=0; while [ $i -lt 20 ] && vlcm list --app-id "$a" 2>/dev/null | grep -qF "$a"; ` +
  `do sleep 0.25; i=$((i + 1)); done`;

/**
 * Stop every process of the app's package, and wait until it is gone, so a
 * `launch-app` right after it starts the app. Resolves `false` when the app is not
 * installed, which callers treat as nothing to terminate.
 */
export async function vegaTerminateApp(serial: string, appId: string): Promise<boolean> {
  // `vlcm terminate-app` exits non-zero when nothing of the package runs, which is
  // the state we want, so its status is not checked.
  const out = await vegaShell(
    serial,
    `a=${shellQuote(appId)}; ${PACKAGE_OF_APP}; ` +
      `vlcm terminate-app --pkg-id "$pkg" >/dev/null 2>&1; ${WAIT_UNTIL_GONE}; ` +
      `echo argent-terminated`,
    { timeoutMs: 40_000 }
  );
  if (out.includes("argent-not-installed")) return false;
  checkLookup("vega_terminate_app", appId, out);
  if (!out.includes("argent-terminated")) {
    throw lifecycleError("vega_terminate_app", `vlcm terminate-app did not run: ${out.trim()}`);
  }
  return true;
}

/** Terminate (if running) and launch again, in one round trip. */
export async function vegaRestartApp(serial: string, appId: string): Promise<void> {
  const out = await vegaShell(
    serial,
    `a=${shellQuote(appId)}; ${PACKAGE_OF_APP}; ${ENABLE_TOOLKIT}; ` +
      `vlcm terminate-app --pkg-id "$pkg" >/dev/null 2>&1; ${WAIT_UNTIL_GONE}; ${LAUNCH}`,
    { timeoutMs: 90_000 }
  );
  if (out.includes("argent-not-installed")) throw notInstalledError("vega_restart_app", appId);
  checkLookup("vega_restart_app", appId, out);
  if (launchFailed(out)) {
    throw lifecycleError("vega_restart_app", `vlcm launch-app failed for ${appId}: ${out.trim()}`);
  }
}

/**
 * Remove the package the `.vpkg` holds, then install it: the clean-wipe semantics of
 * the iOS and Android branches. The package id comes from the file itself
 * (`vpm print --id`), so a stale install of the same package goes even when the
 * caller's `bundleId` names another component.
 */
export async function vegaReinstallApp(serial: string, vpkgPath: string): Promise<void> {
  // `/tmp`: writable by the unprivileged developer shell, unlike `/data/local/tmp`,
  // which not every Vega image has.
  const devicePath = `/tmp/argent-${process.hrtime.bigint()}-${basename(vpkgPath)}`;
  await vegaPush(serial, vpkgPath, devicePath, { timeoutMs: 180_000 });
  let out: string;
  try {
    out = await vegaShell(
      serial,
      `p=${shellQuote(devicePath)}; trap 'rm -f "$p"' EXIT; ` +
        `id=$(vpm print "$p" --id 2>&1); ` +
        `case "$id" in *[!A-Za-z0-9._-]*|"") printf 'argent-no-id: %s\n' "$id"; exit 0 ;; esac; ` +
        `vpm uninstall "$id" >/dev/null 2>&1; vpm install "$p" --force 2>&1; echo "argent-rc=$?"`,
      { timeoutMs: 240_000 }
    );
  } catch (err) {
    // The shell never reached its `trap`, so the pushed file may still be there.
    await vegaShell(serial, `rm -f ${shellQuote(devicePath)}`, { timeoutMs: 10_000 }).catch(
      () => {}
    );
    throw err;
  }
  const noId = /argent-no-id: ([\s\S]*)/.exec(out);
  if (noId) {
    throw lifecycleError(
      "vega_reinstall_app",
      `vpm print could not read the package id of ${basename(vpkgPath)}: ${noId[1]!.trim()}`
    );
  }
  // `vpm install` prints one result line per phase ("Installing/Updating '…'
  // ...success", "Activating '…' ...failed"), so a later phase can fail after an
  // earlier `...success`: require a success marker, no failed one, and status 0.
  if (
    !/argent-rc=0\s*$/.test(out.trim()) ||
    !/\.\.\.\s*success\b/i.test(out) ||
    /\.\.\.\s*failed\b/i.test(out)
  ) {
    throw lifecycleError(
      "vega_reinstall_app",
      `vpm install failed: ${out.replace(/argent-rc=\d+\s*$/, "").trim()}`
    );
  }
}
