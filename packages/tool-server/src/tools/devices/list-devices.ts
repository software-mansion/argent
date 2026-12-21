import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import type { Registry, ToolDefinition } from "@argent/registry";
import {
  listAndroidDevices,
  isFoldableAvd,
  listAvds,
  consolePortFromAdbSerial,
  readEmulatorConsoleAvdName,
  ADB_DEVICES_TIMEOUT_MS,
  type AndroidDevice as AdbAndroidDevice,
} from "../../utils/adb";
import { adbCommandPrefix } from "../../utils/adb-server";
import { listRunningVvdConsolePorts } from "../../utils/vega-process";
import {
  checkFoldableSimulator,
  isFoldableDeviceType,
  KNOWN_FOLDABLE_DEVICE_TYPES,
  scanIosSimulators,
  simctlListTimeoutAdvice,
  simulatorRuntimeKind,
  type IosSimulator,
} from "../../utils/ios-devices";
import { listIosPhysicalDevices } from "../../utils/ios-device/devicectl";
import { xcodeFirstLaunchHint, xcodeFirstLaunchPending } from "../../utils/xcode-first-launch";
import { simctlListDevices, simRemoteExecError } from "../../utils/sim-remote";
import { ArgentCloudUnavailableError, argentCloudCommand } from "../../utils/argent-cloud-bin";
import {
  rememberArgentCloudLogin,
  usedArgentCloudRecently,
} from "../../utils/argent-cloud-login-memory";
import { resolveAndroidBinary } from "../../utils/android-binary";
import {
  withRemotePrefix,
  harmonyDeviceId,
  harmonyEmulatorId,
  macosAppIdFromBundleId,
} from "../../utils/device-info";
import { listHarmonyInstances, listHarmonyHdcTargets } from "../../utils/harmony-devices";
import { isHarmonyEnabled } from "../../utils/harmony-flag";
import {
  isMacosAppsEnabled,
  listTrackedMacosApps,
  noListenSocketNote,
  trackedAppKind,
} from "../../utils/macos-apps";
import type { MacosAppKind } from "../../utils/macos-app-kind";
import { discoverChromiumDevices, type ChromiumDevice } from "../../utils/chromium-discovery";
import {
  listVegaDevices,
  filterVvdShadowsFromAndroid,
  type VegaDevice,
} from "../../utils/vega-devices";
import { listExternalDevices, type ExternalDevice } from "../../utils/external-devices";
import { claimKey, deviceClaims, type ClaimOwner, type Holder } from "../../utils/device-claims";
import {
  CLOUD_ANDROID_DEVICE_ID,
  CLOUD_ANDROID_LIFETIME_NOTE,
  CLOUD_ANDROID_SHELL_HINT,
  cloudAndroidListing,
  cloudAndroidPresetDeviceId,
  endedCloudAndroidSerials,
  type AndroidConfig,
  type AndroidFormFactor,
  type CloudAndroidHeldEntry,
} from "../../utils/cloud-android/leases";
import {
  REMOTE_ADB_IDLE_NOTE,
  endedRemoteAdbSerials,
  remoteAdbDeviceId,
  remoteAdbListing,
} from "../../utils/remote-adb/leases";
import { lastDeviceUse } from "../simulator/device-services";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type IosDevice = IosSimulator & { platform: "ios"; kind: "simulator" };

/**
 * A physical iPhone from CoreDevice (`xcrun devicectl`). Physical-device
 * support is iPhone-only for now; discovery skips iPads silently.
 */
type IosPhysicalDevice = {
  platform: "ios";
  kind: "device";
  udid: string;
  name: string;
  // connected = reachable over USB or the network; the tunnel comes up on first use. paired = remembered but unreachable.
  state: "connected" | "paired";
  runtime: string;
  model: string | null;
  developerModeEnabled: boolean | null;
  pairingState: string | null;
  transportType: string | null;
  // Not reachability. The CoreDevice tunnel can stay up over Wi-Fi after unplug.
  tunnelState: string | null;
};

type IosRemoteDevice = {
  platform: "ios-remote";
  kind: "simulator";
  udid: string;
  name: string;
  state: string;
  runtime: string;
  runtimeKind?: "mobile" | "tv";
  /** Present, and true, for a foldable simulator. */
  foldable?: true;
};

type AndroidDevice = {
  platform: "android";
  serial: string;
  state: string;
  isEmulator: boolean;
  // Mirrors the emulator/phone split that selects the simulator-server
  // controller — see `isAndroidEmulatorSerial` in utils/device-info.ts.
  kind: "emulator" | "device";
  model: string | null;
  avdName: string | null;
  sdkLevel: number | null;
  runtimeKind?: "mobile" | "tv";
  /** Present, and true, for an emulator whose AVD profile or cloud config has a hinge. */
  foldable?: true;
  /** Present, and true, for an Argent Cloud emulator this tool-server leased. */
  cloud?: true;
  instanceId?: string;
  /** Resolved configuration for a leased Argent Cloud Android emulator. */
  config?: AndroidConfig;
  /** The cloud that runs the device, when it is not Argent Cloud. */
  cloudName?: string;
};

/**
 * An Argent Cloud Android emulator preset that `boot-device` can lease. Listed
 * whenever the router confirmed this account's Android grant.
 */
type AndroidCloudEntry = {
  platform: "android";
  kind: "cloud";
  udid: string;
  name: string;
  state: "stopped";
  cloud: true;
  formFactor?: AndroidFormFactor;
  screen?: { width: number; height: number; density: number };
  apiLevels?: number[];
  foldable?: true;
  /** The cloud that runs the device, when it is not Argent Cloud. */
  cloudName?: string;
};

/**
 * `kind: "device"` is an `hdc` target (drivable); `kind: "emulator"` is a
 * DevEco instance (bootable). A running emulator is listed as both.
 */
type HarmonyDevice = {
  platform: "harmony";
  udid: string;
  name: string;
  kind: "emulator" | "device";
  /** `Connected`/`Offline` for a connected target; `running`/`stopped` for an instance. */
  state: string;
  deviceType?: string | null;
  osVersion?: string | null;
  connection?: string | null;
};

/**
 * A device an external provider is sharing. It carries a neutral `id` plus the
 * platform's conventional key (`udid` / `serial`), so an agent that learned
 * "iOS entries use udid" is not surprised. `provider` is deliberately visible:
 * it lets an agent pick the device belonging to its own project, and routes
 * bug reports to the right tracker.
 */
type ExternalListedDevice = {
  capabilities: string[];
  external: true;
  /**
   * Present and true for a foldable simulator (the iPhone Duo), as on a plain
   * iOS row.
   */
  foldable?: true;
  id: string;
  kind: "device" | "emulator" | "simulator";
  name: string;
  platform: "android" | "ios";
  provider: { id: string; name: string; workspace?: { name: string; path: string } };
  serial?: string;
  state: string;
  udid?: string;
};

/** A native Mac app that argent started and that still runs. */
type MacosAppDevice = {
  platform: "macos";
  /** `catalyst` for a Mac Catalyst app, `app` for an AppKit one. */
  kind: MacosAppKind;
  id: string;
  name: string;
  bundleId: string;
  appPath: string;
  pid: number;
  state: "Running";
  /** The app has no listening socket. */
  note?: string;
};

/**
 * An AVD that is not running. It has no serial until boot-device starts it; a
 * running AVD is listed only as its emulator.
 */
type AndroidAvdEntry = {
  platform: "android";
  kind: "avd";
  avdName: string;
  state: "stopped";
  foldable?: true;
};

type ChromiumListedDevice = ChromiumDevice & { kind: "app" };

type ListedDevice = (
  | AndroidDevice
  | AndroidAvdEntry
  | AndroidCloudEntry
  | ChromiumListedDevice
  | ExternalListedDevice
  | HarmonyDevice
  | IosDevice
  | IosPhysicalDevice
  | IosRemoteDevice
  | MacosAppDevice
  | VegaDevice
) & { claim?: ClaimOwner; holder?: ListedHolder };

/** The other session that claims a device, as list-devices shows it. */
interface ListedHolder {
  session: string;
  since: string;
  hold: boolean;
  endsInSeconds?: number;
}

type DeviceUsage = { inUse?: true; idleSeconds?: number };

type ListDevicesResult = {
  devices: Array<ListedDevice & DeviceUsage>;
  /**
   * Present only when one applies, unlike the description, which is read once
   * per session: a platform this machine cannot reach and what would change
   * that, why local iOS targets are missing while Xcode's component install is
   * pending, a retry notice when `simctl` timed out, the rules for a provider's
   * device when one is listed, a retry notice when the foldable check of a
   * provider's simulator timed out, and how to reach the adb server when it is
   * not adb's default.
   */
  notes?: string[];
};

/** The Argent Cloud client bundled with Argent, as far as list-devices can tell. */
type CloudState =
  | {
      state: "unavailable";
      reason: string;
      /** No client for this machine however Argent is installed (an Intel Mac, Windows). */
      unsupportedHere: boolean;
    }
  | { state: "unknown"; reason: string }
  /** Logged in, with no iOS machine: right after login, after `release`, or Android only. */
  | { state: "no-machine" }
  | { state: "logged-out" | "logged-in" };

const ARGENT_CLOUD_URL = "https://argent.swmansion.com/cloud/";

function argentCloudOffer(): string {
  const cmd = argentCloudCommand();
  return (
    `Argent Cloud, a hosted service that is not set up here, runs iOS simulators on remote Macs; ` +
    `once the user runs \`${cmd} login\` and \`${cmd} acquire --platform ios\` in their own terminal, they are listed as platform 'ios-remote'. ` +
    ARGENT_CLOUD_URL
  );
}

/** A client error about a daemon that this client cannot use. */
const DAEMON_IN_THE_WAY = /running daemon|owns the daemon socket/i;
/** The client could not start a daemon: nothing runs that `daemon stop` would stop. */
const DAEMON_DID_NOT_START = /waiting for the Argent Cloud daemon to start/i;
/**
 * The client refuses `ARGENT_CLOUD_SESSION` (or `SIM_REMOTE_SESSION`): a
 * configuration error that fails every call, so it is reported to everyone.
 */
const INVALID_SESSION = /is not a valid session name|makes the daemon socket path .* too long/i;

/** The client daemon's socket for this environment, as the client names it. */
function daemonSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const session = env.ARGENT_CLOUD_SESSION || env.SIM_REMOTE_SESSION;
  return path.join(
    os.homedir(),
    session ? `.sim-remote-daemon-${session}.sock` : ".sim-remote-daemon.sock"
  );
}

/** What the agent does about a client error that names a daemon. */
function daemonAdvice(reason: string): string {
  if (DAEMON_DID_NOT_START.test(reason)) {
    return (
      ` The client daemon keeps a socket in the home directory, so it cannot start when HOME is not writable ` +
      `or so deep that the socket path is longer than 103 bytes. Tell the user; when HOME is fixed, call list-devices again.`
    );
  }
  if (!DAEMON_IN_THE_WAY.test(reason)) return "";
  const stop = /owns the daemon socket/i.test(reason)
    ? `they stop only the process that owns ${daemonSocketPath()} (\`lsof ${daemonSocketPath()}\` names it)`
    : `they run \`${argentCloudCommand()} daemon stop\``;
  return (
    ` Stopping that daemon ends the Argent Cloud session it holds and releases its machine, so ask the user first: ` +
    `${stop} in their own terminal, and then call list-devices again.`
  );
}

/**
 * Why Argent Cloud simulators are missing, and what would change that. On a
 * host that cannot run local simulators every state but logged-in gets a note.
 * On a Mac with Xcode, which has the bundled client too, notes about Argent
 * Cloud would be noise on every call for someone who does not use it: a lost
 * login and a failing client are reported only to someone who listed Argent
 * Cloud iOS simulators here recently. Two failures are reported to everyone:
 * an invalid session name, which fails every call, and a daemon in the way,
 * which only a Cloud user has started. A client that cannot run is reported
 * unless no client exists for the platform (an Intel Mac), and a login without
 * an iOS machine is not reported: the user may lease Android only.
 */
function iosReachNote(
  host: { localIos: boolean; darwin: boolean },
  cloud: CloudState,
  usedCloudRecently: boolean
): string | null {
  if (cloud.state === "logged-in") return null;
  const cmd = argentCloudCommand();
  if (host.localIos) {
    switch (cloud.state) {
      case "no-machine":
        return null;
      case "logged-out":
        return usedCloudRecently
          ? `iOS: the Argent Cloud client is not logged in, so no Argent Cloud simulators are listed. To list them again, the user runs \`${cmd} login\` and then \`${cmd} acquire --platform ios\` in their own terminal.`
          : null;
      case "unavailable":
        return cloud.unsupportedHere
          ? null
          : `iOS: Argent Cloud simulators are not listed because Argent cannot run its Argent Cloud client: ${cloud.reason}`;
      case "unknown":
        return usedCloudRecently ||
          DAEMON_IN_THE_WAY.test(cloud.reason) ||
          INVALID_SESSION.test(cloud.reason)
          ? `iOS: Argent Cloud simulators could not be listed: ${cloud.reason}${daemonAdvice(cloud.reason)}`
          : null;
    }
  }
  const local = host.darwin
    ? "iOS: no local simulators because `simctl` was not found in the active developer directory. Select your Xcode installation, or install Xcode if needed."
    : "iOS: this machine cannot run iOS simulators (they need macOS with Xcode).";
  switch (cloud.state) {
    case "no-machine":
      return `${local} The Argent Cloud client is logged in but holds no iOS machine. To list Argent Cloud simulators, the user runs \`${cmd} acquire --platform ios\` in their own terminal.`;
    case "logged-out":
      return `${local} ${argentCloudOffer()}`;
    case "unavailable":
      return `${local} Argent Cloud simulators cannot be used here either: ${cloud.reason}`;
    case "unknown":
      return `${local} Argent Cloud simulators could not be listed either: ${cloud.reason}${daemonAdvice(cloud.reason)}`;
  }
}

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * The client's own words in a `sim-remote.ts` error: its `error:` line and its
 * hints, without the command. A hint about a running daemon is left out: the
 * note gives its own advice there (`daemonAdvice`).
 */
function clientFailure(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const lines = text
    .replace(/^[\s\S]*? failed: /, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const error = lines.find((l) => l.startsWith("error:"));
  const reason = (error ? error.slice("error:".length) : (lines[0] ?? ""))
    .trim()
    // Its `pkill -f` would stop the daemons of every session: `daemonAdvice`
    // names the one process instead.
    .replace(/;? *stop it \(`pkill[^`]*`\)( and retry)?/, "");
  if (!reason) return "the client failed without a reason.";
  // The client's hint to stop the daemon: `daemonAdvice` says it, or says why
  // it would not help.
  const hints =
    DAEMON_IN_THE_WAY.test(reason) || DAEMON_DID_NOT_START.test(reason)
      ? []
      : lines
          .filter((l) => l.startsWith("hint:"))
          .map((l) => sentence(l.slice("hint:".length).trim()));
  return [sentence(reason), ...hints].join(" ");
}

function cloudAndroidNote(options: {
  offer: boolean;
  hasCatalog: boolean;
  heldSerials: string[];
}): string | null {
  const { offer, hasCatalog, heldSerials } = options;
  if (!offer && heldSerials.length === 0) return null;
  const parts: string[] = [];
  if (heldSerials.length > 0) {
    const one = heldSerials.length === 1;
    parts.push(
      `Android: ${heldSerials.map((s) => `'${s}'`).join(", ")} ${one ? "is an Argent Cloud emulator" : "are Argent Cloud emulators"} this tool server leased, ` +
        `connected over adb as ${one ? "a network device" : "network devices"} (kind 'device').`
    );
    if (offer && hasCatalog) {
      parts.push(
        `Pass a preset udid ('${CLOUD_ANDROID_DEVICE_ID}:<preset>') or '${CLOUD_ANDROID_DEVICE_ID}' to boot-device ` +
          `(with optional androidApiLevel or androidScreen) to reuse a matching emulator or lease another configuration.`
      );
    }
  } else if (hasCatalog) {
    parts.push(
      `Android: this account can lease Argent Cloud Android emulators. ` +
        `Pass a preset udid ('${CLOUD_ANDROID_DEVICE_ID}:<preset>') or '${CLOUD_ANDROID_DEVICE_ID}' to boot-device ` +
        `(with optional androidApiLevel or androidScreen) to lease a freshly wiped one; it returns the adb serial to drive.`
    );
  } else {
    parts.push(
      `Android: this account can lease an Argent Cloud Android emulator. ` +
        `Pass udid '${CLOUD_ANDROID_DEVICE_ID}' to boot-device to lease a freshly wiped one; it returns the adb serial to drive.`
    );
  }
  parts.push(CLOUD_ANDROID_LIFETIME_NOTE, CLOUD_ANDROID_SHELL_HINT);
  return parts.join(" ");
}

type RemoteAdbListing = Awaited<ReturnType<typeof remoteAdbListing>>;

/** How to start a device on each configured remote-adb cloud, and which ones are running. */
function remoteAdbNote(listing: RemoteAdbListing): string[] {
  return listing.map(({ cloud, held, targetsError }) => {
    const running =
      held.length > 0
        ? ` ${held.map((h) => `'${h.serial}'`).join(", ")} ${held.length === 1 ? "is a device" : "are devices"} this tool server started there (kind 'device').`
        : "";
    const start = targetsError
      ? `Argent could not list what it can start there: ${targetsError}.`
      : `Pass a '${cloud.id}:<${cloud.targetName}>' udid to boot-device to start a device; it returns the adb serial to drive.`;
    const lifetime = targetsError && held.length === 0 ? "" : ` ${REMOTE_ADB_IDLE_NOTE}`;
    return `Android: ${cloud.label} is configured.${running} ${start}${lifetime}`;
  });
}

function remoteAdbEntries(listing: RemoteAdbListing): AndroidCloudEntry[] {
  return listing.flatMap(({ cloud, targets }) =>
    targets.map((target) => ({
      platform: "android" as const,
      kind: "cloud" as const,
      udid: remoteAdbDeviceId(cloud, target.id),
      name: target.name,
      state: "stopped" as const,
      cloud: true as const,
      cloudName: cloud.label,
      ...(target.screen ? { screen: target.screen } : {}),
      ...(target.apiLevel !== undefined ? { apiLevels: [target.apiLevel] } : {}),
    }))
  );
}

const ANDROID_SDK_MISSING_NOTE =
  "Android: no SDK found (adb, emulator). Installing the platform tools and creating an AVD adds Android targets.";

/** Only what differs from a device argent booted itself. */
const EXTERNAL_DEVICES_HINT =
  `Some entries are tagged 'external: true': another application is already driving that device, ` +
  `and its 'provider' field names it ('provider.workspace' names the project it opened, when it published one). ` +
  `Drive them with the usual tools, by the 'ext:'-prefixed id. Two rules differ: prefer the external device whose ` +
  `'provider.workspace.path' matches the project you are working in, and do NOT call boot-device on them, since the ` +
  `provider owns their lifecycle. stop-simulator-server IS safe on them and never stops the provider's server — it ` +
  `drops argent's cached handles, which is the recovery when calls keep failing against an endpoint the provider has ` +
  `since moved. stop-all-simulator-servers does the same for that server, also under the device's plain UDID / ` +
  `serial, and leaves it out of 'stopped', so an empty 'stopped' does not mean the provider's server is gone. Each entry's 'capabilities' lists the mechanisms that provider granted; a tool relying on one it ` +
  `withheld fails with a clear message naming the provider.`;

function foldableCheckTimedOutHint(names: readonly string[]): string {
  return (
    `The foldable check did not finish in time for ${names.join(", ")}, so 'foldable: true' may be ` +
    `missing there. Call list-devices again to retry the check.`
  );
}

function iosListTimedOutHint(): string {
  return `iOS simulators may be missing from this list: ${simctlListTimeoutAdvice("list-devices")}`;
}

/**
 * The agent's shell does not inherit the tool-server's environment, so its adb
 * reaches the default server, where these serials do not exist. Given whenever
 * the server differs, Android device or not: the agent may boot one next.
 */
function adbServerHint(prefix: string): string {
  return (
    `Argent reaches Android and Vega devices through an adb server other than adb's default, so ` +
    `an adb command you run in your own shell does not see the serials listed here. Prefix every ` +
    `adb command you run yourself: \`${prefix}adb -s <serial> ...\`.`
  );
}

function sortIos(a: IosDevice, b: IosDevice): number {
  const aBooted = a.state === "Booted" ? 0 : 1;
  const bBooted = b.state === "Booted" ? 0 : 1;
  if (aBooted !== bBooted) return aBooted - bBooted;
  const aIpad = a.name.includes("iPad") ? 1 : 0;
  const bIpad = b.name.includes("iPad") ? 1 : 0;
  return aIpad - bIpad;
}

type AndroidListed = AndroidDevice | AndroidAvdEntry | AndroidCloudEntry;

function sortAndroid(a: AndroidListed, b: AndroidListed): number {
  const aReady = a.state === "device" ? 0 : 1;
  const bReady = b.state === "device" ? 0 : 1;
  if (aReady !== bReady) return aReady - bReady;
  return androidKindRank(a) - androidKindRank(b);
}

/** Running emulators, then phones, then AVDs that are not running. */
function androidKindRank(d: AndroidListed): number {
  return d.kind === "emulator" ? 0 : d.kind === "device" ? 1 : d.kind === "avd" ? 2 : 3;
}

// Floats booted/ready devices to the top across platforms; the merged array is
// otherwise ordered iOS-first.
function readinessRank(d: ListedDevice): number {
  // Providers only advertise devices they are driving, each naming the state in
  // its own platform's vocabulary, so accept every "ready" spelling.
  if ("external" in d) {
    return d.state === "Booted" || d.state === "device" || d.state === "running" ? 0 : 1;
  }
  if (d.platform === "android") return d.state === "device" ? 0 : 1;
  if (d.platform === "vega") return d.state === "running" ? 0 : 1;
  if (d.platform === "chromium") return 0; // Chromium entries are only listed when their CDP is responsive
  // A `Connected` target or a `running` instance is ready.
  if (d.platform === "harmony") return d.state === "Connected" || d.state === "running" ? 0 : 1;
  if (d.platform === "macos") return 0; // Mac apps are only listed while their process runs
  // Physical iOS: paired-but-unreachable ranks with shut-down devices.
  if ("kind" in d && d.kind === "device") return d.state === "connected" ? 0 : 1;
  return d.state === "Booted" ? 0 : 1; // ios + ios-remote
}

// Asking this machine's Xcode about a device type takes seconds on a cold
// cache. The listing does not wait longer than this for all of them: a type
// still unanswered counts as not foldable this time, and its answer is cached
// for the next listing.
const REMOTE_FOLDABLE_LOOKUP_MS = 5_000;
// What the lookup leaves of the branch's deadline, so that a listing that
// came late is still handed back.
const REMOTE_LISTING_MARGIN_MS = 2_000;

/** The foldable ones among `deviceTypes`, as far as `budgetMs` tells. */
async function remoteFoldableTypes(
  deviceTypes: Set<string>,
  budgetMs: number
): Promise<Set<string>> {
  const foldable = new Set<string>();
  const asked: Promise<void>[] = [];
  for (const type of deviceTypes) {
    if (KNOWN_FOLDABLE_DEVICE_TYPES.has(type)) foldable.add(type);
    else asked.push(isFoldableDeviceType(type).then((is) => void (is && foldable.add(type))));
  }
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  });
  await Promise.race([Promise.allSettled(asked), gaveUp]);
  clearTimeout(timer);
  return new Set(foldable);
}

/**
 * Remote iOS simulators via the Argent Cloud client, with its state. Any
 * failure lists nothing and is reported through a note (see `iosReachNote`),
 * not as an error.
 */
async function listRemoteIosSimulators(): Promise<{
  devices: IosRemoteDevice[];
  cloud: CloudState;
}> {
  try {
    const started = Date.now();
    const result = await simctlListDevices();
    const listed = Object.entries(result.devices).flatMap(([runtime, devices]) => {
      const runtimeKind = simulatorRuntimeKind(runtime);
      if (!runtimeKind) return [];
      return devices
        .filter((d) => d.isAvailable !== false)
        .map((d) => ({ runtime, runtimeKind, d }));
    });
    const mobileTypes = new Set(
      listed.flatMap(({ runtimeKind, d }) =>
        runtimeKind === "mobile" && d.deviceTypeIdentifier ? [d.deviceTypeIdentifier] : []
      )
    );
    const left = BRANCH_DEADLINE_MS - REMOTE_LISTING_MARGIN_MS - (Date.now() - started);
    const foldableTypes = await remoteFoldableTypes(
      mobileTypes,
      Math.max(0, Math.min(REMOTE_FOLDABLE_LOOKUP_MS, left))
    );
    const out: IosRemoteDevice[] = listed.map(({ runtime, runtimeKind, d }) => ({
      platform: "ios-remote",
      kind: "simulator",
      udid: withRemotePrefix(d.udid),
      name: d.name,
      state: d.state,
      runtime,
      runtimeKind,
      ...(runtimeKind === "mobile" && foldableTypes.has(d.deviceTypeIdentifier ?? "")
        ? { foldable: true as const }
        : {}),
    }));
    // Only a listing with iOS simulators: a login that leases Android alone
    // must not bring the iOS note when it lapses.
    if (out.length > 0) await rememberArgentCloudLogin();
    return { devices: out, cloud: { state: "logged-in" } };
  } catch (err) {
    if (err instanceof ArgentCloudUnavailableError) {
      return {
        devices: [],
        cloud: { state: "unavailable", reason: err.message, unsupportedHere: err.unsupportedHere },
      };
    }
    if ((simRemoteExecError(err) as { code?: unknown }).code === "ENOENT") {
      return {
        devices: [],
        cloud: {
          state: "unavailable",
          reason: "the Argent Cloud client could not be started. Reinstall Argent.",
          unsupportedHere: false,
        },
      };
    }
    if ((simRemoteExecError(err) as { killed?: boolean }).killed) {
      return {
        devices: [],
        cloud: { state: "unknown", reason: "the Argent Cloud client did not answer in time." },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    // First: the refusal quotes the name, which may read like another error.
    if (INVALID_SESSION.test(message)) {
      return { devices: [], cloud: { state: "unknown", reason: clientFailure(err) } };
    }
    if (/you no longer hold a machine/i.test(message)) {
      return { devices: [], cloud: { state: "no-machine" } };
    }
    const loggedOut = /not logged in|your session is no longer valid/i.test(message);
    return {
      devices: [],
      cloud: loggedOut ? { state: "logged-out" } : { state: "unknown", reason: clientFailure(err) },
    };
  }
}

/**
 * Whether this host can run iOS simulators at all. Only probed when the scan
 * found none, so a Mac with simulators pays nothing.
 */
async function canRunLocalIos(simulatorsFound: boolean): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  if (simulatorsFound) return true;
  return execFileAsync("xcrun", ["--find", "simctl"], { timeout: 5_000 }).then(
    () => true,
    () => false
  );
}

/**
 * adb lists an emulator as `offline` while it boots, before getprop can name its
 * AVD. Its console answers from the start, so ask it: otherwise the AVD would
 * also be listed as stopped and an agent could boot it a second time.
 */
async function nameBootingEmulators(devices: AdbAndroidDevice[]): Promise<AdbAndroidDevice[]> {
  return Promise.all(
    devices.map(async (d) => {
      if (!d.isEmulator || d.avdName !== null) return d;
      const answer = await readEmulatorConsoleAvdName(d.serial);
      return answer.status === "ok" ? { ...d, avdName: answer.avdName } : d;
    })
  );
}

async function androidSdkFound(): Promise<boolean> {
  const [adb, emulator] = await Promise.all([
    resolveAndroidBinary("adb"),
    resolveAndroidBinary("emulator"),
  ]);
  return adb !== null || emulator !== null;
}

async function listMacosApps(): Promise<MacosAppDevice[]> {
  if (process.platform !== "darwin" || !isMacosAppsEnabled()) return [];
  const apps = await listTrackedMacosApps();
  return apps.map((app) => ({
    platform: "macos",
    kind: trackedAppKind(app),
    id: macosAppIdFromBundleId(app.bundleId),
    name: app.name,
    bundleId: app.bundleId,
    appPath: app.appPath,
    pid: app.pid,
    state: "Running",
    ...(app.listenSocket ? {} : { note: noListenSocketNote(app.bundleId) }),
  }));
}

function sortIosRemote(a: IosRemoteDevice, b: IosRemoteDevice): number {
  const aBooted = a.state === "Booted" ? 0 : 1;
  const bBooted = b.state === "Booted" ? 0 : 1;
  return aBooted - bBooted;
}

// A running VVD also shows on adb as `emulator-<consolePort>` (or `127.0.0.1:<port+1>`
// after `adb connect`); match those rows by console port against the process table.
async function resolveVvdShadowAdbSerials<T extends { serial: string }>(
  androidDevices: readonly T[],
  vega: readonly VegaDevice[]
): Promise<Set<string>> {
  // Skip the `ps` spawn on the common no-Vega path; list-devices is alwaysLoad.
  if (!vega.some((d) => d.state === "running")) return new Set();
  const vvdPorts = await listRunningVvdConsolePorts();
  if (vvdPorts.size === 0) return new Set();
  const shadows = new Set<string>();
  for (const d of androidDevices) {
    const port = consolePortFromAdbSerial(d.serial);
    if (port !== null && vvdPorts.has(port)) shadows.add(d.serial);
  }
  return shadows;
}

// Last-resort backstop so no single discovery branch can stall this `alwaysLoad`
// tool. Every branch is already bounded by its own subprocess timeouts; this only
// catches an unforeseen stall (an OS-level spawn hang, a future call added with no
// timeout), degrading to a partial list the way `.catch(() => [])` degrades on error.
//
// It must sit ABOVE every branch's full worst case, or it stops being a last resort
// and truncates branches that would have completed, dropping real devices. The long
// pole is Vega at ~20s (6s `device list` + two serial 5s `ps` probes + 4s `device
// info` on the recovery path); Android is ~11s; the two HarmonyOS branches run
// concurrently and top out at the 8s `hdc list targets`; the external branch is
// ~6s (0.8s liveness probe + the 5s foldable budget); iOS / AVD-list / Chromium
// are far below. list-devices-deadline.test.ts asserts the margin from the same
// exported constants, so a future timeout bump fails loudly instead of silently
// breaching it.
//
// This is a deadline, not cancellation: on timeout the fallback resolves while the
// branch keeps running, settling shortly after once its own timeouts fire.
export const BRANCH_DEADLINE_MS = 25_000;
/** How long `list-devices` waits for a remote-adb cloud's targets. */
const LISTING_REMOTE_ADB_BUDGET_MS = 2_500;

export async function withDeadline<T>(p: Promise<T>, fallback: T, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          process.stderr.write(
            `[list-devices] ${label} discovery exceeded ${BRANCH_DEADLINE_MS}ms; ` +
              `returning partial results (a wedged device or its CLI is unresponsive)\n`
          );
          resolve(fallback);
        }, BRANCH_DEADLINE_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The id interaction tools accept for this entry; undefined for a stopped VVD or AVD. */
function listedDeviceId(device: ListedDevice): string | undefined {
  if ("udid" in device && typeof device.udid === "string") return device.udid;
  if ("serial" in device && typeof device.serial === "string") return device.serial;
  if ("id" in device && typeof device.id === "string") return device.id;
  return undefined;
}

function listedHolder({ session, since, hold }: Holder): ListedHolder {
  const listed: ListedHolder = {
    session,
    since: new Date(since).toISOString(),
    hold: hold.until !== "call" && hold.untilRelease === true,
  };
  if (hold.until !== "call") listed.endsInSeconds = Math.ceil(hold.inMs / 1_000);
  return listed;
}

async function withClaim(device: ListedDevice, session: string | undefined): Promise<ListedDevice> {
  const id = listedDeviceId(device);
  if (id === undefined) return device;
  const key = claimKey(id);
  const claim = await deviceClaims.ownerOf(key, session);
  if (!claim) return device;
  const holder = claim === "another session" ? deviceClaims.holderOf(key, session) : undefined;
  return holder ? { ...device, claim, holder: listedHolder(holder) } : { ...device, claim };
}

function withUsage(
  devices: readonly ListedDevice[],
  registry: Registry
): Array<ListedDevice & DeviceUsage> {
  const ids = devices.map(listedDeviceId).filter((id): id is string => id !== undefined);
  const lastUse = lastDeviceUse(registry.getSnapshot().services, ids);
  const now = Date.now();
  return devices.map((d) => {
    // A shut-down device can still hold a session that outlived it, e.g. TvControl.
    if (readinessRank(d) !== 0) return d;
    const id = listedDeviceId(d);
    const used = id === undefined ? undefined : lastUse.get(id);
    if (used === undefined) return d;
    const idleSeconds = Math.max(0, Math.floor((now - used) / 1000));
    return { ...d, inUse: true, idleSeconds };
  });
}

function toListedExternal(device: ExternalDevice, foldable: boolean): ExternalListedDevice {
  return {
    capabilities: Array.from(device.capabilities).sort(),
    external: true,
    ...(foldable ? { foldable: true as const } : {}),
    id: device.id,
    kind: device.kind,
    name: device.name,
    platform: device.platform,
    provider: {
      id: device.provider.id,
      name: device.provider.name,
      ...(device.provider.workspace ? { workspace: device.provider.workspace } : {}),
    },
    state: device.state,
    /** Mirror the id into the key the agent associates with the platform. */
    ...(device.platform === "ios" ? { udid: device.id } : { serial: device.id }),
  };
}

/**
 * `foldableTimedOut`: the foldable check ran past its budget or the listing of
 * the provider's device set timed out, so `foldable` is unknown.
 */
type ExternalEntry = { device: ExternalDevice; foldable: boolean; foldableTimedOut: boolean };

/**
 * How long the external branch waits for the foldable check of its lent
 * simulators. The check reads the provider's device set and (the first time a
 * device type is seen) the device-type list and profile. Each of those `simctl`
 * and `plutil` calls has its own timeout and in series they can outlast
 * `BRANCH_DEADLINE_MS`, which would drop every lent device, Android ones
 * included. Past this budget or when the listing of the set times out inside
 * it, a lent simulator is listed without the flag and a note in the result
 * says so. The check keeps running and caches what it finds, so a later call
 * gets the flag once the device set answers in time.
 */
export const EXTERNAL_FOLDABLE_BUDGET_MS = 5_000;

/**
 * Pair each external device with whether it is a foldable simulator (the iPhone
 * Duo), read from the provider's device set. An agent needs the flag to know
 * `fold` applies, whoever drives the device. This runs inside the external
 * discovery branch, after the liveness probe, so it overlaps the other
 * branches. The branch's worst case is the probe plus
 * {@linkcode EXTERNAL_FOLDABLE_BUDGET_MS}, under
 * {@linkcode BRANCH_DEADLINE_MS}. {@linkcode checkFoldableSimulator} memoizes
 * every verdict the device set answers, so a simulator the set lists costs one
 * `simctl` call per tool-server run.
 */
async function withFoldableFlags(external: readonly ExternalDevice[]): Promise<ExternalEntry[]> {
  const simulators = external.filter(
    (device) => device.platform === "ios" && device.kind === "simulator"
  );

  if (simulators.length === 0) {
    return external.map((device) => ({ device, foldable: false, foldableTimedOut: false }));
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  const budget = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), EXTERNAL_FOLDABLE_BUDGET_MS);
  });

  try {
    return await Promise.all(
      external.map(async (device) => {
        if (!simulators.includes(device)) {
          return { device, foldable: false, foldableTimedOut: false };
        }

        /**
         * A rejection (`XcodeFirstLaunchPendingError` while Xcode's component
         * install is pending) must not escape: the branch's own `.catch` runs
         * before this step, so it would fail the whole call.
         */
        const verdict = await Promise.race([
          checkFoldableSimulator(device.id).catch(() => false),
          budget,
        ]);

        return {
          device,
          foldable: verdict === true,
          foldableTimedOut: verdict === "timed-out",
        };
      })
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Native ids a provider is currently claiming.
 *
 * The same device reaches this tool twice whenever the platform's own
 * discovery can also see it: `adb devices` always sees a provider's emulator,
 * and `simctl` sees its simulators once the provider's device set is listed in
 * `ios.additionalDeviceSets`. Drop the plain row in both cases, the external
 * entry is the one carrying the provider's attribution and capability grants,
 * and driving the bare id would spawn a second simulator-server against a
 * device already in use.
 */
function externalShadowIds(external: readonly ExternalDevice[]): Set<string> {
  return new Set(external.map((device) => device.nativeId));
}

const zodSchema = z.object({});

export const LIST_DEVICES_TOOL_ID = "list-devices";

export function createListDevicesTool(
  registry: Registry
): ToolDefinition<Record<string, never>, ListDevicesResult> {
  return {
    id: LIST_DEVICES_TOOL_ID,
    description: `List available targets (ready devices first): iOS simulators/iPhones, Android emulators/AVDs/phones, Chromium apps, Vega devices, <flag:harmonyos>HarmonyOS, </flag:harmonyos><flag:macos-apps>Mac apps, </flag:macos-apps>and Argent Cloud simulators (\`ios-remote\`).
Use when starting a session to discover target ids. Returns { devices, notes? }. Pass a ready device's \`udid\`, \`serial\`, or \`id\` to other tools; start stopped targets via \`boot-device\`. Use physical phones (\`kind: 'device'\`) only when asked. \`runtimeKind: 'tv'\` uses \`tv-remote\`, not gestures. Fails if device discovery errors; surface \`notes\` if a needed platform is unavailable. Skip a device with \`claim: 'another session'\`: another Argent session drives it. \`holder\` says which session, since when, whether it holds the device until it releases it (\`hold\`), and when its claim ends (\`endsInSeconds\`).
\`inUse: true\` marks a device that a tool call used through a session that is still open on this tool-server, which every agent on this argent install shares, so it may be yours or another agent's; \`idleSeconds\` is the time since a tool last used it, and a large value suggests a forgotten session. A device that is not running never carries them. Informational only; blind to other argent installs, other programs, tools that only run a platform command (e.g. \`reinstall-app\`, native profiling<flag:macos-apps> past \`native-profiler-start\` on a Mac app</flag:macos-apps>, \`native-network-logs\` and \`network-conditions\` on Android, screen recording past \`screen-recording-start\` on a local device, \`keyboard\` on Android and \`describe\` there without its helper app, \`tv-remote\` on Android TV, or \`boot-device\` while the device boots), a debugger session connected with a \`logicalDeviceId\`, <flag:harmonyos>HarmonyOS, </flag:harmonyos>and every Vega tool except the debugger and network tools.`,
    zodSchema,
    alwaysLoad: true,
    searchHint:
      "list devices simulators emulators avd serial udid ios android chromium vega <flag:harmonyos>harmony harmonyos </flag:harmonyos>app fire tv session start",
    readOnly: true,
    interaction: {
      startedMsg: () => "Listing devices",
      completedMsg: ({ result }) =>
        `Listed ${result.devices.length} ${result.devices.length === 1 ? "device" : "devices"}`,
      failedMsg: ({ failureSignal }) => `Failed to list devices: ${failureSignal.error_code}`,
    },
    services: () => ({}),
    async execute(_services, _params, ctx) {
      const harmonyEnabled = isHarmonyEnabled();
      const xcodeInstallPending = (["simctl", "devicectl"] as const).filter(
        xcodeFirstLaunchPending
      );
      // Wrapping even the already-self-bounded iOS / AVD-list / Chromium branches makes
      // the "no branch can hang the fan-out" guarantee universal. The deadline only
      // substitutes a fallback on *slowness*; a rejection still propagates, so the
      // `.catch(() => [])` wrappers (and the lack of one on iOS/AVDs) are unchanged.
      const [
        ios,
        iosPhysical,
        iosRemote,
        android,
        avds,
        chromium,
        vega,
        harmony,
        harmonyTargets,
        external,
        macos,
        cloudAndroid,
        remoteAdb,
      ] = await Promise.all([
        xcodeInstallPending.includes("simctl")
          ? { simulators: [], timedOut: false }
          : withDeadline(scanIosSimulators(), { simulators: [], timedOut: true }, "ios"),
        withDeadline(
          listIosPhysicalDevices().catch(() => []),
          [],
          "ios-physical"
        ),
        withDeadline(
          listRemoteIosSimulators(),
          {
            devices: [],
            cloud: {
              state: "unknown",
              reason: `the Argent Cloud client did not answer within ${BRANCH_DEADLINE_MS / 1000} seconds.`,
            } as CloudState,
          },
          "ios-remote"
        ),
        withDeadline(
          // list-devices is the one caller that surfaces TV vs mobile, so it pays for
          // runtimeKind's extra per-device probe. The explicit `adb devices` bound
          // (not runAdb's 30s default) keeps this branch under BRANCH_DEADLINE_MS.
          listAndroidDevices({ runtimeKind: true, devicesTimeoutMs: ADB_DEVICES_TIMEOUT_MS })
            .then(nameBootingEmulators)
            .catch(() => []),
          [],
          "android"
        ),
        withDeadline(listAvds(), [], "avds"),
        withDeadline(
          discoverChromiumDevices().catch(() => []),
          [],
          "chromium"
        ),
        withDeadline(
          listVegaDevices().catch(() => []),
          [],
          "vega"
        ),
        harmonyEnabled
          ? withDeadline(
              listHarmonyInstances().catch(() => []),
              [],
              "harmony"
            )
          : [],
        harmonyEnabled
          ? withDeadline(
              listHarmonyHdcTargets().catch(() => []),
              [],
              "harmony-hdc"
            )
          : [],
        /**
         * One directory stat when no provider is registered (the common case)
         * and a short HTTP probe per provider otherwise, then the foldable
         * check of each lent simulator.
         */
        withDeadline(
          listExternalDevices()
            .catch(() => [])
            .then(withFoldableFlags),
          [],
          "external"
        ),
        withDeadline(
          listMacosApps().catch(() => []),
          [],
          "macos"
        ),
        withDeadline(
          cloudAndroidListing().catch((): Awaited<ReturnType<typeof cloudAndroidListing>> => ({
            offer: false,
            held: new Map<string, CloudAndroidHeldEntry>(),
          })),
          { offer: false, held: new Map<string, CloudAndroidHeldEntry>() },
          "cloud-android"
        ),
        withDeadline(
          remoteAdbListing(LISTING_REMOTE_ADB_BUDGET_MS).catch((): RemoteAdbListing => []),
          [],
          "remote-adb"
        ),
      ]);
      const remoteHeld = new Map(
        remoteAdb.flatMap(({ cloud, held }) =>
          held.map((h) => [h.serial, { ...h, cloudName: cloud.label }] as const)
        )
      );

      const externalShadows = externalShadowIds(external.map(({ device }) => device));

      const iosTagged: IosDevice[] = ios.simulators
        .filter((simulator) => !externalShadows.has(simulator.udid))
        .map((simulator) => ({ platform: "ios", kind: "simulator", ...simulator }));

      iosTagged.sort(sortIos);
      const iosPhysicalTagged: IosPhysicalDevice[] = iosPhysical
        .filter((d) => !externalShadows.has(d.udid))
        .map((d) => ({
          platform: "ios",
          kind: "device",
          udid: d.udid,
          name: d.name,
          state:
            d.transportType === "wired" || d.transportType === "localNetwork"
              ? "connected"
              : "paired",
          runtime: d.osVersion ? `iOS ${d.osVersion} (physical device)` : "iOS (physical device)",
          model: d.model,
          developerModeEnabled: d.developerModeEnabled,
          pairingState: d.pairingState,
          transportType: d.transportType,
          tunnelState: d.tunnelState,
        }));
      const iosRemoteSorted = [...iosRemote.devices].sort(sortIosRemote);
      // One config.ini read per AVD name, shared by the running emulators and the AVD list.
      const foldableAvds = new Set(
        (
          await Promise.all(
            [...new Set([...avds.map((a) => a.name), ...android.map((d) => d.avdName)])]
              .filter((name): name is string => name !== null)
              .map(async (name) => ((await isFoldableAvd(name)) ? name : null))
          )
        ).filter((name): name is string => name !== null)
      );
      const androidTagged: AndroidDevice[] = android.map((d) => {
        const heldCloud = cloudAndroid.held.get(d.serial);
        const heldRemote = remoteHeld.get(d.serial);
        const isFoldable =
          (d.avdName !== null && foldableAvds.has(d.avdName)) ||
          heldCloud?.config?.foldable === true;
        return {
          platform: "android",
          serial: d.serial,
          state: d.state,
          isEmulator: d.isEmulator,
          kind: d.isEmulator ? "emulator" : "device",
          model: d.model,
          avdName: d.avdName,
          sdkLevel: d.sdkLevel,
          runtimeKind: d.runtimeKind,
          ...(isFoldable ? { foldable: true as const } : {}),
          ...(heldCloud
            ? {
                cloud: true as const,
                instanceId: heldCloud.instanceId,
                ...(heldCloud.config ? { config: heldCloud.config } : {}),
              }
            : {}),
          ...(heldRemote
            ? {
                cloud: true as const,
                instanceId: heldRemote.instanceId,
                cloudName: heldRemote.cloudName,
              }
            : {}),
        };
      });
      // Drop a running VVD's adb shadow row so it appears only once (as vega),
      // and likewise any serial an external provider has claimed.
      const vvdShadowSerials = await resolveVvdShadowAdbSerials(androidTagged, vega);
      // An ended cloud lease that adb could not disconnect yet: no device behind it any more.
      const listedSerials = androidTagged.map((d) => d.serial);
      const shadowSerials = new Set([
        ...vvdShadowSerials,
        ...externalShadows,
        ...endedCloudAndroidSerials(listedSerials),
        ...endedRemoteAdbSerials(listedSerials),
      ]);
      const androidDeduped = filterVvdShadowsFromAndroid(androidTagged, shadowSerials);
      // A running AVD is listed once, as its emulator; the rest can be booted by name.
      const runningAvds = new Set(
        android
          .filter((d) => d.isEmulator)
          .map((d) => d.avdName)
          .filter((n) => n !== null)
      );
      const avdEntries: AndroidAvdEntry[] = avds
        .filter((a) => !runningAvds.has(a.name))
        .map((a) => ({
          platform: "android",
          kind: "avd",
          avdName: a.name,
          state: "stopped",
          ...(foldableAvds.has(a.name) ? { foldable: true as const } : {}),
        }));
      const cloudAndroidEntries: AndroidCloudEntry[] = !cloudAndroid.offer
        ? []
        : cloudAndroid.catalog && cloudAndroid.catalog.presets.length > 0
          ? cloudAndroid.catalog.presets.map((preset) => ({
              platform: "android",
              kind: "cloud",
              udid: cloudAndroidPresetDeviceId(preset.id),
              name: preset.label,
              state: "stopped",
              cloud: true,
              formFactor: preset.form_factor,
              screen: { width: preset.width, height: preset.height, density: preset.density },
              apiLevels: preset.api_levels,
              ...(preset.foldable ? { foldable: true as const } : {}),
            }))
          : [
              {
                platform: "android",
                kind: "cloud",
                udid: CLOUD_ANDROID_DEVICE_ID,
                name: "Argent Cloud Android emulator",
                state: "stopped",
                cloud: true,
              },
            ];
      const androidListed: AndroidListed[] = [
        ...androidDeduped,
        ...avdEntries,
        ...cloudAndroidEntries,
        ...remoteAdbEntries(remoteAdb),
      ];
      androidListed.sort(sortAndroid);

      const harmonyTagged: HarmonyDevice[] = [
        ...harmonyTargets.map((t): HarmonyDevice => ({
          platform: "harmony",
          udid: harmonyDeviceId(t.connectKey),
          name: t.connectKey,
          kind: "device",
          state: t.state,
          connection: t.connection,
        })),
        ...harmony.map((h): HarmonyDevice => ({
          platform: "harmony",
          udid: harmonyEmulatorId(h.name),
          name: h.name,
          kind: "emulator",
          state: h.running ? "running" : "stopped",
          deviceType: h.deviceType,
          osVersion: h.osVersion,
        })),
      ];

      const devices: ListedDevice[] = [
        ...iosTagged,
        ...iosPhysicalTagged,
        ...iosRemoteSorted,
        ...androidListed,
        ...chromium.map(({ platform, ...rest }): ChromiumListedDevice => ({
          platform,
          kind: "app",
          ...rest,
        })),
        ...macos,
        ...vega,
        ...harmonyTagged,
        ...external.map(({ device, foldable }) => toListedExternal(device, foldable)),
      ];
      devices.sort((a, b) => readinessRank(a) - readinessRank(b));
      const listed = await Promise.all(devices.map((device) => withClaim(device, ctx?.session)));

      const [localIos, androidSdk] = await Promise.all([
        xcodeInstallPending.includes("simctl") ? true : canRunLocalIos(ios.simulators.length > 0),
        android.length > 0 || avds.length > 0 ? true : androidSdkFound(),
      ]);
      const iosNote = iosReachNote(
        { localIos, darwin: process.platform === "darwin" },
        iosRemote.cloud,
        (iosRemote.cloud.state === "logged-out" || iosRemote.cloud.state === "unknown") && localIos
          ? await usedArgentCloudRecently()
          : false
      );

      const foldableTimedOut = external
        .filter((entry) => entry.foldableTimedOut)
        .map(({ device }) => device.name);

      const adbPrefix = adbCommandPrefix(process.env);
      const cloudNote = cloudAndroidNote({
        offer: cloudAndroid.offer,
        hasCatalog: Boolean(cloudAndroid.catalog && cloudAndroid.catalog.presets.length > 0),
        heldSerials: [...cloudAndroid.held.keys()],
      });
      const notes = [
        ...(iosNote ? [iosNote] : []),
        ...(androidSdk ? [] : [ANDROID_SDK_MISSING_NOTE]),
        ...(cloudNote ? [cloudNote] : []),
        ...remoteAdbNote(remoteAdb),
        ...(xcodeInstallPending.length > 0 ? [xcodeFirstLaunchHint(xcodeInstallPending)] : []),
        ...(ios.timedOut ? [iosListTimedOutHint()] : []),
        ...(external.length > 0 ? [EXTERNAL_DEVICES_HINT] : []),
        ...(foldableTimedOut.length > 0 ? [foldableCheckTimedOutHint(foldableTimedOut)] : []),
        ...(adbPrefix ? [adbServerHint(adbPrefix)] : []),
      ];

      return { devices: withUsage(listed, registry), ...(notes.length > 0 ? { notes } : {}) };
    },
  };
}
