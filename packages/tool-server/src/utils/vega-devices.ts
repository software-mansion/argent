import { FAILURE_CODES, FailureError } from "@argent/registry";
import { runVegaDevice, resolveVegaBinary } from "./vega-cli";
import { listVvdImages } from "./vega-sdk";
import { listRunningVvds } from "./vega-process";
import { parseAdbDevices } from "./adb";
import { vegaDeviceId } from "./device-info";
import { resolveVegaBridge, vegaRun, vegaShell } from "./vega-bridge";

// `list-devices` is `alwaysLoad`, so these probes must stay short even against a
// wedged VVD (the interactive Vega tools keep their own, longer timeouts). A healthy
// VVD answers the adb probe in ~0.2 s. When the probe fails, `vega device info`
// recovers the identity; the worst case (two `ps` probes + the adb probe + info ≈
// 18 s) must stay under list-devices' BRANCH_DEADLINE_MS (25 s). The accounting and
// the test that guards it live in list-devices.ts.
export const VEGA_DISCOVERY_PROBE_TIMEOUT_MS = 4_000;
export const VEGA_DISCOVERY_INFO_TIMEOUT_MS = 4_000;

/**
 * A Vega device as surfaced to `list-devices`: a Vega Virtual Device, whether or not
 * it is running (kind `vvd`), or a running Vega device on an adb transport (kind
 * `device`).
 *
 * `serial` is the id an agent passes as `udid`: the runtime host id (`amazon-…`) of
 * a *running* VVD, `null` for a stopped one, or `vega-<adb serial>` for a device.
 * `vvdImage` is the SDK image name to pass to `boot-device` (VVD only). `simulated` is
 * set for a VVD only: over adb, a cloud-hosted Vega device and Fire TV hardware look
 * the same.
 */
export interface VegaDevice {
  platform: "vega";
  serial: string | null;
  vvdImage: string | null;
  kind: "vvd" | "device";
  state: "running" | "stopped";
  product: string | null;
  profile: string | null;
  buildDescription: string | null;
  simulated?: boolean;
}

interface VegaInfo {
  idme?: string;
  os?: string;
  hostname?: string;
  architecture?: string;
  profile?: string;
  product?: string;
  buildDescription?: string;
  simulated?: boolean;
  inDeveloperMode?: boolean;
}

/**
 * A running VVD auto-registers on adb as an `emulator-XXXX` transport, so a single
 * VVD otherwise surfaces in `list-devices` twice — as `platform:"android"` and as
 * `platform:"vega"`. Dropping the Android rows whose serial resolved to a VVD leaves
 * it under `platform:"vega"` only; standalone emulators aren't in the set.
 */
export function filterVvdShadowsFromAndroid<T extends { serial: string }>(
  androidDevices: readonly T[],
  vvdAdbSerials: ReadonlySet<string>
): T[] {
  return androidDevices.filter((d) => !vvdAdbSerials.has(d.serial));
}

// Prints one marker line on a running VVD: its runtime host id (`amazon-…`, the id
// `vega device list` shows), product, and build, from /etc/platform-info and
// /etc/os-release.
const VVD_PROBE =
  "( . /etc/platform-info; . /etc/os-release; " +
  'printf "VVD|%s|%s|%s\\n" "$(hostname)" "$PRODUCT_NAME" "$BUILD_DESC" )';

interface VvdIdentity {
  serial: string;
  product: string | null;
  profile: string | null;
  buildDescription: string | null;
  simulated: boolean;
}

function parseVvdProbe(stdout: string): VvdIdentity | null {
  const line = stdout.split("\n").find((l) => l.startsWith("VVD|"));
  if (!line) return null;
  const [, serial = "", product = "", build = ""] = line.trim().split("|");
  if (!serial) return null;
  return {
    serial,
    product: product || null,
    profile: null,
    buildDescription: build || null,
    simulated: true,
  };
}

// The `amazon-…` id and the build of one running VVD, read over adb from
// `emulator-<port>`. That serial names this VVD's own transport, so a stray
// `adb connect` to it does not matter.
async function probeVvd(port: number): Promise<VvdIdentity | null> {
  const out = await vegaShell(`emulator-${port}`, VVD_PROBE, {
    timeoutMs: VEGA_DISCOVERY_PROBE_TIMEOUT_MS,
  }).catch(() => "");
  return parseVvdProbe(out);
}

async function readVegaInfo(): Promise<VvdIdentity | null> {
  try {
    // `runVegaDevice` pins `-d emulator-<port>`; without it `device info` returns an
    // empty `{idme:"", os:"unknown", …}` device when the VVD has a 2nd adb transport.
    const { stdout } = await runVegaDevice(["info"], { timeoutMs: VEGA_DISCOVERY_INFO_TIMEOUT_MS });
    const info = JSON.parse(stdout) as VegaInfo;
    if (!info.hostname) return null;
    return {
      serial: info.hostname,
      product: info.product ?? null,
      profile: info.profile ?? null,
      buildDescription: info.buildDescription ?? null,
      simulated: info.simulated ?? true,
    };
  } catch {
    return null;
  }
}

/** Discover Vega devices for `list-devices`. Returns [] when the Vega CLI is absent. */
export async function listVegaDevices(): Promise<VegaDevice[]> {
  if (!(await resolveVegaBinary())) return [];

  // The process table is the authoritative running-VVD signal. Each running VVD is
  // probed over adb, which is about 1.4 s faster than `vega device list` plus
  // `vega device info`. If the probe gets no answer (e.g. the adb transport is not up
  // yet), `vega device info` reads the identity; it can describe only a single VVD.
  const vvds = await listRunningVvds();
  const identities = await Promise.all(vvds.map((v) => probeVvd(v.port)));
  if (vvds.length === 1 && !identities[0]) identities[0] = await readVegaInfo();

  // The stopped list is the installed SDK images minus the running ones. A VVD runs
  // from a binary inside its image directory, so its command line names the image.
  // Else `info.profile` (recovery path only) or the sole installed image gives it.
  //
  // When none of these holds, the image genuinely can't be confirmed: return `null`
  // rather than a guess, so a row never advertises a `vvdImage` that `boot-device`
  // cannot start. The running image may then also appear in the stopped list; that is
  // safe because a non-force `boot-device` rejects unless it can positively confirm
  // the running image.
  const installedImages = await listVvdImages();
  const installedNames = new Set(installedImages.map((i) => i.name));
  const resolveVvdImageName = (command: string, profile: string | null): string | null => {
    const fromPath = installedImages.find((img) => command.includes(`${img.path}/`));
    if (fromPath) return fromPath.name;
    if (profile && installedNames.has(profile)) return profile;
    if (installedImages.length === 1) return installedImages[0]!.name;
    return null;
  };

  const connected: VegaDevice[] = [];
  vvds.forEach((vvd, i) => {
    const id = identities[i];
    if (!id) return;
    const vvdImage = resolveVvdImageName(vvd.command, id.profile);
    connected.push({
      platform: "vega",
      serial: id.serial,
      vvdImage,
      kind: "vvd",
      state: "running",
      product: id.product,
      profile: id.profile ?? vvdImage,
      buildDescription: id.buildDescription,
      simulated: id.simulated,
    });
  });

  const connectedImages = new Set(connected.filter((d) => d.vvdImage).map((d) => d.vvdImage));
  const stopped: VegaDevice[] = installedImages
    .filter((img) => !connectedImages.has(img.name))
    .map((img): VegaDevice => ({
      platform: "vega",
      serial: null,
      vvdImage: img.name,
      kind: "vvd",
      state: "stopped",
      product: null,
      profile: img.name,
      buildDescription: null,
      simulated: true,
    }));

  return [...connected, ...stopped];
}

/**
 * Budget for resolving the `amazon-` runtime serial of the running VVD — e.g. right
 * after `boot-device` starts it, when its adb transport can take a moment to come
 * up.
 *
 * It gates whether to START another attempt and never cancels an in-flight
 * `listVegaDevices()`, which can itself take ~18s, so the true ceiling is the budget
 * plus one attempt. That is fine off the `list-devices` hot path: a healthy VVD is
 * found in the first attempt or two, so the budget only caps the unhappy path.
 */
const RESOLVE_VVD_SERIAL_BUDGET_MS = 15_000;

export async function resolveRunningVvdSerial(): Promise<string> {
  const deadline = Date.now() + RESOLVE_VVD_SERIAL_BUDGET_MS;
  // Enforced after a miss only: sleep + retry while time remains. The first attempt
  // always runs and none starts past the deadline, so the loop header needs no check.
  for (let attempt = 0; attempt < 5; attempt++) {
    const vvd = (await listVegaDevices()).find((d) => d.state === "running" && d.serial);
    if (vvd?.serial) return vvd.serial;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new FailureError(
    "Vega Virtual Device is running, but its runtime id (`amazon-…`) could not be read " +
      "over adb or from `vega device info`.",
    {
      error_code: FAILURE_CODES.VEGA_BOOT_TIMEOUT,
      failure_stage: "vega_resolve_running_serial",
      failure_area: "tool_server",
      error_kind: "timeout",
    }
  );
}

// Bounds for finding Vega devices on adb transports. The probes run concurrently,
// so the branch costs one `devices` call plus one probe; both are below the VVD
// branch's worst case, which runs alongside (see list-devices.ts).
export const VEGA_ADB_DEVICES_TIMEOUT_MS = 5_000;
export const VEGA_ADB_PROBE_TIMEOUT_MS = 5_000;

// Prints one marker line on a Vega OS image and nothing elsewhere (an Android
// device has no `vlcm`). The values come from /etc/platform-info and /etc/os-release.
const VEGA_ADB_PROBE =
  "[ -x /usr/bin/vlcm ] && [ -r /etc/platform-info ] && " +
  "( . /etc/platform-info; . /etc/os-release; " +
  'printf "VEGA|%s|%s\\n" "$PRODUCT_NAME" "$BUILD_DESC" )';

function parseVegaAdbProbe(stdout: string): { product: string; build: string } | null {
  const line = stdout.split("\n").find((l) => l.startsWith("VEGA|"));
  if (!line) return null;
  const [, product = "", build = ""] = line.trim().split("|");
  return { product, build };
}

/**
 * Vega devices on adb transports other than the local VVD (`emulator-<port>`, which
 * `listVegaDevices` lists): Fire TV hardware on USB or `adb connect`, or a Vega
 * device whose adb server is forwarded to this host. Needs only an adb-protocol
 * client, not the Vega SDK.
 */
export async function listVegaAdbDevices(): Promise<VegaDevice[]> {
  if (!(await resolveVegaBridge())) return [];
  const { stdout } = await vegaRun(["devices"], { timeoutMs: VEGA_ADB_DEVICES_TIMEOUT_MS });
  const candidates = parseAdbDevices(stdout).filter(
    (d) => d.state === "device" && !d.serial.startsWith("emulator-")
  );
  const rows = await Promise.all(
    candidates.map(async ({ serial }): Promise<VegaDevice | null> => {
      const probe = parseVegaAdbProbe(
        await vegaShell(serial, VEGA_ADB_PROBE, { timeoutMs: VEGA_ADB_PROBE_TIMEOUT_MS }).catch(
          () => ""
        )
      );
      if (!probe) return null;
      return {
        platform: "vega",
        serial: vegaDeviceId(serial),
        vvdImage: null,
        kind: "device",
        state: "running",
        product: probe.product || null,
        profile: null,
        buildDescription: probe.build || null,
      };
    })
  );
  return rows.filter((d): d is VegaDevice => d !== null);
}
