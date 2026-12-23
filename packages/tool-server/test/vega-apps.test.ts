/**
 * The Vega app lifecycle runs each operation as one on-device shell script. These
 * tests run the real scripts under a local `/bin/sh`, with stand-ins for the
 * device's `vpm` and `vlcm` on PATH, so the shell logic itself is what passes or
 * fails: package lookup, the not-installed path, exit-status parsing and cleanup.
 */
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getFailureSignal } from "@argent/registry";

const execFileAsync = promisify(execFile);

let bin = "";
let calls = "";
const vegaPush = vi.fn(async (..._a: unknown[]) => {});
vi.mock("../src/utils/vega-bridge", () => ({
  vegaShell: async (_serial: string, script: string) => {
    const { stdout } = await execFileAsync("/bin/sh", ["-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls },
    });
    return stdout;
  },
  vegaPush: (...a: unknown[]) => vegaPush(...a),
}));

import {
  vegaLaunchApp,
  vegaReinstallApp,
  vegaRestartApp,
  vegaTerminateApp,
} from "../src/utils/vega-apps";

// `com.example.app.main` is installed, in package `com.example.app`. `vlcm
// launch-app` exits with $LAUNCH_RC (0 by default); `vpm install` prints
// $INSTALL_OUT. Every call is appended to $CALLS.
const VPM = `#!/bin/sh
echo "vpm $*" >> "$CALLS"
case "$1" in
  info) [ -n "$VPM_BROKEN" ] && { echo "vpm: cannot connect to the package manager" >&2; exit 1; }
        [ "$2" = com.example.app.main ] || { echo "vpm: '$2': no info available" >&2; exit 248; }
        printf 'id:           com.example.app\\ntitle:\\n\\tvalue: Example\\n' ;;
  print) [ -n "$VPM_BROKEN" ] && { echo "vpm: bad package" >&2; exit 1; }; echo com.example.app ;;
  uninstall) exit 0 ;;
  install) printf '%b\\n' "\${INSTALL_OUT:-Installing/Updating '$2' ...success}" ;;
esac
`;
// Stands in for `touch`, so the toolkit flag is recorded instead of created on this host.
const TOUCH = `#!/bin/sh
echo "touch $*" >> "$CALLS"
`;
// After `terminate-app`, `list` keeps showing the app for two more calls, as the
// device does while the process exits.
const VLCM = `#!/bin/sh
echo "vlcm $*" >> "$CALLS"
left="$CALLS.left"
case "$1" in
  launch-app) exit "\${LAUNCH_RC:-0}" ;;
  terminate-app) echo 2 > "$left" ;;
  list) n=$(cat "$left" 2>/dev/null || echo 0)
        [ "$n" -gt 0 ] && { echo "com.example.app.main I 42"; echo $((n - 1)) > "$left"; } ;;
esac
exit 0
`;

async function recorded(): Promise<string[]> {
  return (await readFile(calls, "utf-8").catch(() => "")).split("\n").filter(Boolean);
}

beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "vega-apps-bin-"));
  await writeFile(join(bin, "vpm"), VPM);
  await writeFile(join(bin, "vlcm"), VLCM);
  await writeFile(join(bin, "touch"), TOUCH);
  for (const tool of ["vpm", "vlcm", "touch"]) await chmod(join(bin, tool), 0o755);
});

afterAll(async () => {
  await rm(bin, { recursive: true, force: true });
});

beforeEach(async () => {
  calls = join(bin, `calls-${process.hrtime.bigint()}`);
  delete process.env.LAUNCH_RC;
  delete process.env.INSTALL_OUT;
  delete process.env.VPM_BROKEN;
  vegaPush.mockClear();
});

describe("vegaLaunchApp", () => {
  it("enables the automation toolkit, then launches the component by its orpheus URI", async () => {
    await vegaLaunchApp("S", "com.example.app.main");
    expect(await recorded()).toEqual([
      "touch /tmp/automation-toolkit.enable",
      "vlcm launch-app orpheus://com.example.app.main",
    ]);
  });

  it("fails with vlcm's output when the launch exits non-zero", async () => {
    process.env.LAUNCH_RC = "3";
    await expect(vegaLaunchApp("S", "com.example.app.main")).rejects.toThrow(
      /vlcm launch-app failed for com\.example\.app\.main/
    );
  });

  it("keeps a hostile app id a single shell word", async () => {
    await vegaLaunchApp("S", "x'; echo pwned > /dev/null; '").catch(() => {});
    expect((await recorded()).at(-1)).toBe(
      "vlcm launch-app orpheus://x'; echo pwned > /dev/null; '"
    );
  });
});

describe("vegaTerminateApp", () => {
  it("terminates by the package id that vpm reports, and waits until the app is gone", async () => {
    // A launch-app right after it fails while the process still exits.
    await expect(vegaTerminateApp("S", "com.example.app.main")).resolves.toBe(true);
    expect((await recorded()).filter((c) => c.startsWith("vlcm"))).toEqual([
      "vlcm terminate-app --pkg-id com.example.app",
      "vlcm list --app-id com.example.app.main",
      "vlcm list --app-id com.example.app.main",
      "vlcm list --app-id com.example.app.main",
    ]);
  });

  it("fails, instead of reporting nothing to terminate, when vpm cannot answer", async () => {
    process.env.VPM_BROKEN = "1";
    await expect(vegaTerminateApp("S", "com.example.app.main")).rejects.toThrow(
      /vpm info could not read .*cannot connect/
    );
    expect((await recorded()).some((c) => c.startsWith("vlcm"))).toBe(false);
  });

  it("reports an app that is not installed without calling vlcm", async () => {
    await expect(vegaTerminateApp("S", "com.example.other.main")).resolves.toBe(false);
    expect((await recorded()).some((c) => c.startsWith("vlcm"))).toBe(false);
  });
});

describe("vegaRestartApp", () => {
  it("terminates, waits until the process is gone, then launches", async () => {
    await vegaRestartApp("S", "com.example.app.main");
    expect((await recorded()).filter((c) => c.startsWith("vlcm"))).toEqual([
      "vlcm terminate-app --pkg-id com.example.app",
      "vlcm list --app-id com.example.app.main",
      "vlcm list --app-id com.example.app.main",
      "vlcm list --app-id com.example.app.main",
      "vlcm launch-app orpheus://com.example.app.main",
    ]);
  });

  it("fails as not found instead of reporting a restart of an app that is not installed", async () => {
    const err = await vegaRestartApp("S", "com.example.other.main").catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_kind).toBe("not_found");
    expect((await recorded()).some((c) => c.startsWith("vlcm"))).toBe(false);
  });

  it("fails when the relaunch fails", async () => {
    process.env.LAUNCH_RC = "1";
    await expect(vegaRestartApp("S", "com.example.app.main")).rejects.toThrow(/launch-app failed/);
  });
});

describe("vegaReinstallApp", () => {
  it("pushes the vpkg, removes its package, then installs it", async () => {
    await vegaReinstallApp("S", "/host/dir/app.vpkg");
    const devicePath = vegaPush.mock.calls[0]?.[2] as string;
    expect(devicePath).toMatch(/^\/tmp\/argent-\d+-app\.vpkg$/);
    expect(await recorded()).toEqual([
      `vpm print ${devicePath} --id`,
      "vpm uninstall com.example.app",
      `vpm install ${devicePath} --force`,
    ]);
  });

  it("fails without uninstalling anything when the vpkg has no readable package id", async () => {
    process.env.VPM_BROKEN = "1";
    await expect(vegaReinstallApp("S", "/host/app.vpkg")).rejects.toThrow(
      /could not read the package id of app\.vpkg/
    );
    expect((await recorded()).some((c) => c.startsWith("vpm uninstall"))).toBe(false);
  });

  it("fails when a later install phase fails after an earlier success", async () => {
    process.env.INSTALL_OUT = "Installing/Updating 'x' ...success\\nActivating 'x' ...failed";
    await expect(vegaReinstallApp("S", "/host/app.vpkg")).rejects.toThrow(/vpm install failed/);
  });
});
