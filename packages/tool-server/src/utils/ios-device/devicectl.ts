import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { isIPv6 } from "node:net";
import {
  FAILURE_CODES,
  subprocessFailureMetadata,
  withFailureSignal,
  type FailureKind,
  type FailureSignal,
} from "@argent/registry";
import { appendHintToMessage } from "./usbmux-protocol";
import { assertXcodeFirstLaunchDone } from "../dependency-errors";

/**
 * Wrappers around `xcrun devicectl` for discovery, app lifecycle, and connection readiness.
 */

const execFileAsync = promisify(execFile);

const DEVICECTL_TIMEOUT_MS = 20_000;
const DEVICECTL_INSTALL_TIMEOUT_MS = 120_000;
const DEVICECTL_LIST_TIMEOUT_MS = 8_000;
const DEVICECTL_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

interface IosPhysicalDevice {
  /** Dashed hardware UDID (e.g. `00008110-000978540290401E`). */
  udid: string;
  name: string;
  /** Marketing name when available (e.g. "iPhone 13"). */
  model: string | null;
  osVersion: string | null;
  developerModeEnabled: boolean | null;
  /** CoreDevice pairing state, e.g. "paired". */
  pairingState: string | null;
  /**
   * How CoreDevice currently reaches the device: USB or a network tunnel.
   */
  transportType: string | null;
  tunnelState: string | null;
}

class IosDeviceControlError extends Error {
  /** Callers may branch on this. The message already includes the same text. */
  readonly hint: string | null;

  constructor(message: string, opts?: { hint?: string; cause?: unknown }) {
    super(appendHintToMessage(message, opts?.hint));

    this.name = "IosDeviceControlError";
    this.hint = opts?.hint ?? null;

    if (opts?.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

/** The hint for a devicectl failure that matches no specific cause. */
export const GENERIC_DEVICECTL_HINT =
  "Ensure the device is unlocked, trusted, and visible in Xcode > Devices, then retry.";

/**
 * Map devicectl failure output to an actionable hint. `bundleId` is the app a
 * `process launch` targeted, when the command targeted one; it enables the
 * not-installed hint, which names the app.
 */
function resolveDevicectlHint(output: string, bundleId?: string): string {
  const lower = output.toLowerCase();

  // devicectl wraps every `process launch` failure as "failed to launch" with
  // CoreDeviceError 10002, so the specific causes are checked first; the
  // hedged 10002 arm below is the fallback for a preflight failure that gives
  // no other clue.
  if (lower.includes("developer disk image") || lower.includes("developer mode is disabled")) {
    return (
      "Enable Developer Mode on the device (Settings > Privacy & Security > " +
      "Developer Mode), restart it when prompted, then retry."
    );
  }

  // SpringBoard reports a bundle id it does not know as its app-info provider
  // (FBSApplicationLibrary) returning nil; other toolchain versions say so
  // directly. Scoped to commands that name an app so a "could not be found"
  // about the device itself never reads as a missing app.
  if (
    bundleId !== undefined &&
    (lower.includes("fbsapplicationlibrary") ||
      lower.includes("could not be found") ||
      lower.includes("not installed"))
  ) {
    return `${bundleId} is not installed on the device; install it with reinstall-app, then retry.`;
  }

  if (lower.includes("must be paired") || lower.includes("pairing")) {
    return "Connect the device by cable, accept the Trust prompt, enter the device passcode, then retry.";
  }

  // CoreDeviceError 10002 covers any failed preflight check: a locked screen
  // is the common cause, but a pending system prompt blocks launches too.
  if (lower.includes("failed to launch") || lower.includes("10002")) {
    return "Unlock the device and keep the screen awake, then retry; if it is already unlocked, check the phone's screen: a pending system prompt (for example a default-app choice) also blocks launches.";
  }

  if (lower.includes("device is busy") || lower.includes("connecting")) {
    return "Keep the device unlocked and connected until it shows as available in Xcode > Devices, then retry.";
  }

  if (lower.includes("timed out")) {
    return "Reconnect the cable, unlock the device, and retry; restarting Xcode's device services can help.";
  }

  return GENERIC_DEVICECTL_HINT;
}

interface RunDevicectlOptions {
  timeoutMs?: number;
  /** When set, appends `--json-output <tmpfile>` and returns the parsed JSON. */
  json?: boolean;
  /** The bundle id the command targets, when it targets one; enables the not-installed hint. */
  bundleId?: string;
}

async function runDevicectl(
  args: string[],
  action: string,
  opts: RunDevicectlOptions = {}
): Promise<{ stdout: string; stderr: string; json: unknown | null }> {
  assertXcodeFirstLaunchDone("devicectl");
  const timeoutMs = opts.timeoutMs ?? DEVICECTL_TIMEOUT_MS;
  let jsonPath: string | null = null;
  const argv = ["devicectl", ...args];

  if (opts.json) {
    // devicectl writes JSON to a file. stdout and stderr are only for error-hint matching.
    jsonPath = path.join(os.tmpdir(), `argent-devicectl-${process.pid}-${randomUUID()}.json`);
    argv.push("--json-output", jsonPath);
  }

  try {
    const { stdout, stderr } = await execFileAsync("xcrun", argv, {
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: DEVICECTL_MAX_OUTPUT_BYTES,
    });

    let json: unknown | null = null;

    if (jsonPath) {
      try {
        json = JSON.parse(await fs.readFile(jsonPath, "utf8"));
      } catch {
        json = null;
      }
    }

    return { stdout, stderr, json };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    const output = [e.stdout ?? "", e.stderr ?? "", e.message ?? ""].join("\n");

    // Error payloads are still written to --json-output. Keep them for callers.
    let errorJson: unknown | null = null;

    if (jsonPath) {
      try {
        errorJson = JSON.parse(await fs.readFile(jsonPath, "utf8"));
      } catch {
        errorJson = null;
      }
    }

    throw withFailureSignal(
      new IosDeviceControlError(`Failed to ${action}: ${firstLine(e.stderr || e.message)}`, {
        hint: resolveDevicectlHint(output, opts.bundleId),
        cause: Object.assign(error as Error, { devicectlJson: errorJson }),
      }),
      {
        error_code: FAILURE_CODES.IOS_DEVICECTL_COMMAND_FAILED,
        failure_stage: "ios_devicectl_command",
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(error, "devicectl"),
      }
    );
  } finally {
    if (jsonPath) await fs.rm(jsonPath, { force: true }).catch(() => {});
  }
}

function firstLine(text: string | undefined): string {
  return (text ?? "").trim().split("\n")[0] ?? "";
}

interface DevicectlListPayload {
  result?: {
    devices?: Array<{
      identifier?: string;
      hardwareProperties?: {
        udid?: string;
        platform?: string;
        productType?: string;
        marketingName?: string;
        reality?: string;
      };
      deviceProperties?: {
        name?: string;
        osVersionNumber?: string;
        developerModeStatus?: string;
      };
      connectionProperties?: {
        pairingState?: string;
        transportType?: string;
        tunnelState?: string;
      };
    }>;
  };
}

/**
 * List physical iPhones CoreDevice can currently see. Physical-device support
 * is iPhone-only for now: iPads are deliberately skipped. Returns an empty
 * list off-macOS and when devicectl is missing, refused, or fails.
 */
export async function listIosPhysicalDevices(): Promise<IosPhysicalDevice[]> {
  if (process.platform !== "darwin") {
    return [];
  }

  let json: unknown;
  try {
    ({ json } = await runDevicectl(["list", "devices"], "list devices", {
      json: true,
      timeoutMs: DEVICECTL_LIST_TIMEOUT_MS,
    }));
  } catch {
    // Discovery is best-effort: a missing or failing devicectl reads as no
    // physical devices rather than failing the whole device listing.
    return [];
  }

  const payload = json as DevicectlListPayload | null;
  const devices = payload?.result?.devices ?? [];
  const out: IosPhysicalDevice[] = [];

  for (const d of devices) {
    const hardwareProperties = d.hardwareProperties ?? {};
    const udid = hardwareProperties.udid ?? d.identifier;

    if (!udid) {
      continue;
    }

    const platform = (hardwareProperties.platform ?? "").toLowerCase();
    const productType = hardwareProperties.productType ?? null;

    // Physical hardware only. Real phones report reality "physical". Simulators report "simulated".
    // The field is absent on older toolchains. Only an explicit non-physical value skips the row.
    if (hardwareProperties.reality != null && hardwareProperties.reality !== "physical") {
      continue;
    }

    // Physical-device support is iPhone-only for now: iPads are deliberately
    // skipped. This runs after the reality check so only real hardware is
    // considered at all.
    if (/^ipad/i.test(productType ?? "")) {
      continue;
    }

    const isSupportedProductType = /^iphone/i.test(productType ?? "");

    if (platform !== "ios" && !isSupportedProductType) {
      continue;
    }

    out.push({
      udid,
      name: d.deviceProperties?.name ?? productType ?? udid,
      model: hardwareProperties.marketingName ?? productType ?? null,
      osVersion: d.deviceProperties?.osVersionNumber ?? null,
      developerModeEnabled:
        d.deviceProperties?.developerModeStatus == null
          ? null
          : d.deviceProperties.developerModeStatus === "enabled",
      pairingState: d.connectionProperties?.pairingState ?? null,
      transportType: d.connectionProperties?.transportType ?? null,
      tunnelState: d.connectionProperties?.tunnelState ?? null,
    });
  }
  return out;
}

/** Install a .app / .ipa onto the device. */
export async function installApp(udid: string, installablePath: string): Promise<void> {
  await runDevicectl(
    ["device", "install", "app", "--device", udid, installablePath],
    "install app",
    {
      timeoutMs: DEVICECTL_INSTALL_TIMEOUT_MS,
    }
  );
}

/** The file URL of the installed app's bundle, or null when the app is not installed. */
export async function installedAppUrl(udid: string, bundleId: string): Promise<string | null> {
  const { json } = await runDevicectl(
    ["device", "info", "apps", "--device", udid, "--bundle-id", bundleId],
    `look up ${bundleId}`,
    { json: true }
  );
  const result = (
    json as { result?: { apps?: Array<{ bundleIdentifier?: string; url?: string }> } } | null
  )?.result;
  // A list with no match means not installed; no list at all is not a verdict.
  if (!result?.apps) throw new Error(`devicectl returned no app list for ${bundleId}.`);
  return result.apps.find((app) => app.bundleIdentifier === bundleId)?.url ?? null;
}

/** Any app on the device, system and App Store apps included, or null when it is not installed. */
export async function findInstalledApp(
  udid: string,
  bundleId: string
): Promise<{ removable: boolean } | null> {
  const { json } = await runDevicectl(
    ["device", "info", "apps", "--device", udid, "--bundle-id", bundleId, "--include-all-apps"],
    `look up ${bundleId}`,
    { json: true }
  );
  const apps = (
    json as { result?: { apps?: Array<{ bundleIdentifier?: string; removable?: boolean }> } } | null
  )?.result?.apps;
  if (!apps) throw new Error(`devicectl returned no app list for ${bundleId}.`);
  const app = apps.find((entry) => entry.bundleIdentifier === bundleId);
  return app ? { removable: app.removable !== false } : null;
}

/**
 * The text on the device's general pasteboard, empty when it holds no text.
 * Needs a devicectl that has `device pasteboard`.
 */
export async function readPasteboardText(udid: string): Promise<string> {
  const { stdout, json } = await runDevicectl(
    ["device", "pasteboard", "paste", "--device", udid],
    "read the pasteboard",
    { json: true }
  );
  // With no text on the pasteboard, devicectl exits 0 and prints a notice to stdout.
  const size = (json as { result?: { contentSize?: number } } | null)?.result?.contentSize;
  if (typeof size !== "number") throw new Error("devicectl returned no pasteboard result.");
  return size === 0 ? "" : stdout;
}

/** Put text on the device's general pasteboard. Needs a devicectl that has `device pasteboard`. */
export async function setPasteboardText(udid: string, text: string): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-pasteboard-"));
  const file = path.join(dir, "text.txt");
  try {
    await fs.writeFile(file, text);
    await runDevicectl(
      ["device", "pasteboard", "copy", "--device", udid, "--file", file],
      "set the pasteboard"
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** An app a developer installed on the device. */
export interface DeveloperApp {
  bundleId: string;
  /** The name the home screen shows. */
  name: string;
  /** File URL of the installed `.app` bundle. */
  url: string;
}

/**
 * The apps a developer installed (Xcode, devicectl, or a development build), which is
 * devicectl's default list. System and App Store apps are left out.
 */
export async function listDeveloperApps(udid: string): Promise<DeveloperApp[]> {
  const { json } = await runDevicectl(
    ["device", "info", "apps", "--device", udid],
    "list installed apps",
    { json: true }
  );
  const apps = (
    json as {
      result?: { apps?: Array<{ bundleIdentifier?: string; name?: string; url?: string }> };
    } | null
  )?.result?.apps;
  if (!apps) throw new Error("devicectl returned no app list.");
  const out: DeveloperApp[] = [];
  for (const app of apps) {
    if (!app.bundleIdentifier || !app.url) continue;
    out.push({
      bundleId: app.bundleIdentifier,
      name: app.name ?? app.bundleIdentifier,
      url: app.url,
    });
  }
  return out;
}

/** A process running on the device. */
interface DeviceProcess {
  pid: number;
  /** File URL of the executable. */
  executable: string;
}

/** Every process running on the device. */
export async function listDeviceProcesses(udid: string): Promise<DeviceProcess[]> {
  const { json } = await runDevicectl(
    ["device", "info", "processes", "--device", udid],
    "list running processes",
    { json: true }
  );
  const processes = (
    json as {
      result?: { runningProcesses?: Array<{ executable?: string; processIdentifier?: number }> };
    } | null
  )?.result?.runningProcesses;
  if (!processes) throw new Error("devicectl returned no process list.");
  const out: DeviceProcess[] = [];
  for (const entry of processes) {
    if (typeof entry.processIdentifier !== "number" || !entry.executable) continue;
    out.push({ pid: entry.processIdentifier, executable: entry.executable });
  }
  return out;
}

/** Terminate a process by pid. */
export async function terminateDeviceProcess(udid: string, pid: number): Promise<void> {
  await runDevicectl(
    ["device", "process", "terminate", "--device", udid, "--pid", String(pid)],
    `terminate process ${pid}`
  );
}

/**
 * True when a devicectl process `executable` is the main executable of the app
 * installed at `appUrl`, not one of its extensions. devicectl reports both as
 * file URLs, which percent-encode spaces and non-ASCII names.
 */
export function isAppExecutable(executable: string, appUrl: string): boolean {
  const decode = (url: string) => {
    try {
      return decodeURI(url);
    } catch {
      // Not a valid URI escape sequence: compare the raw text.
      return url;
    }
  };
  // `<container UUID>/<Name>.app`, so a /var and a /private/var spelling still match.
  const bundle = decode(appUrl).replace(/\/+$/, "").split("/").slice(-2).join("/");
  const rest = decode(executable).split(`/${bundle}/`)[1];
  return Boolean(rest) && !rest!.includes("/");
}

/** Uninstall by bundle id. Missing apps count as success. */
export async function uninstallApp(udid: string, bundleId: string): Promise<void> {
  try {
    await runDevicectl(["device", "uninstall", "app", "--device", udid, bundleId], "uninstall app");
  } catch (error) {
    const text = String((error as Error & { cause?: { stderr?: string } }).cause?.stderr ?? error);

    if (/not installed|not found|no such file/i.test(text)) {
      return;
    }

    throw error;
  }
}

interface LaunchAppOptions {
  terminateExisting?: boolean;
  /** Deliver this URL to the app at launch through the payload-url flag. */
  payloadUrl?: string;
  /** Arguments for the app process. */
  args?: string[];
}

/**
 * Launch an installed app by bundle id.
 *
 * @param opts.terminateExisting kill an already-running instance first.
 * @param opts.payloadUrl pass this URL to the app at launch.
 * @param opts.args pass these arguments to the app process.
 */
export async function launchApp(
  udid: string,
  bundleId: string,
  opts: LaunchAppOptions = {}
): Promise<void> {
  const args = ["device", "process", "launch", "--device", udid];

  if (opts.terminateExisting) {
    args.push("--terminate-existing");
  }

  if (opts.payloadUrl) {
    args.push("--payload-url", opts.payloadUrl);
  }

  args.push(bundleId);

  // Without `--`, devicectl parses an argument like `-FeatureFlag` as its own
  // option. The app also receives the `--` as its first argument; UserDefaults
  // overrides still apply.
  if (opts.args?.length) {
    args.push("--", ...opts.args);
  }

  await runDevicectl(args, `launch ${bundleId}`, { bundleId });
}

interface DeviceConnectionInfo {
  transportType: string | null;
  tunnelState: string | null;
  tunnelAddress: string | null;
}

interface ConnectionProperties {
  transportType?: string;
  tunnelState?: string;
  tunnelIPAddress?: string;
}

function coreDeviceTunnelAddress(connection: ConnectionProperties | undefined): string | null {
  const address = connection?.tunnelIPAddress;
  return connection?.transportType === "localNetwork" &&
    connection.tunnelState === "connected" &&
    typeof address === "string" &&
    isIPv6(address) &&
    /^f[cd]/i.test(address)
    ? address
    : null;
}

interface DevicectlDetailsPayload {
  result?: {
    connectionProperties?: ConnectionProperties;
    device?: { connectionProperties?: ConnectionProperties };
  };
}

/**
 * Read the device's CoreDevice connection details.
 */
async function deviceInfoDetails(
  udid: string,
  opts: { timeoutSeconds?: number } = {}
): Promise<DeviceConnectionInfo> {
  const timeoutSeconds = opts.timeoutSeconds ?? 10;

  const { json } = await runDevicectl(
    ["device", "info", "details", "--device", udid, "--timeout", String(timeoutSeconds)],
    "read device details",
    { json: true, timeoutMs: (timeoutSeconds + 5) * 1000 }
  );

  const payload = json as DevicectlDetailsPayload | null;

  const conn =
    payload?.result?.connectionProperties ?? payload?.result?.device?.connectionProperties;

  return {
    transportType: conn?.transportType ?? null,
    tunnelState: conn?.tunnelState ?? null,
    tunnelAddress: coreDeviceTunnelAddress(conn),
  };
}

/** Whether the phone is locked right now. False when devicectl cannot tell. */
export async function isPhoneLocked(udid: string): Promise<boolean> {
  const { json } = await runDevicectl(
    ["device", "info", "lockState", "--device", udid, "--timeout", "10"],
    "read the lock state",
    { json: true, timeoutMs: 15_000 }
  ).catch(() => ({ json: null }));

  return (
    (json as { result?: { passcodeRequired?: boolean } } | null)?.result?.passcodeRequired === true
  );
}

/** Signal for a readiness verdict devicectl answered without itself failing. */
function readyFailureSignal(error_kind: FailureKind): FailureSignal {
  return {
    error_code: FAILURE_CODES.IOS_DEVICECTL_COMMAND_FAILED,
    failure_stage: "ios_device_ready",
    failure_area: "tool_server",
    error_kind,
    failure_command: "devicectl",
  };
}

/**
 * Ensure USB or a connected CoreDevice tunnel is available.
 * Return the tunnel address for network devices, or null for USB.
 */
export async function ensureDeviceReady(udid: string): Promise<string | null> {
  const info = await deviceInfoDetails(udid, { timeoutSeconds: 15 });

  if (info.tunnelAddress) {
    return info.tunnelAddress;
  }

  if (info.transportType === "localNetwork") {
    throw withFailureSignal(
      new IosDeviceControlError("The device has no connected CoreDevice IPv6 tunnel", {
        hint: "Keep the device unlocked and connected in Xcode, then retry.",
      }),
      readyFailureSignal("network")
    );
  }

  // Older toolchains omit transportType; they retain the USB path.
  if (info.transportType != null && info.transportType !== "wired") {
    throw withFailureSignal(
      new IosDeviceControlError(`Device transport is ${info.transportType}, not wired`, {
        hint: "Connect the device by USB cable and unlock it, then retry.",
      }),
      readyFailureSignal("not_found")
    );
  }

  if (info.tunnelState === "connecting") {
    throw withFailureSignal(
      new IosDeviceControlError("Device tunnel is still connecting", {
        hint: "Keep the device unlocked and connected; retry in a few seconds.",
      }),
      readyFailureSignal("network")
    );
  }

  return null;
}
