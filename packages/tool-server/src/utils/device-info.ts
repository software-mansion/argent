import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { DeviceInfo, DeviceKind, Platform } from "@argent/registry";
import { InvalidToolInputError } from "./capability";
import { HARMONY_DISABLED_REASON, isHarmonyEnabled } from "./harmony-flag";
import {
  EXTERNAL_PREFIX,
  externalNativeId,
  isIosPhysicalUdid,
  nativeIdPlatform,
} from "./external-devices";
import { trackedMacosAppKind } from "./macos-app-kind";

/**
 * Everything here classifies by shape because `xcrun simctl list` and `adb
 * devices` are slow enough that listing on every hot tool call would dominate
 * its latency.
 *
 * The iOS-or-Android half is {@linkcode nativeIdPlatform}, in the contract
 * package, so `argent providers check` can ask the same question without a
 * second copy of the UDID shape. The prefixes below stay here, they name device
 * shapes the contract has no business knowing about.
 */

/**
 * True when `udid` has the modern physical-iPhone UDID shape: 8 hex digits, a
 * dash, then 16 hex digits (e.g. `00008110-000978540290401E`). Distinct from
 * both the simulator UUID shape and every known Android serial form, so it is
 * safe to classify by shape on the hot path.
 *
 * Re-exported from the contract package, which owns the regex because
 * {@linkcode nativeIdPlatform} needs it too. Legacy 40-hex UDIDs (A11 hardware
 * and older) are unsupported there for the reason recorded alongside it: 40
 * bare hex characters are ambiguous with Android serials. Age alone would not
 * settle it, the A10 iPad 6th and 7th generations carry a 40-hex UDID and do
 * run iPadOS 17, the floor for the CoreDevice (`devicectl`) tooling this
 * backend is built on.
 */
export { isIosPhysicalUdid };

/**
 * Prefix on device ids that route through `sim-remote` to a remote iOS
 * simulator. The UUID after it has the same shape as a local iOS UDID, so the
 * prefix is the only thing telling the two apart.
 */
const REMOTE_PREFIX = "remote:";

export function stripRemotePrefix(id: string): string {
  return id.startsWith(REMOTE_PREFIX) ? id.slice(REMOTE_PREFIX.length) : id;
}

export function withRemotePrefix(udid: string): string {
  return udid.startsWith(REMOTE_PREFIX) ? udid : `${REMOTE_PREFIX}${udid}`;
}

export const CHROMIUM_ID_PREFIX = "chromium-cdp-";

/**
 * A native Mac app is a device of its own: `macos-app-<bundle id>`. The bundle
 * id names one app, so the id stays the same across restarts of the process.
 */
export const MACOS_APP_ID_PREFIX = "macos-app-";

/**
 * `vega device list` reports VVD / Fire-TV serials as `amazon-<id>` (e.g.
 * `amazon-4a27df03c9777152`). No known Android adb serial starts with it, but
 * `ro.serialno` is vendor-defined, so a colliding Android serial would be
 * misrouted to the Vega paths.
 */
const VEGA_SERIAL_PREFIX = "amazon-";

/**
 * argent-minted id of a Vega device driven over adb: `vega-<adb serial>`, e.g.
 * `vega-G4N33M03351600UC` for a Fire TV on USB or `vega-192.168.1.20:5555` after
 * `adb connect`. The local VVD keeps its `amazon-` id.
 */
const VEGA_DEVICE_ID_PREFIX = "vega-";

export function vegaDeviceId(adbSerial: string): string {
  return `${VEGA_DEVICE_ID_PREFIX}${adbSerial}`;
}

/** The adb serial behind a `vega-<serial>` id, or null for any other id (the VVD included). */
export function vegaDeviceSerial(udid: string): string | null {
  if (!udid.startsWith(VEGA_DEVICE_ID_PREFIX)) return null;
  const serial = udid.slice(VEGA_DEVICE_ID_PREFIX.length);
  return serial.length > 0 ? serial : null;
}

/** argent-minted HarmonyOS id prefix, as `chromium-cdp-` is. */
export const HARMONY_ID_PREFIX = "harmony-";

/**
 * Marks an emulator instance (what `Emulator -start` boots) as opposed to an
 * `hdc` connect key (what `uitest` drives); an instance name could be spelled
 * like a serial, so the id carries the distinction. A running emulator is
 * listed as both, like an AVD and its adb serial.
 */
export const HARMONY_EMULATOR_ID_PREFIX = "harmony-emulator-";

export function assertHarmonyEnabled(): void {
  if (isHarmonyEnabled()) return;
  throw new InvalidToolInputError(`${HARMONY_DISABLED_REASON}.`, {
    error_code: FAILURE_CODES.HARMONY_DISABLED,
    failure_stage: "harmony_flag",
    error_kind: "unsupported",
  });
}

export function harmonyEmulatorId(instanceName: string): string {
  return `${HARMONY_EMULATOR_ID_PREFIX}${instanceName}`;
}

export function harmonyDeviceId(connectKey: string): string {
  return `${HARMONY_ID_PREFIX}${connectKey}`;
}

/** Strips exactly one prefix; any other id passes through and fails as an unknown instance. */
export function harmonyInstanceName(udid: string): string {
  return udid.startsWith(HARMONY_EMULATOR_ID_PREFIX)
    ? udid.slice(HARMONY_EMULATOR_ID_PREFIX.length)
    : udid;
}

/**
 * The connect key behind a `harmony-<key>` id. Every path that drives a
 * HarmonyOS device goes through here, so it also enforces the `harmonyos`
 * flag. An instance id is refused: a flow step reaches here without the HTTP
 * capability gate.
 */
export function harmonyConnectKey(udid: string): string {
  assertHarmonyEnabled();
  if (udid.startsWith(HARMONY_EMULATOR_ID_PREFIX)) {
    throw new FailureError(
      `"${udid}" names a HarmonyOS emulator instance, not a device to drive. Start it with ` +
        "boot-device and drive the `harmony-<connectKey>` id that returns.",
      {
        error_code: FAILURE_CODES.HARMONY_DEVICE_ID_INVALID,
        failure_stage: "harmony_connect_key",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  return udid.startsWith(HARMONY_ID_PREFIX) ? udid.slice(HARMONY_ID_PREFIX.length) : udid;
}

/** Returns the platform a `udid` belongs to based on its shape. */
export function classifyDevice(udid: string): Platform {
  /**
   * An `ext:<providerId>:<nativeId>` device classifies by its NATIVE id's
   * shape. The prefix carries no platform information on purpose, so there is
   * one set of classification rules, not a second for attached devices. A
   * malformed `ext:` id yields itself back, and falling through rather than
   * recursing is what stops `"ext:"` looping forever.
   */
  if (udid.startsWith(EXTERNAL_PREFIX)) {
    const nativeId = externalNativeId(udid);
    if (nativeId !== udid) return classifyDevice(nativeId);
  }

  if (udid.startsWith(REMOTE_PREFIX)) return "ios-remote";
  if (udid.startsWith(VEGA_SERIAL_PREFIX)) return "vega";
  if (udid.startsWith(VEGA_DEVICE_ID_PREFIX)) return "vega";
  if (udid.startsWith(CHROMIUM_ID_PREFIX)) return "chromium";
  if (udid.startsWith(HARMONY_ID_PREFIX)) return "harmony";
  // By the prefix alone, never by the flag: the capability gate refuses an
  // unflagged Mac id with a message that names the flag.
  if (udid.startsWith(MACOS_APP_ID_PREFIX)) return "macos";
  return nativeIdPlatform(udid);
}

/**
 * Local emulators always register with adb as `emulator-<port>`, so any other
 * Android serial — a USB hardware serial, or an `ip:port` from wireless
 * debugging — is a physical device.
 *
 * The distinction picks the simulator-server controller: emulators go through
 * the emulator gRPC bridge (`android` subcommand), physical devices through the
 * screen-sharing agent over adb (`android_device`).
 */
export function isAndroidEmulatorSerial(serial: string): boolean {
  return serial.startsWith("emulator-");
}

/**
 * Kind is defaulted by shape (a physical-iOS-shaped UDID gets 'device');
 * platform impls can enrich the result with name/state/sdkLevel from
 * simctl/adb/sim-remote. A Mac app id has no shape for its kind, so that one
 * comes from argent's record of the app (see `macosAppKind`).
 *
 * Vega: the local Vega Virtual Device (an `amazon-` id) is kind `vvd`. A
 * `vega-<serial>` id is kind `device`: argent drives it over adb only, whether it
 * is Fire TV hardware or a Vega device that runs elsewhere, so tools that work over
 * adb declare `vega: { vvd: true, device: true }`.
 */
export function resolveDevice(udid: string): DeviceInfo {
  const platform = classifyDevice(udid);
  /**
   * Kind derives from the native id too, so a prefixed `emulator-5554` still
   * reads as an emulator rather than a physical phone and a prefixed physical
   * iPhone UDID still reads as a device. Identity for other ids.
   */
  const shapeId = externalNativeId(udid);
  const kind: DeviceKind =
    platform === "ios"
      ? isIosPhysicalUdid(shapeId)
        ? "device"
        : "simulator"
      : platform === "ios-remote"
        ? "simulator"
        : platform === "vega"
          ? shapeId.startsWith(VEGA_DEVICE_ID_PREFIX)
            ? "device"
            : "vvd"
          : platform === "harmony"
            ? shapeId.startsWith(HARMONY_EMULATOR_ID_PREFIX)
              ? "emulator"
              : "device"
            : platform === "android"
              ? isAndroidEmulatorSerial(shapeId)
                ? "emulator"
                : "device"
              : platform === "macos"
                ? macosAppKind(udid)
                : "app";
  return { id: udid, platform, kind };
}

/**
 * The id alone cannot tell a Mac Catalyst app from an AppKit app: the kind
 * comes from the record of the build argent last started under the bundle id.
 */
function macosAppKind(udid: string): DeviceKind {
  const bundleId = parseMacosAppBundleId(udid);
  return bundleId ? trackedMacosAppKind(bundleId) : "app";
}

/**
 * True for physical iPhone hardware. Always check platform AND kind: a
 * bare `kind === "device"` also matches physical ANDROID hardware
 * (resolveDevice above assigns it to non-emulator Android serials), so the
 * short spelling silently changes meaning outside an ios-platform guard.
 */
export function isIosPhysicalDevice(device: Pick<DeviceInfo, "platform" | "kind">): boolean {
  return device.platform === "ios" && device.kind === "device";
}

export function isIosSimulator(device: Pick<DeviceInfo, "platform" | "kind">): boolean {
  return (
    (device.platform === "ios" && device.kind === "simulator") || device.platform === "ios-remote"
  );
}

export function parseChromiumCdpPort(udid: string): number | null {
  if (!udid.startsWith(CHROMIUM_ID_PREFIX)) return null;
  const tail = udid.slice(CHROMIUM_ID_PREFIX.length);
  if (!/^\d+$/.test(tail)) return null;
  const port = Number.parseInt(tail, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return port;
}

export function chromiumIdFromPort(port: number): string {
  return `${CHROMIUM_ID_PREFIX}${port}`;
}

/**
 * A bundle id as macOS accepts it in `CFBundleIdentifier`: letters, digits,
 * `.` and `-`, starting with a letter or digit. Narrower than the iOS
 * `BUNDLE_ID_PATTERN`, so a device id never carries `_`, `/` or a shell
 * metacharacter into a path or an `mdfind` query.
 */
const MACOS_BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

export function isMacosBundleId(bundleId: string): boolean {
  return MACOS_BUNDLE_ID_PATTERN.test(bundleId);
}

/** The bundle id in a `macos-app-<bundle id>` device id, or null for any other id. */
export function parseMacosAppBundleId(udid: string): string | null {
  if (!udid.startsWith(MACOS_APP_ID_PREFIX)) return null;
  const bundleId = udid.slice(MACOS_APP_ID_PREFIX.length);
  return isMacosBundleId(bundleId) ? bundleId : null;
}

export function macosAppIdFromBundleId(bundleId: string): string {
  return `${MACOS_APP_ID_PREFIX}${bundleId}`;
}
