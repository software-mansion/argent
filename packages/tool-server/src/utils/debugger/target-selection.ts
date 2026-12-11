import { createHash } from "node:crypto";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import { MACOS_APP_ID_PREFIX, isIosPhysicalUdid } from "../device-info";
import { externalNativeId } from "../external-devices";
import { trackedMacosAppKind, trackedMacosAppVendorId } from "../macos-app-kind";
import type { CDPTarget } from "./discovery";

interface SelectedTarget {
  target: CDPTarget;
  webSocketUrl: string;
  isNewDebugger: boolean;
  /**
   * Served by the legacy Hermes inspector, whose -32601 means the method does
   * not exist, not that a modern host has no JS instance yet. Not
   * `!isNewDebugger`: the experimental bridge page is a modern host on the old
   * frontend.
   */
  legacyInspector: boolean;
  deviceName: string;
  /** The device was found by its name (`deviceNameMatches`), not by its id. */
  matchedByName: boolean;
}

/**
 * Identify the device a target belongs to.
 *
 * Legacy targets (RN 0.72 / Vega) carry no `reactNative` block, so fall back to
 * the `device` index the proxy puts in the debugger URL — unique per attached
 * device. deviceName is last resort: it names a device *class* ("kepler-device"
 * for every VVD), so two identical devices would collapse into one.
 */
function deviceKey(target: CDPTarget): string | undefined {
  const logicalId = target.reactNative?.logicalDeviceId;
  if (logicalId) return logicalId;
  try {
    const device = new URL(target.webSocketDebuggerUrl).searchParams.get("device");
    if (device) return `device=${device}`;
  } catch {
    // Malformed URL — fall through to the name.
  }
  return target.deviceName;
}

/**
 * The bundle id of the Mac app whose runtime a target is, or undefined for
 * any other target.
 *
 * React Native's Apple inspector registers its device as the first 40 hex
 * digits of `sha256("apple-<identifierForVendor>-<bundle id>-<fusebox|legacy>")`.
 * A Mac has no identifierForVendor, and react-native-macos 0.76 and later
 * leave it empty, so a react-native-macos app's id follows from its bundle id
 * alone. A Mac Catalyst app runs UIKit, which gives it a real one: argent's
 * library reports it, and the app's record keeps it. The record's kind picks
 * the one vendor id: when argent last started a Mac Catalyst build, a runtime
 * of an empty vendor id is another process (a react-native-macos build of the
 * same bundle id). An iOS app's id holds a vendor id argent cannot know, so it
 * never matches.
 */
function macosAppBundleIdOf(target: CDPTarget): string | undefined {
  const logicalId = target.reactNative?.logicalDeviceId;
  const bundleId = target.appId ?? target.description;
  if (!logicalId || !bundleId) return undefined;
  const catalystVendorId = trackedMacosAppVendorId(bundleId);
  const vendorIds =
    trackedMacosAppKind(bundleId) === "catalyst"
      ? catalystVendorId
        ? [catalystVendorId]
        : []
      : [""];
  for (const vendorId of vendorIds) {
    for (const mode of ["fusebox", "legacy"]) {
      const id = createHash("sha256")
        .update(`apple-${vendorId}-${bundleId}-${mode}`)
        .digest("hex")
        .slice(0, 40);
      if (id === logicalId) return bundleId;
    }
  }
  return undefined;
}

/** How a device reads in a target list for the agent. */
function describeDevice(target: CDPTarget): string {
  const macBundleId = macosAppBundleIdOf(target);
  const logicalId = target.reactNative?.logicalDeviceId;
  if (macBundleId) return `Mac app ${macBundleId} (${logicalId})`;
  return logicalId
    ? `${target.deviceName ?? "unknown"} (${logicalId})`
    : `${target.deviceName ?? "unknown"} (legacy inspector — no logicalDeviceId)`;
}

/** Each device Metro lists, keyed by {@link deviceKey}, as it reads for the agent. */
function metroDevices(pool: CDPTarget[]): Map<string, string> {
  const devices = new Map<string, string>();
  for (const t of pool) {
    const key = deviceKey(t);
    if (key && !devices.has(key)) devices.set(key, describeDevice(t));
  }
  return devices;
}

/**
 * The runtime of the Mac app a `macos-app-<bundle id>` names. A Mac app's
 * inspector id follows from its bundle id (see `macosAppBundleIdOf`), so the
 * match is exact, and with no match there is no runtime to fall back to: the
 * one device Metro lists is then another app.
 */
function macosAppTargets(pool: CDPTarget[], bundleId: string, port: number): CDPTarget[] {
  // Launch Services treats bundle ids as case-insensitive.
  const own = pool.filter((t) => macosAppBundleIdOf(t)?.toLowerCase() === bundleId.toLowerCase());
  if (own.length) return own;
  const devices = metroDevices(pool);
  const catalyst = trackedMacosAppKind(bundleId) === "catalyst";
  // Without the vendor id argent cannot tell the Mac Catalyst app's runtime
  // from an iOS device's runtime of the same app.
  const noVendorId =
    catalyst && !trackedMacosAppVendorId(bundleId)
      ? `argent does not know the identifierForVendor of the Mac Catalyst app ${bundleId}, ` +
        `which React Native puts in the runtime's id: argent's library reports it when argent ` +
        `starts the app, and the library of this start did not. Run restart-app, then retry; ` +
        `if this message stays, update argent. `
      : "";
  throw new FailureError(
    `No JS runtime of the Mac app ${bundleId} is connected to Metro on port ${port}. ` +
      `Metro lists: ${[...devices.values()].join(", ")}. ` +
      noVendorId +
      `If the app does not run, start it (launch-app), wait a few seconds for the bundle ` +
      `to load, then retry. Otherwise the app must be a Debug build that loads its bundle ` +
      `from this Metro, ${
        catalyst ? "React Native built for Mac Catalyst" : "react-native-macos 0.76 or later"
      }; a Release build has no JS debugger. If the app uses another Metro, pass that port.`,
    {
      error_code: FAILURE_CODES.DEBUGGER_TARGET_DEVICE_MISMATCH,
      failure_stage: "debugger_select_target",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

/**
 * The targets of the one device whose name `matches` accepts, or undefined when
 * no device or more than one does.
 *
 * A udid or serial is never echoed by Metro, but each target carries the name
 * the app reported for its device, and the caller can say which names fit the
 * id it holds (a simulator's name, an Android model). Two identical emulators
 * report the same name, so only a single matching device counts: guessing
 * between them would drive one while reporting the other.
 */
function targetsNamedFor(pool: CDPTarget[], matches: unknown): CDPTarget[] | undefined {
  if (typeof matches !== "function") return undefined;
  const named = pool.filter((t) => typeof t.deviceName === "string" && matches(t.deviceName));
  const devices = new Set(named.map(deviceKey));
  return devices.size === 1 && !devices.has(undefined) ? named : undefined;
}

/** logicalDeviceIds Metro has ever listed in this process. */
const seenLogicalDeviceIds = new Set<string>();

/**
 * React Native's inspector id: the first 20 bytes of a SHA-256 as 40 lowercase
 * hex digits, on Android and on Apple platforms alike. A simulator UDID has
 * dashes and an emulator serial its `emulator-` prefix. A physical Android
 * serial of this shape would be refused the single-device fallback, and the
 * refusal lists the id to retry with.
 */
const LOGICAL_DEVICE_ID_SHAPE = /^[0-9a-f]{40}$/;

/**
 * The names a physical iPhone or iPad reports since iOS 16. A simulator reports
 * its own name, so a lone runtime of another name runs elsewhere.
 */
const PHYSICAL_APPLE_DEVICE_NAMES = new Set(["iPhone", "iPad"]);

export function selectTarget(
  targets: CDPTarget[],
  port: number,
  options?: Record<string, unknown>
): SelectedTarget {
  // discoverMetro already dropped the legacy proxy's `vm: "don't use"` decoy,
  // so every target here is a real runtime.
  const pool = targets;
  for (const t of pool) {
    const id = t.reactNative?.logicalDeviceId;
    if (id) seenLogicalDeviceIds.add(id);
  }
  let candidates = pool;
  let matchedByName = false;

  // By the prefix alone, as the capability gate classifies the id, so that a
  // Mac app id with a bundle id macOS does not accept takes no fallback either.
  const macosBundleId =
    typeof options?.deviceId === "string" && options.deviceId.startsWith(MACOS_APP_ID_PREFIX)
      ? options.deviceId.slice(MACOS_APP_ID_PREFIX.length)
      : null;
  if (macosBundleId !== null) {
    candidates = macosAppTargets(pool, macosBundleId, port);
  } else if (typeof options?.deviceId === "string" && options.deviceId) {
    const deviceId = options.deviceId;
    // The logicalDeviceId this udid or serial was matched to by name before.
    // It stands for the device, so a Metro listing it needs no name, and one
    // that does not must not fall back to another device.
    const pinned =
      typeof options.pinnedLogicalDeviceId === "string" ? options.pinnedLogicalDeviceId : undefined;
    const filtered = candidates.filter((t) => {
      const id = t.reactNative?.logicalDeviceId;
      return id === deviceId || (pinned !== undefined && id === pinned);
    });
    if (filtered.length) {
      candidates = filtered;
    } else {
      // Falling back to the priority target would route every unmatched
      // device_id to whichever device Metro lists first, so only fall back when
      // there is a single device; otherwise refuse to guess and report the ids.
      //
      // Count via deviceKey, not logicalDeviceId alone: a legacy device has
      // none, so a Vega device_id would count zero devices, look like "nothing
      // to disambiguate" and fall through into another device's runtime.
      const distinctDevices = metroDevices(pool);
      const named =
        distinctDevices.size > 1 || pinned !== undefined
          ? targetsNamedFor(pool, options.deviceNameMatches)
          : undefined;
      if (named) {
        candidates = named;
        matchedByName = true;
      } else if (distinctDevices.size > 1) {
        // Only a logicalDeviceId is a usable device_id; a legacy device's
        // internal key would read like one without being one.
        const listed = [...distinctDevices.values()].join(", ");
        throw new FailureError(
          `No debugger target matches device_id "${deviceId}". ` +
            `${distinctDevices.size} devices are connected to Metro on port ${port}: ` +
            `${listed}. ` +
            (typeof options.deviceNameMatches === "function"
              ? `More than one of them, or none, has this device's name, so it cannot ` +
                `be told apart by name. `
              : "") +
            `Re-target with the logicalDeviceId in parentheses — debugger-connect returns ` +
            `it, and it is accepted by every debugger-* call. ` +
            `A legacy-inspector device (RN 0.72 / Vega) reports none and cannot be singled ` +
            `out of a shared Metro: give it its own Metro port.`,
          {
            error_code: FAILURE_CODES.DEBUGGER_TARGET_DEVICE_MISMATCH,
            failure_stage: "debugger_select_target",
            failure_area: "tool_server",
            error_kind: "not_found",
          }
        );
      }
      // The single-device fallback exists for UDIDs/serials Metro never echoes.
      // A logicalDeviceId names one app on one device, so the device Metro lists
      // is another one, and falling back would silently drive it while reporting
      // success. One we have seen is usually a device that left. One we have not
      // seen, known by its shape, is an app that exited before this process
      // started or has not attached yet. Either can also be the same iOS app
      // under a new id, since iOS derives the id from identifierForVendor, which
      // a reinstall can reset. None of these can be told apart here, so the
      // message covers them all.
      const missingId = pinned ?? deviceId;
      const seen = seenLogicalDeviceIds.has(missingId);
      if (!named && (seen || LOGICAL_DEVICE_ID_SHAPE.test(missingId))) {
        const state = seen
          ? `is no longer attached to Metro on port ${port} — ` +
            `its app likely exited or reloaded onto another Metro. `
          : `is not attached to Metro on port ${port} — its app is not running, ` +
            `is still starting, or uses another Metro. `;
        throw new FailureError(
          `Device with logicalDeviceId "${missingId}"` +
            (pinned !== undefined
              ? `, which device_id "${deviceId}" was matched to by name,`
              : "") +
            ` ${state}` +
            `Not falling back to the remaining device: ${[...distinctDevices.values()].join(", ")}. ` +
            `If the app exited, relaunch it on the target device (launch-app / restart-app), then ` +
            `retry with the same id: a relaunched app keeps its logicalDeviceId. If it was ` +
            `reinstalled (reinstall-app), iOS can give it a new logicalDeviceId: when the device ` +
            `listed above is your target, retry with the id shown for it.`,
          {
            error_code: FAILURE_CODES.DEBUGGER_METRO_NO_TARGETS,
            failure_stage: "debugger_select_target",
            failure_area: "tool_server",
            error_kind: "not_found",
          }
        );
      }
      if (
        !named &&
        // A provider's iPhone is `ext:<provider>:<udid>`.
        isIosPhysicalUdid(externalNativeId(deviceId)) &&
        !pool.some(
          (t) => t.deviceName !== undefined && PHYSICAL_APPLE_DEVICE_NAMES.has(t.deviceName)
        )
      ) {
        throw new FailureError(
          `No JS runtime of the physical iPhone "${deviceId}" is connected to Metro on port ` +
            `${port}. Metro lists only ${[...distinctDevices.values()].join(", ")}, which is not ` +
            `a physical iPhone. If the app runs on the iPhone, it cannot reach Metro: allow it ` +
            `Local Network access (Settings > Privacy & Security > Local Network), then restart ` +
            `it (restart-app). If the listed device is the iPhone, retry with its logicalDeviceId.`,
          {
            error_code: FAILURE_CODES.DEBUGGER_TARGET_DEVICE_MISMATCH,
            failure_stage: "debugger_select_target",
            failure_area: "tool_server",
            error_kind: "not_found",
          }
        );
      }
    }
  }
  if (options?.deviceName) {
    const filtered = candidates.filter((t) => t.deviceName === options.deviceName);
    if (filtered.length) candidates = filtered;
  }

  const fusebox = candidates.find(
    (t) => t.reactNative?.capabilities?.prefersFuseboxFrontend === true
  );
  if (fusebox) return makeResult(fusebox, port, true, false, matchedByName);

  const cppConn = candidates.find((t) => t.description?.endsWith("[C++ connection]"));
  if (cppConn) return makeResult(cppConn, port, true, false, matchedByName);

  const bridge = candidates.find((t) => t.title?.startsWith("React Native Bridge"));
  if (bridge) return makeResult(bridge, port, false, false, matchedByName);

  // The legacy inspector also lists worklet runtimes (Reanimated's "Reanimated
  // UI runtime", or one named by `createWorkletRuntime`), in any order. They are
  // not the app's runtime, and an idle one leaves `Runtime.enable` unanswered,
  // so the app's runtime is picked by the title React Native registers it under.
  const hermes = candidates.find((t) =>
    LEGACY_APP_RUNTIME_TITLES.has(t.title?.replace(CXX_CONNECTION_SUFFIX, ""))
  );
  if (hermes) return makeResult(hermes, port, false, true, matchedByName);

  return makeResult(candidates[0]!, port, false, true, matchedByName);
}

/** The bridge's (`HermesExecutorFactory`) and bridgeless (`HermesInstance`) names. */
const LEGACY_APP_RUNTIME_TITLES = new Set([
  "Hermes React Native",
  "Hermes Bridgeless React Native",
]);

/** RN 0.74's opt-in C++ packager connection appends this to every page title. */
const CXX_CONNECTION_SUFFIX = / \[C\+\+ connection\]$/;

function makeResult(
  target: CDPTarget,
  port: number,
  isNewDebugger: boolean,
  legacyInspector: boolean,
  matchedByName: boolean
): SelectedTarget {
  return {
    target,
    webSocketUrl: normalizeWsUrl(target.webSocketDebuggerUrl, port),
    isNewDebugger,
    legacyInspector,
    deviceName: target.deviceName ?? target.title ?? "unknown",
    matchedByName,
  };
}

/**
 * Force the host to localhost (Android emulator returns 10.0.2.2) and the port
 * to the known Metro port (the proxy may report a wrong one).
 */
function normalizeWsUrl(wsUrl: string, port: number): string {
  const url = new URL(wsUrl);
  url.hostname = "localhost";
  url.port = port.toString();
  return url.toString();
}
