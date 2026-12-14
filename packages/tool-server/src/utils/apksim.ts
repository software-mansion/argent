import { createConnection } from "node:net";
import { access, readdir, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PNG } from "pngjs";
import {
  FAILURE_CODES,
  FailureError,
  TypedEventEmitter,
  getFailureSignal,
  type DeviceInfo,
  type ServiceEvents,
  type ServiceInstance,
} from "@argent/registry";
import type { AndroidDevtoolsApi } from "../blueprints/android-devtools";
import type { SimulatorServerApi } from "../blueprints/simulator-server";
import { adbShell, shellQuote } from "./adb";
import { parseManifestLauncherActivity, readZipEntry } from "./apk-package";
import { getAndroidScreenSize } from "./android-screen";
import { isAndroidEmulatorSerial } from "./device-info";
import { scaleDecodedPng } from "./png-scale";
import type { SimulatorServerTransport } from "./simulator-client";

/**
 * apksim runs each Android app as a host process. Its adbd registers with adb
 * as an emulator serial, runs one command per `adb shell` call and has no
 * uiautomator, screencap or working `input`, so Argent reads the screen and
 * sends touches over the control socket of the app's process instead.
 */
export async function isApksim(serial: string): Promise<boolean> {
  if (!isAndroidEmulatorSerial(serial)) return false;
  const value = await adbShell(serial, "getprop ro.droidsim", { timeoutMs: 5_000 }).catch(() => "");
  return value.trim() === "1";
}

function runDir(): string {
  return join(process.env.DROIDSIM_ROOT ?? join(homedir(), ".apksim"), "run");
}

async function controlSockets(): Promise<string[]> {
  const names = await readdir(runDir()).catch(() => []);
  const sockets = await Promise.all(
    names.map(async (name) => {
      const path = join(runDir(), name, "control.sock");
      const info = await stat(path).catch(() => null);
      return info?.isSocket() ? { path, startedMs: info.mtimeMs } : null;
    })
  );
  return sockets
    .filter((socket) => socket !== null)
    .sort((a, b) => b.startedMs - a.startedMs)
    .map((socket) => socket.path);
}

const CONTROL_TIMEOUT_MS = 10_000;

function controlError(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.APKSIM_CONTROL_FAILED,
    failure_stage: "apksim_control",
    failure_area: "tool_server",
    error_kind: "subprocess",
  });
}

type ControlReply = { ok: true; body: Buffer } | { ok: false; error: string };

export function parseControlReply(data: Buffer): ControlReply | null {
  const newline = data.indexOf(10);
  if (newline < 0) return null;
  const head = data.toString("utf8", 0, newline);
  const length = /^OK (\d+)$/.exec(head)?.[1];
  if (length === undefined) return { ok: false, error: head.replace(/^ERR\s*/, "") };
  const end = newline + 1 + Number(length);
  return data.length < end ? null : { ok: true, body: data.subarray(newline + 1, end) };
}

function sendControl(socketPath: string, command: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = Buffer.alloc(0);
    socket.setTimeout(CONTROL_TIMEOUT_MS, () =>
      socket.destroy(
        controlError(`apksim did not answer '${command}' within ${CONTROL_TIMEOUT_MS} ms.`)
      )
    );
    socket.on("connect", () => socket.write(`${command}\n`));
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const reply = parseControlReply(received);
      if (!reply) return;
      socket.destroy();
      if (reply.ok) resolve(reply.body);
      else reject(controlError(`apksim refused '${command}': ${reply.error}`));
    });
    socket.on("error", reject);
    socket.on("close", () =>
      reject(controlError(`apksim closed the connection before answering '${command}'.`))
    );
  });
}

function isStaleSocket(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ECONNREFUSED" || code === "ENOENT";
}

function noAppRunning(): FailureError {
  return new FailureError(
    "No app is running on apksim, which has no home screen. Start one with launch-app.",
    {
      error_code: FAILURE_CODES.APKSIM_NO_APP_RUNNING,
      failure_stage: "apksim_control",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

async function apksimCommand(command: string): Promise<Buffer> {
  for (const socket of await controlSockets()) {
    try {
      return await sendControl(socket, command);
    } catch (err) {
      if (!isStaleSocket(err)) throw err;
    }
  }
  throw noAppRunning();
}

function isNoAppRunning(err: unknown): boolean {
  return getFailureSignal(err)?.error_code === FAILURE_CODES.APKSIM_NO_APP_RUNNING;
}

async function installedApk(serial: string, bundleId: string): Promise<string | null> {
  const out = await adbShell(serial, `pm path ${shellQuote(bundleId)}`).catch(() => "");
  const devicePath = /^package:(.+)$/m.exec(out)?.[1]?.trim();
  if (!devicePath) return null;
  for (const instance of await readdir(runDir()).catch(() => [])) {
    const hostPath = join(runDir(), instance, devicePath);
    if (
      await access(hostPath).then(
        () => true,
        () => false
      )
    )
      return hostPath;
  }
  return null;
}

/**
 * The launcher activity from the app's manifest: apksim's package manager
 * does not resolve intents for `cmd package resolve-activity`.
 */
export async function apksimLauncherActivity(serial: string, bundleId: string): Promise<string> {
  const apk = await installedApk(serial, bundleId);
  const activity = apk
    ? parseManifestLauncherActivity(await readZipEntry(apk, "AndroidManifest.xml"))
    : null;
  if (activity) return activity;
  throw new FailureError(
    apk
      ? `${bundleId} declares no launcher activity: pass an explicit \`activity\`.`
      : `${bundleId} is not installed on ${serial}: install it with \`reinstall-app\`.`,
    {
      error_code: FAILURE_CODES.ANDROID_LAUNCH_ACTIVITY_RESOLVE_FAILED,
      failure_stage: "android_launch_resolve_activity",
      failure_area: "tool_server",
      error_kind: "subprocess",
    }
  );
}

interface ViewNode {
  class?: string;
  virtual?: boolean;
  id?: string | null;
  resourceId?: string | null;
  bounds?: number[];
  shown?: boolean;
  text?: string | null;
  desc?: string | null;
  clickable?: boolean;
  enabled?: boolean;
  focusable?: boolean;
  focused?: boolean;
  selected?: boolean;
  children?: ViewNode[];
}

interface ViewWindow {
  title?: string;
  type?: number;
  root?: ViewNode;
}

interface Display {
  width: number;
  height: number;
  rotation: number;
}

export interface ViewDump {
  display: Display;
  windows: ViewWindow[];
}

/** apksim reports the rotation in degrees, Android's surface rotation counts quarter turns. */
function surfaceRotation(rotation: number): number {
  return rotation > 3 ? Math.round(rotation / 90) % 4 : rotation;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A Compose test tag comes as the `id` of an accessibility node. */
function identifier(node: ViewNode): string {
  return node.resourceId ?? node.id ?? "";
}

/**
 * A view with nothing to read, tap or select by, such as DecorView or the
 * Compose host. Accessibility reports these as layouts, which the parsers prune.
 */
function isPlainView(node: ViewNode): boolean {
  const id = identifier(node);
  return (
    !node.virtual &&
    !node.text &&
    !node.desc &&
    !node.clickable &&
    (!id || id.startsWith("android:"))
  );
}

function nodeXml(node: ViewNode, pkg: string, windowAttrs: Record<string, string> = {}): string {
  if (node.shown === false) return "";
  const [left = 0, top = 0, right = 0, bottom = 0] = node.bounds ?? [];
  const attrs: Record<string, string> = {
    ...windowAttrs,
    "text": node.text ?? "",
    "resource-id": identifier(node),
    "class": isPlainView(node) ? "android.view.ViewGroup" : (node.class ?? ""),
    "package": pkg,
    "content-desc": node.desc ?? "",
    "clickable": String(node.clickable === true),
    "enabled": String(node.enabled !== false),
    "focusable": String(node.focusable === true),
    "focused": String(node.focused === true),
    "selected": String(node.selected === true),
    "bounds": `[${left},${top}][${right},${bottom}]`,
  };
  const attrText = Object.entries(attrs)
    .map(([key, value]) => `${key}="${escapeXml(value)}"`)
    .join(" ");
  const children = (node.children ?? []).map((child) => nodeXml(child, pkg)).join("");
  return `<node ${attrText}>${children}</node>`;
}

/**
 * apksim's `dump-views` (Android views, plus the accessibility nodes a view
 * such as a Compose host provides) as a `uiautomator dump`, so the Android
 * parsers read it. Window roots come topmost first, as the helper writes them.
 */
export function viewDumpToUiautomatorXml(dump: ViewDump): string {
  const roots = [...dump.windows]
    .reverse()
    .map((window) => {
      if (!window.root) return "";
      const pkg = window.title?.split("/")[0] ?? "";
      return nodeXml(window.root, pkg, { "window-type": String(window.type ?? 1) });
    })
    .join("");
  const rotation = surfaceRotation(dump.display.rotation);
  return `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="${rotation}">${roots}</hierarchy>`;
}

function emptyDump(display: Display): ViewDump {
  return { display, windows: [] };
}

async function readDisplay(serial: string): Promise<Display> {
  try {
    const display = JSON.parse((await apksimCommand("display")).toString("utf8")) as Display;
    return { ...display, rotation: surfaceRotation(display.rotation) };
  } catch (err) {
    if (!isNoAppRunning(err)) throw err;
    return { ...(await getAndroidScreenSize(serial)), rotation: 0 };
  }
}

async function apksimLeft(serial: string, err: unknown): Promise<boolean> {
  return isNoAppRunning(err) && !(await isApksim(serial));
}

/**
 * apksim's serial can come back as an emulator's. When a command finds no app
 * and the serial no longer belongs to apksim, the service ends, so the next
 * call builds the emulator's. Resolves true when it ended.
 */
function endWhenApksimLeaves(serial: string, events: TypedEventEmitter<ServiceEvents>) {
  return async (err: unknown): Promise<boolean> => {
    if (!(await apksimLeft(serial, err))) return false;
    events.emit("terminated", err as Error);
    return true;
  };
}

export function isApksimDeviceChanged(err: unknown): boolean {
  return getFailureSignal(err)?.error_code === FAILURE_CODES.APKSIM_DEVICE_CHANGED;
}

function deviceChanged(serial: string): FailureError {
  return new FailureError(
    `${serial} no longer belongs to apksim. Retry: the next call drives the device now on ${serial}.`,
    {
      error_code: FAILURE_CODES.APKSIM_DEVICE_CHANGED,
      failure_stage: "apksim_control",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

function controlCommand(serial: string, left: (err: unknown) => Promise<boolean>) {
  return async (text: string): Promise<Buffer> => {
    try {
      return await apksimCommand(text);
    } catch (err) {
      if (!(await left(err))) throw err;
      throw deviceChanged(serial);
    }
  };
}

function unsupportedInput(what: string): FailureError {
  return new FailureError(`apksim does not support ${what} in Argent yet.`, {
    error_code: FAILURE_CODES.APKSIM_UNSUPPORTED_INPUT,
    failure_stage: "apksim_input",
    failure_area: "tool_server",
    error_kind: "unsupported",
  });
}

export async function pressApksimButton(serial: string, button: string): Promise<void> {
  if (button !== "back") throw unsupportedInput(`the ${button} button`);
  await controlCommand(serial, (err) => apksimLeft(serial, err))("back");
}

export function apksimDevtoolsInstance(serial: string): ServiceInstance<AndroidDevtoolsApi> {
  const events = new TypedEventEmitter<ServiceEvents>();
  const ended = endWhenApksimLeaves(serial, events);

  const readDump = async (): Promise<ViewDump> => {
    try {
      return JSON.parse((await apksimCommand("dump-views")).toString("utf8")) as ViewDump;
    } catch (err) {
      if (!isNoAppRunning(err) || (await ended(err))) throw err;
      return emptyDump(await readDisplay(serial));
    }
  };

  const api: AndroidDevtoolsApi = {
    isReady: () => true,
    getHierarchy: async () => {
      const startedMs = Date.now();
      const dump = await readDump();
      const xml = viewDumpToUiautomatorXml(dump);
      return {
        xml,
        captureMode: "windows",
        windowCount: dump.windows.length,
        nodeCount: xml.split("<node ").length - 1,
        truncated: false,
        elapsedMs: Date.now() - startedMs,
      };
    },
    getScreenSize: () => readDisplay(serial),
    ping: async () => {
      await controlCommand(serial, ended)("ping");
      return { ok: true, idleMs: 0, protocol: "apksim" };
    },
    setText: async () => {
      throw unsupportedInput("setting text in a field");
    },
  };
  return { api, dispose: async () => {}, events };
}

const TOUCH_PHASES = { Down: "down", Move: "move", Up: "up" } as const;

async function writeScreenshot(
  png: Buffer,
  scale?: number
): Promise<{ url: string; path: string }> {
  const decoded = PNG.sync.read(png);
  const scaled = scaleDecodedPng(decoded, scale);
  const path = join(tmpdir(), `apksim-screenshot-${process.hrtime.bigint()}.png`);
  await writeFile(path, scaled === decoded ? png : PNG.sync.write(scaled));
  return { url: pathToFileURL(path).toString(), path };
}

function apksimTransport(
  serial: string,
  command: (text: string) => Promise<Buffer>
): SimulatorServerTransport {
  return {
    local: true,
    async touch({ type, x, y, secondX }) {
      if (secondX !== undefined) throw unsupportedInput("multi-touch gestures");
      const { width, height } = await readDisplay(serial);
      const px = Math.round(x * (width - 1));
      const py = Math.round(y * (height - 1));
      await command(`input ${TOUCH_PHASES[type]} ${px} ${py}`);
    },
    async button({ direction, button }) {
      if (button !== "back") throw unsupportedInput(`the ${button} button`);
      if (direction === "Down") await command("back");
    },
    rotate: () => {
      throw unsupportedInput("rotation");
    },
    paste: () => {
      throw unsupportedInput("paste");
    },
    pressKey: () => {
      throw unsupportedInput("key presses");
    },
    async screenshot(opts) {
      return writeScreenshot(await command("screenshot"), opts?.scale);
    },
  };
}

export function apksimSimulatorServerInstance(
  device: DeviceInfo
): ServiceInstance<SimulatorServerApi> {
  const events = new TypedEventEmitter<ServiceEvents>();
  const command = controlCommand(device.id, (err) => apksimLeft(device.id, err));
  const transport = apksimTransport(device.id, command);
  const url = `apksim://${device.id}`;
  const api: SimulatorServerApi = {
    apiUrl: url,
    streamUrl: url,
    deviceId: device.id,
    pressKey: async () => {
      throw unsupportedInput("key presses");
    },
    transport,
  };
  return { api, dispose: async () => {}, events };
}
