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
import { isUiAutomatorScrollable } from "../tools/describe/platforms/android/uiautomator-parser";
import { scaleDecodedPng } from "./png-scale";
import { sleep } from "./timing";
import type { SimulatorServerTransport } from "./simulator-client";

/**
 * apksim runs each Android app as a host process. Its adbd registers with adb
 * as an emulator serial, rejects shell operators such as `;` and `|`, and has
 * no uiautomator, screencap or working `input`, so Argent reads the screen and
 * sends touches, keys and text over the control socket of the app's process instead.
 */
export async function isApksim(serial: string): Promise<boolean> {
  if (!isAndroidEmulatorSerial(serial)) return false;
  const value = await adbShell(serial, "getprop ro.droidsim", { timeoutMs: 5_000 }).catch(() => "");
  return value.trim() === "1";
}

const launchedApps = new Map<string, string>();

/**
 * apksim runs every started app at once and brings a running one forward
 * without restarting it, so Argent drives the app it launched last.
 */
export function rememberLaunchedApp(serial: string, bundleId: string): void {
  launchedApps.set(serial, bundleId);
}

function runDir(): string {
  return join(process.env.DROIDSIM_ROOT ?? join(homedir(), ".apksim"), "run");
}

async function controlSockets(serial: string): Promise<string[]> {
  const launched = launchedApps.get(serial);
  const names = await readdir(runDir()).catch(() => []);
  const sockets = await Promise.all(
    names.map(async (name) => {
      const path = join(runDir(), name, "control.sock");
      const info = await stat(path).catch(() => null);
      const rank = name === launched ? Infinity : (info?.mtimeMs ?? 0);
      return info?.isSocket() ? { path, rank } : null;
    })
  );
  return sockets
    .filter((socket) => socket !== null)
    .sort((a, b) => b.rank - a.rank)
    .map((socket) => socket.path);
}

const CONTROL_TIMEOUT_MS = 10_000;
const RESTART_APP = "If it repeats, restart the app with `restart-app`.";

function controlError(message: string, kind: "timeout" | "network" | "unknown"): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.APKSIM_CONTROL_FAILED,
    failure_stage: "apksim_control",
    failure_area: "tool_server",
    error_kind: kind,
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

/** Typed text can hold a secret, so errors name the command without it. */
function commandLabel(command: string): string {
  return command.startsWith("input text ") ? "input text" : command;
}

function sendControl(socketPath: string, command: string): Promise<Buffer> {
  const label = commandLabel(command);
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = Buffer.alloc(0);
    socket.setTimeout(CONTROL_TIMEOUT_MS, () =>
      socket.destroy(
        controlError(
          `apksim did not answer '${label}' within ${CONTROL_TIMEOUT_MS} ms. ${RESTART_APP}`,
          "timeout"
        )
      )
    );
    socket.on("connect", () => socket.write(`${command}\n`));
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const reply = parseControlReply(received);
      if (!reply) return;
      socket.destroy();
      if (reply.ok) resolve(reply.body);
      else reject(controlError(`apksim refused '${label}': ${reply.error}`, "unknown"));
    });
    socket.on("error", (err: NodeJS.ErrnoException) =>
      reject(
        isStaleSocket(err) || err instanceof FailureError
          ? err
          : controlError(`apksim connection failed: ${err.message}. ${RESTART_APP}`, "network")
      )
    );
    socket.on("close", () =>
      reject(
        controlError(
          `apksim closed the connection before answering '${label}'. ${RESTART_APP}`,
          "network"
        )
      )
    );
  });
}

function isStaleSocket(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ECONNREFUSED" || code === "ENOENT";
}

function noAppRunning(): FailureError {
  return new FailureError(
    "No app is running on apksim, which has no home screen. Start one with `launch-app`.",
    {
      error_code: FAILURE_CODES.APKSIM_NO_APP_RUNNING,
      failure_stage: "apksim_control",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

async function apksimCommand(serial: string, command: string): Promise<Buffer> {
  for (const socket of await controlSockets(serial)) {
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

async function apkDevicePath(serial: string, bundleId: string): Promise<string | undefined> {
  const out = await adbShell(serial, `pm path ${shellQuote(bundleId)}`).catch(() => "");
  return /^package:(.+)$/m.exec(out)?.[1]?.trim();
}

async function hostApk(devicePath: string): Promise<string | null> {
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
  const devicePath = await apkDevicePath(serial, bundleId);
  if (!devicePath) {
    throw launchResolveFailed(
      `${bundleId} is not installed on ${serial}: install it with \`reinstall-app\`.`
    );
  }
  const apk = await hostApk(devicePath);
  if (!apk) {
    throw launchResolveFailed(
      `The APK of ${bundleId} is not under ${runDir()}: start the tool server with the DROIDSIM_ROOT that apksim uses.`
    );
  }
  const activity = parseManifestLauncherActivity(await readZipEntry(apk, "AndroidManifest.xml"));
  if (!activity) {
    throw launchResolveFailed(
      `${bundleId} declares no launcher activity: pass an explicit \`activity\`.`
    );
  }
  return activity;
}

function launchResolveFailed(message: string): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.ANDROID_LAUNCH_ACTIVITY_RESOLVE_FAILED,
    failure_stage: "android_launch_resolve_activity",
    failure_area: "tool_server",
    error_kind: "subprocess",
  });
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
  checked?: boolean;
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

/**
 * apksim writes each window's `WindowManager.LayoutParams` type; the parsers
 * read `AccessibilityWindowInfo` types, where 2 is the keyboard.
 */
function accessibilityWindowType(layoutType = 1): number {
  if (layoutType < 2000) return 1;
  return layoutType === 2011 || layoutType === 2012 ? 2 : 3;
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

/**
 * A Compose test tag comes as the `id` of an accessibility node. A view id
 * without a resource name, such as a React Native tag, comes as `#0x…` and
 * changes between runs, so it is no identifier.
 */
function identifier(node: ViewNode): string {
  const id = node.resourceId ?? node.id ?? "";
  return id.startsWith("#0x") ? "" : id;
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
    !isUiAutomatorScrollable({ class: node.class ?? "" }) &&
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
    "checkable": String(node.checked !== undefined),
    "checked": String(node.checked === true),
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
  const activity = dump.windows.find((window) => window.title?.includes("/"));
  const pkg = activity?.title?.split("/")[0] ?? "";
  const roots = [...dump.windows]
    .reverse()
    .map((window) => {
      if (!window.root) return "";
      const windowType = String(accessibilityWindowType(window.type));
      return nodeXml(window.root, pkg, { "window-type": windowType });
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
    const display = JSON.parse(
      (await apksimCommand(serial, "display")).toString("utf8")
    ) as Display;
    return { ...display, rotation: surfaceRotation(display.rotation) };
  } catch (err) {
    if (!isNoAppRunning(err)) throw err;
    if (await apksimLeft(serial, err)) throw deviceChanged(serial);
    return { ...(await getAndroidScreenSize(serial)), rotation: 0 };
  }
}

async function apksimLeft(serial: string, err: unknown): Promise<boolean> {
  return isNoAppRunning(err) && (await otherDeviceOnSerial(serial));
}

/** False when adb does not answer, so a stalled apksim is not taken for another device. */
async function otherDeviceOnSerial(serial: string): Promise<boolean> {
  try {
    return (await adbShell(serial, "getprop ro.droidsim", { timeoutMs: 5_000 })).trim() !== "1";
  } catch {
    return false;
  }
}

/**
 * describe must not fall back to uiautomator on these: apksim has none, and a
 * device change has to fail the call so the registry rebuilds the service.
 */
export function isApksimServiceFailure(err: unknown): boolean {
  const code = getFailureSignal(err)?.error_code;
  return (
    code === FAILURE_CODES.APKSIM_CONTROL_FAILED || code === FAILURE_CODES.APKSIM_DEVICE_CHANGED
  );
}

export function isApksimDeviceChanged(err: unknown): boolean {
  return getFailureSignal(err)?.error_code === FAILURE_CODES.APKSIM_DEVICE_CHANGED;
}

function deviceChanged(serial: string): FailureError {
  return new FailureError(
    `apksim no longer runs on ${serial}. If another Android emulator now uses ${serial}, retry the call.`,
    {
      error_code: FAILURE_CODES.APKSIM_DEVICE_CHANGED,
      failure_stage: "apksim_control",
      failure_area: "tool_server",
      error_kind: "not_found",
    }
  );
}

/**
 * apksim's serial can come back as an emulator's. When a command finds no app
 * and the serial no longer belongs to apksim, the blueprints call the error
 * recoverable, so the registry builds the emulator's service and retries.
 */
function controlCommand(serial: string) {
  return async (text: string): Promise<Buffer> => {
    try {
      return await apksimCommand(serial, text);
    } catch (err) {
      if (!(await apksimLeft(serial, err))) throw err;
      throw deviceChanged(serial);
    }
  };
}

export function unsupportedOnApksim(what: string): FailureError {
  return new FailureError(
    `Argent does not support ${what} on apksim. Use an Android emulator for it.`,
    {
      error_code: FAILURE_CODES.APKSIM_TOOL_UNSUPPORTED,
      failure_stage: "apksim_unsupported",
      failure_area: "tool_server",
      error_kind: "unsupported",
    }
  );
}

/** The serial may belong to an emulator now, which the retry after a device change drives. */
export async function refuseOnApksim(serial: string, what: string): Promise<never> {
  if (await otherDeviceOnSerial(serial)) throw deviceChanged(serial);
  throw unsupportedOnApksim(what);
}

export async function pressApksimButton(serial: string, button: string): Promise<void> {
  if (button !== "back") throw unsupportedOnApksim(`the ${button} button`);
  await controlCommand(serial)("back");
}

/** apksim's IME commits the text into the focused field, as a keyboard would. */
function textCommand(text: string): string {
  return `input text ${JSON.stringify(text)}`;
}

export async function typeOnApksim(serial: string, text: string): Promise<void> {
  await controlCommand(serial)(textCommand(text));
}

export async function pressKeyOnApksim(serial: string, keycode: number, repeat = 1): Promise<void> {
  await controlCommand(serial)(`input key ${Array(repeat).fill(keycode).join(" ")}`);
}

/** apksim reports the focused field of each window, Compose fields included, as an EditText. */
function focusedField(node: ViewNode | undefined): ViewNode | undefined {
  if (!node || node.shown === false) return undefined;
  for (const child of node.children ?? []) {
    const field = focusedField(child);
    if (field) return field;
  }
  return node.focused && node.class?.endsWith("EditText") ? node : undefined;
}

function focusedFieldIn(dump: ViewDump): ViewNode | undefined {
  for (const window of dump.windows) {
    const field = focusedField(window.root);
    if (field) return field;
  }
  return undefined;
}

/** A Compose password field reads back as one bullet per character. */
function holdsText(field: ViewNode, text: string): boolean {
  const read = field.text ?? "";
  return read === text || (read.length === text.length && /^\u2022+$/.test(read));
}

/** More characters than any field holds: deleting this many around the cursor empties it. */
const WHOLE_FIELD = 1_000_000;

/**
 * Deleting around the cursor keeps selected text. Committed text replaces it;
 * apksim rejects an empty commit, so a composition that is then cancelled does.
 */
function replaceFieldCommands(text: string): string[] {
  const deleteAround = `input delete ${WHOLE_FIELD} ${WHOLE_FIELD}`;
  if (text) return [deleteAround, textCommand(text)];
  return [deleteAround, 'input compose " "', 'input compose ""'];
}

/** A Compose field shows its new text in the view tree a frame after the edit. */
const READBACK_TIMEOUT_MS = 1_000;
const READBACK_POLL_MS = 50;

type EndOnDeviceChange = <A extends unknown[], R>(
  call: (...args: A) => Promise<R>
) => (...args: A) => Promise<R>;

/**
 * e2e steps and waits report a failed call instead of throwing it, so the
 * registry never disposes a service after their device change. The service
 * then ends itself, on a later tick: a tool that throws the change has its
 * service disposed and retried by the registry first, which a service that
 * already ended would skip.
 */
function endOnDeviceChange(events: TypedEventEmitter<ServiceEvents>): EndOnDeviceChange {
  return (call) =>
    async (...args) => {
      try {
        return await call(...args);
      } catch (err) {
        if (isApksimDeviceChanged(err)) setImmediate(() => events.emit("terminated"));
        throw err;
      }
    };
}

export function apksimDevtoolsInstance(serial: string): ServiceInstance<AndroidDevtoolsApi> {
  const events = new TypedEventEmitter<ServiceEvents>();
  const ended = endOnDeviceChange(events);
  const command = controlCommand(serial);

  const readDump = async (): Promise<ViewDump> => {
    try {
      return JSON.parse((await command("dump-views")).toString("utf8")) as ViewDump;
    } catch (err) {
      if (!isNoAppRunning(err)) throw err;
      return emptyDump(await readDisplay(serial));
    }
  };

  const focusedFieldHolds = async (text: string): Promise<boolean> => {
    const deadline = Date.now() + READBACK_TIMEOUT_MS;
    let field = focusedFieldIn(await readDump());
    while (!(field && holdsText(field, text)) && Date.now() < deadline) {
      await sleep(READBACK_POLL_MS);
      field = focusedFieldIn(await readDump());
    }
    return field !== undefined && holdsText(field, text);
  };

  const api: AndroidDevtoolsApi = {
    isReady: () => true,
    getHierarchy: ended(async () => {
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
    }),
    getScreenSize: ended(() => readDisplay(serial)),
    ping: ended(async () => {
      await command("ping");
      return { ok: true, idleMs: 0, protocol: "apksim" };
    }),
    setText: ended(async (text, options) => {
      if (!focusedFieldIn(await readDump())) return { focused: false, verified: false };
      if (!options?.check) {
        for (const edit of replaceFieldCommands(text)) await command(edit);
      }
      return { focused: true, verified: await focusedFieldHolds(text) };
    }),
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

function apksimTransport(serial: string, ended: EndOnDeviceChange): SimulatorServerTransport {
  const command = controlCommand(serial);
  return {
    local: true,
    touch: ended(async ({ type, x, y, secondX }) => {
      if (secondX !== undefined) await refuseOnApksim(serial, "multi-touch gestures");
      const { width, height } = await readDisplay(serial);
      const px = Math.round(x * (width - 1));
      const py = Math.round(y * (height - 1));
      await command(`input ${TOUCH_PHASES[type]} ${px} ${py}`);
    }),
    button: ended(async ({ direction, button }) => {
      if (button !== "back") await refuseOnApksim(serial, `the ${button} button`);
      if (direction === "Down") await command("back");
    }),
    rotate: ended(() => refuseOnApksim(serial, "rotation")),
    paste: ended(async (text) => {
      await command(textCommand(text));
    }),
    pressKey: ended(() => refuseOnApksim(serial, "key presses")),
    screenshot: ended(async (opts) => writeScreenshot(await command("screenshot"), opts?.scale)),
  };
}

export function apksimSimulatorServerInstance(
  device: DeviceInfo
): ServiceInstance<SimulatorServerApi> {
  const events = new TypedEventEmitter<ServiceEvents>();
  const ended = endOnDeviceChange(events);
  const url = `apksim://${device.id}`;
  const api: SimulatorServerApi = {
    apiUrl: url,
    streamUrl: url,
    deviceId: device.id,
    pressKey: ended(() => refuseOnApksim(device.id, "key presses")),
    transport: apksimTransport(device.id, ended),
  };
  return { api, dispose: async () => {}, events };
}
