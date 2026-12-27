import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { appendFile } from "node:fs";
import type { Readable, Writable } from "node:stream";
import * as readline from "node:readline";
import { promisify } from "node:util";
import { FAILURE_CODES, type FailureError } from "@argent/registry";
import { macosArtifacts } from "@argent/native-devtools-ios";
import type { MacosAppApi, MacosLaunchResult } from "../blueprints/macos-app";
import { isInjectableBundleId } from "../blueprints/native-devtools";
import { isMacosControlOn } from "./capability";
import type { MacosAppKind } from "./macos-app-kind";
import {
  findMacosAppByBundleId,
  findRunningCopies,
  getTrackedMacosApp,
  hardenedRuntimeRefusal,
  inspectMacosApp,
  macosFailure,
  runningTrackedApp,
} from "./macos-apps";
import { pidIsAlive } from "./process-kill";
import { sleep } from "./timing";

/**
 * A Mac app driven from outside its process, for the apps argent cannot load
 * its library into (Apple's apps, notarized apps, Electron apps) and the ones
 * it did not start. `argent-macos-helper desktop-serve` reads the app's
 * accessibility tree, posts input events and captures its window. It answers
 * the requests of the in-app library that it supports, in the same shapes, so
 * the Mac branches of the tools work on either.
 *
 * One helper process serves every app: a request is one JSON line with the
 * app's pid, and the helper exits when the tool-server closes its stdin.
 */

const execFileAsync = promisify(execFile);

const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const FIND_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 10_000;
/** An app that shows nothing by then, such as Preview without a file, waits for a command. */
const WINDOW_TIMEOUT_MS = 3_000;
/** Electron apps and browsers load for longer before their first window. */
const LAZY_WINDOW_TIMEOUT_MS = 15_000;
const REOPEN_TIMEOUT_MS = 3_000;
const POLL_MS = 100;

type MacosLaunchOptions = NonNullable<Parameters<MacosAppApi["launch"]>[0]>;

interface HelperFailure {
  code: string;
  message: string;
  /** The app macOS asks about the helper's permissions: the one that runs argent. */
  responsible?: string;
}

class DesktopHelperError extends Error {
  constructor(readonly failure: HelperFailure) {
    super(failure.message);
  }
}

interface PendingRequest {
  method: string;
  sentAt: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * With `ARGENT_DESKTOP_TIMING_LOG` set to a file, each reply of the helper
 * adds one JSON line there: the method, the round trip in ms, and the timings
 * the helper measured. Tool output never carries them.
 */
function logTiming(request: PendingRequest, timing: unknown): void {
  const roundTripMs = Math.round((performance.now() - request.sentAt) * 100) / 100;
  logDesktopTiming({ method: request.method, roundTripMs, timing });
}

/** Adds one JSON line to the file of `ARGENT_DESKTOP_TIMING_LOG`, if it is set. */
export function logDesktopTiming(entry: Record<string, unknown>): void {
  const file = process.env.ARGENT_DESKTOP_TIMING_LOG;
  if (file) appendFile(file, `${JSON.stringify(entry)}\n`, () => {});
}

interface HelperProcess {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  pending: Map<number, PendingRequest>;
}

let helper: HelperProcess | null = null;
let nextRequestId = 1;

function settleReply(from: HelperProcess, line: string): void {
  let reply: { id?: unknown; result?: unknown; error?: HelperFailure; timing?: unknown };
  try {
    reply = JSON.parse(line) as typeof reply;
  } catch {
    return;
  }
  const request = typeof reply.id === "number" ? from.pending.get(reply.id) : undefined;
  if (!request) return;
  from.pending.delete(reply.id as number);
  clearTimeout(request.timer);
  logTiming(request, reply.timing);
  if (reply.error) request.reject(new DesktopHelperError(reply.error));
  else request.resolve(reply.result);
}

function dropHelper(dropped: HelperProcess, message: string): void {
  if (helper === dropped) helper = null;
  for (const request of dropped.pending.values()) {
    clearTimeout(request.timer);
    request.reject(new DesktopHelperError({ code: "failed", message }));
  }
  dropped.pending.clear();
}

/** Ends a helper that stopped answering, or whose cached answer must not be reused. */
function stopHelper(stopped: HelperProcess, message: string): void {
  stopped.child.kill();
  dropHelper(stopped, message);
}

function startHelper(): HelperProcess {
  const child = spawn(macosArtifacts().helper, ["desktop-serve"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const started: HelperProcess = { child, pending: new Map() };
  child.stderr.on("data", (chunk: Buffer) => {
    process.stderr.write(`[argent-macos-helper] ${chunk.toString()}`);
  });
  readline
    .createInterface({ input: child.stdout })
    .on("line", (line) => settleReply(started, line));
  child.once("exit", () => dropHelper(started, "argent-macos-helper exited"));
  child.once("error", (err) => dropHelper(started, err.message));
  child.stdin.on("error", () => dropHelper(started, "argent-macos-helper closed its input"));
  return started;
}

function helperRequest<T>(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<T> {
  helper ??= startHelper();
  const asked = helper;
  const { child, pending } = asked;
  const id = nextRequestId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const message = `${method} did not answer in ${timeoutMs} ms`;
      pending.delete(id);
      reject(new DesktopHelperError({ code: "timeout", message }));
      // The helper answers in order, so one request that hangs holds every later one.
      stopHelper(asked, `argent-macos-helper was restarted: ${message}`);
    }, timeoutMs);
    pending.set(id, {
      method,
      sentAt: performance.now(),
      resolve: resolve as (value: unknown) => void,
      reject,
      timer,
    });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
}

function accessibilityFailure(bundleId: string, responsible: string | undefined): FailureError {
  const host = responsible || "the app that runs argent";
  return macosFailure(
    `Accessibility is not granted to ${host}, which runs argent, so argent cannot read or ` +
      `drive ${bundleId}. Ask the user to enable ${host} in System Settings > Privacy & ` +
      `Security > Accessibility, then retry.`,
    FAILURE_CODES.MACOS_APP_PERMISSION_MISSING,
    "macos_desktop_accessibility",
    "dependency_missing"
  );
}

function permissionFailure(bundleId: string, failure: HelperFailure): FailureError | undefined {
  const host = failure.responsible || "the app that runs argent";
  if (failure.code === "accessibility_denied") {
    return accessibilityFailure(bundleId, failure.responsible);
  }
  if (failure.code === "screen_recording_denied") {
    return macosFailure(
      `Screen recording is not granted to ${host}, which runs argent, so argent cannot ` +
        `capture ${bundleId}. Ask the user to enable ${host} in System Settings > Privacy & ` +
        `Security > Screen & System Audio Recording and to restart ${host}, then retry.`,
      FAILURE_CODES.MACOS_APP_PERMISSION_MISSING,
      "macos_desktop_screen_recording",
      "dependency_missing"
    );
  }
  return undefined;
}

function screenLockedFailure(target: string, cause?: unknown): FailureError {
  return macosFailure(
    `The Mac's screen is locked, so nothing was sent to ${target}. Ask the user to ` +
      `unlock the Mac, then retry.`,
    FAILURE_CODES.MACOS_APP_RPC_ERROR,
    "macos_desktop_screen_locked",
    "dependency_missing",
    cause
  );
}

/** The failure stage of a request to an app that has no open window. */
export const DESKTOP_NO_WINDOW_STAGE = "macos_desktop_no_window";

function desktopFailure(bundleId: string, method: string, err: unknown): Error {
  if (!(err instanceof DesktopHelperError))
    return err instanceof Error ? err : new Error(String(err));
  const { failure } = err;
  const permission = permissionFailure(bundleId, failure);
  if (permission) return permission;
  switch (failure.code) {
    case "not_running":
      return macosFailure(
        `${bundleId} is not running. Start it with launch-app.`,
        FAILURE_CODES.MACOS_APP_NOT_RUNNING,
        "macos_desktop_rpc",
        "not_found",
        err
      );
    case "no_window":
      return macosFailure(
        `${bundleId} has no open window. Open one with the app's shortcut through keyboard, ` +
          `such as command+n.`,
        FAILURE_CODES.MACOS_APP_RPC_ERROR,
        DESKTOP_NO_WINDOW_STAGE,
        "validation",
        err
      );
    case "screen_locked":
      return screenLockedFailure(bundleId, err);
    case "not_focused":
    case "not_frontmost":
      return macosFailure(
        `${failure.message}.`,
        FAILURE_CODES.KEYBOARD_INPUT_NOT_FOCUSED,
        "macos_desktop_keys",
        "validation",
        err
      );
    case "unsupported":
      return macosFailure(
        `${method} is not available for ${bundleId}: argent drives it from outside its ` +
          `process, where only describe, screenshot, taps, drags, scrolls, hovers, keys, ` +
          `text and menu-bar work.`,
        FAILURE_CODES.MACOS_APP_RPC_ERROR,
        "macos_desktop_rpc",
        "unsupported",
        err
      );
    case "menu_item":
      return macosFailure(
        `${failure.message}.`,
        FAILURE_CODES.MACOS_APP_RPC_ERROR,
        "macos_desktop_menu",
        "validation",
        err
      );
    case "timeout":
      return macosFailure(
        failure.message,
        FAILURE_CODES.MACOS_APP_RPC_TIMEOUT,
        "macos_desktop_rpc",
        "timeout",
        err
      );
    default:
      return macosFailure(
        `${method} failed in ${bundleId}: ${failure.message}.`,
        FAILURE_CODES.MACOS_APP_RPC_ERROR,
        "macos_desktop_rpc",
        "unknown",
        err
      );
  }
}

let helperWorks: Promise<boolean> | null = null;
/** The helper was asked and cannot drive apps: it is missing or predates `desktop-serve`. */
let helperFailed = false;
let helperFailedAt = 0;
/** A probe that failed is asked again after this long, so one bad start does not turn the path off for good. */
const HELPER_RETRY_MS = 600_000;

function probeHelper(): Promise<boolean> {
  return Promise.resolve()
    .then(() => helperRequest("Host.permissions", {}, FIND_TIMEOUT_MS))
    .then(
      () => {
        helperFailed = false;
        return true;
      },
      () => {
        helperFailed = true;
        helperFailedAt = Date.now();
        return false;
      }
    );
}

/**
 * Whether this install's helper serves the out-of-process path. A helper that
 * is missing or predates `desktop-serve` leaves only the library path.
 */
function desktopHelperWorks(): Promise<boolean> {
  const retryDue = helperFailed && Date.now() - helperFailedAt > HELPER_RETRY_MS;
  if (!helperWorks || retryDue) helperWorks = probeHelper();
  return helperWorks;
}

async function desktopRequest<T>(
  bundleId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<T> {
  try {
    return await helperRequest<T>(method, params, timeoutMs);
  } catch (err) {
    // macOS answers a process about Screen Recording once and the process keeps that
    // answer, so only a new helper sees a grant the user gives now.
    const denied =
      err instanceof DesktopHelperError && err.failure.code === "screen_recording_denied";
    if (denied && helper) stopHelper(helper, "argent-macos-helper was restarted");
    throw desktopFailure(bundleId, method, err);
  }
}

/** One app that argent drives from outside its process. */
export interface MacosDesktopSession {
  bundleId: string;
  pid: number;
  name: string;
  appPath: string;
  kind: MacosAppKind;
  sandboxed: boolean;
  /** An Electron app or a Chromium browser: it builds its accessibility tree on request. */
  lazyTree: boolean;
}

const sessions = new Map<string, MacosDesktopSession>();

function liveSession(bundleId: string): MacosDesktopSession | undefined {
  const session = sessions.get(bundleId);
  if (session && !pidIsAlive(session.pid)) sessions.delete(bundleId);
  return sessions.get(bundleId);
}

/** The running apps that argent drives from outside their process. `list-devices` shows these. */
export function listMacosDesktopApps(): MacosDesktopSession[] {
  return [...sessions.keys()].flatMap((bundleId) => liveSession(bundleId) ?? []);
}

async function findSession(bundleId: string): Promise<MacosDesktopSession | undefined> {
  const found = await desktopRequest<{
    running: boolean;
    pid?: number;
    name?: string;
    appPath?: string;
  }>(bundleId, "App.find", { bundleId }, FIND_TIMEOUT_MS);
  if (!found.running || !found.pid) return undefined;
  const info = found.appPath
    ? await inspectMacosApp(found.appPath).catch(() => undefined)
    : undefined;
  return {
    bundleId,
    pid: found.pid,
    name: found.name ?? bundleId,
    appPath: info?.appPath ?? found.appPath ?? "",
    kind: info?.catalyst ? "catalyst" : "app",
    sandboxed: info?.sandboxed ?? false,
    lazyTree: info?.chromium !== undefined,
  };
}

/** The session of the running app, found when there is none yet; undefined when the app does not run. */
async function attachSession(bundleId: string): Promise<MacosDesktopSession | undefined> {
  const live = liveSession(bundleId);
  if (live) return live;
  const found = await findSession(bundleId);
  if (found) sessions.set(bundleId, found);
  return found;
}

interface HostPermissions {
  accessibility: boolean;
  responsible: string;
  screenLocked?: boolean;
}

async function assertAccessibility(bundleId: string): Promise<void> {
  const granted = await desktopRequest<HostPermissions>(
    bundleId,
    "Host.permissions",
    {},
    FIND_TIMEOUT_MS
  );
  if (granted.accessibility) return;
  throw accessibilityFailure(bundleId, granted.responsible);
}

const ANY_APP = "any app";

/**
 * Refuses while argent cannot drive this Mac: the screen is locked, or
 * Accessibility is not granted. An app would still start then, and show nothing.
 */
export async function assertMacCanBeDriven(): Promise<void> {
  const host = await hostRequest<HostPermissions>(
    "Host.permissions",
    { only: "control" },
    FIND_TIMEOUT_MS
  );
  if (host.screenLocked) throw screenLockedFailure(ANY_APP);
  if (!host.accessibility) throw accessibilityFailure(ANY_APP, host.responsible);
}

async function openApp(bundleId: string, opts: MacosLaunchOptions): Promise<void> {
  const target = opts.appPath ? [opts.appPath] : ["-b", bundleId];
  const args = opts.args?.length ? ["--args", ...opts.args] : [];
  try {
    await execFileAsync("open", ["-g", ...target, ...args], { timeout: START_TIMEOUT_MS });
  } catch (err) {
    throw macosFailure(
      `Could not start ${bundleId}: ${err instanceof Error ? err.message : String(err)}`,
      FAILURE_CODES.MACOS_APP_SPAWN_FAILED,
      "macos_desktop_launch",
      "subprocess",
      err
    );
  }
}

async function waitForSession(bundleId: string): Promise<MacosDesktopSession> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const session = await attachSession(bundleId);
    if (session) return session;
    await sleep(POLL_MS);
  }
  throw macosFailure(
    `${bundleId} did not start within ${START_TIMEOUT_MS / 1000} s.`,
    FAILURE_CODES.MACOS_APP_EXITED_BEFORE_READY,
    "macos_desktop_launch",
    "timeout"
  );
}

async function hasWindow(session: MacosDesktopSession): Promise<boolean> {
  const { windows } = await desktopRequest<{ windows: unknown[] }>(
    session.bundleId,
    "Window.list",
    { pid: session.pid },
    FIND_TIMEOUT_MS
  );
  return windows.length > 0;
}

async function waitForWindow(session: MacosDesktopSession, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await hasWindow(session)) return true;
    await sleep(POLL_MS);
  }
  return false;
}

/**
 * Asks a running app that has no window for one, as a click on its Dock icon
 * does. Most apps then open or restore their main window.
 */
async function reopenWindow(session: MacosDesktopSession): Promise<boolean> {
  await openApp(session.bundleId, {});
  return waitForWindow(session, REOPEN_TIMEOUT_MS);
}

/** Whether the app shows a window, now or within `timeoutMs`. */
export async function macosDesktopWindowAppears(
  bundleId: string,
  timeoutMs: number
): Promise<boolean> {
  const session = await attachSession(bundleId);
  return session !== undefined && waitForWindow(session, timeoutMs);
}

/** The title of the window in front of an app, if the app runs and shows one. */
export async function macosWindowTitle(bundleId: string): Promise<string | undefined> {
  const session = await attachSession(bundleId);
  if (!session) return undefined;
  const { title } = await desktopRequest<{ title?: string | null }>(
    bundleId,
    "App.state",
    { pid: session.pid },
    FIND_TIMEOUT_MS
  );
  return title || undefined;
}

// ── Opening apps, files and URLs by name ────────────────────────────────────

export interface InstalledMacosApp {
  bundleId: string;
  name: string;
  path: string;
}

/** A request about the Mac itself, in the words of the helper when it fails. */
export async function hostRequest<T>(
  method: string,
  params: Record<string, unknown>,
  timeoutMs = START_TIMEOUT_MS
): Promise<T> {
  try {
    return await helperRequest<T>(method, params, timeoutMs);
  } catch (err) {
    if (!(err instanceof DesktopHelperError)) throw err;
    throw macosFailure(
      `${err.message}.`,
      FAILURE_CODES.MACOS_APP_SPAWN_FAILED,
      "macos_desktop_host",
      "validation",
      err
    );
  }
}

/** The app a user calls `name`, or the installed apps closest to it. */
export function findInstalledMacosApp(
  name: string
): Promise<InstalledMacosApp | { closest: string[] }> {
  return hostRequest("App.resolve", { name });
}

export async function readMacosClipboard(): Promise<string | undefined> {
  const { text } = await hostRequest<{ text: string | null }>("Host.clipboard", {});
  return text ?? undefined;
}

const OPEN_TIMEOUT_MS = 25_000;

export interface OpenedMacosApp extends InstalledMacosApp {
  /** The app did not run before. */
  started: boolean;
  /** It builds its accessibility tree on request, some time after it shows a window. */
  lazyTree: boolean;
}

/**
 * Opens a file or a URL with its app, or with the one at `path`, or that app
 * alone. The app comes to the front and is driven from outside its process.
 */
export async function openOnMac(target: { path?: string; url?: string }): Promise<OpenedMacosApp> {
  await assertMacCanBeDriven();
  const inspecting = target.path ? inspectMacosApp(target.path).catch(() => undefined) : undefined;
  const app = await hostRequest<Omit<OpenedMacosApp, "lazyTree"> & { pid: number }>(
    "App.open",
    target,
    OPEN_TIMEOUT_MS
  );
  const known = liveSession(app.bundleId);
  if (known?.pid === app.pid) return { ...app, lazyTree: known.lazyTree };
  const info = await (inspecting ?? inspectMacosApp(app.path).catch(() => undefined));
  const lazyTree = info?.chromium !== undefined;
  sessions.set(app.bundleId, {
    bundleId: app.bundleId,
    pid: app.pid,
    name: app.name,
    appPath: info?.appPath ?? app.path,
    kind: info?.catalyst ? "catalyst" : "app",
    sandboxed: info?.sandboxed ?? false,
    lazyTree,
  });
  return { ...app, lazyTree };
}

export type SystemControl = "volume" | "mute";

/** The state of a control as the Mac tells it. Throws when this Mac can't change it. */
export async function systemControlNow(control: SystemControl): Promise<string | number> {
  return (await hostRequest<{ now: string | number }>("System.get", { control })).now;
}

/** `unmuted`: a new volume also turned mute off. */
export function setSystemControl(
  control: SystemControl,
  value: string | number
): Promise<{ before: string | number; now: string | number; unmuted?: boolean }> {
  return hostRequest("System.set", { control, value });
}

/** Starts an app behind the one in front. A failure shows once the app is opened. */
export async function startMacosAppBehind(path: string): Promise<boolean> {
  const { started } = await hostRequest<{ started: boolean }>("App.launch", { path });
  return started;
}

/** Starts an app hidden, without a window of its own such as an empty document. */
export async function startMacosAppQuietly(path: string): Promise<boolean> {
  const { started } = await hostRequest<{ started: boolean }>("App.launch", {
    path,
    quietly: true,
  });
  return started;
}

function launchNote(bundleId: string, reason: string, showsWindow: boolean): string {
  return (
    `argent drives ${bundleId} from outside its process because ${reason}. Use mac-run for it. ` +
    `Clicks and keys use the real pointer and keyboard and bring the app to the front.` +
    (showsWindow ? "" : ` The app shows no window yet.`)
  );
}

async function launchDesktopApp(
  bundleId: string,
  opts: MacosLaunchOptions,
  reason: string
): Promise<MacosLaunchResult> {
  await assertAccessibility(bundleId);
  const running = await attachSession(bundleId);
  if (!running) await openApp(bundleId, opts);
  const session = running ?? (await waitForSession(bundleId));
  const windowTimeoutMs = session.lazyTree ? LAZY_WINDOW_TIMEOUT_MS : WINDOW_TIMEOUT_MS;
  const showsWindow = running
    ? (await hasWindow(running)) || (await reopenWindow(running))
    : await waitForWindow(session, opts.windowTimeoutMs ?? windowTimeoutMs);
  return {
    bundleId,
    pid: session.pid,
    platform: "macos",
    protocol: 0,
    kind: session.kind,
    args: opts.args ?? [],
    appPath: session.appPath,
    sandboxed: session.sandboxed,
    logPath: "",
    note: launchNote(bundleId, reason, showsWindow),
  };
}

async function callDesktopApp<T>(
  session: MacosDesktopSession,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS
): Promise<T> {
  const isTreeRead = method === "Accessibility.getTree";
  const result = await desktopRequest<T>(
    session.bundleId,
    method,
    { ...params, pid: session.pid, ...(isTreeRead && session.lazyTree ? { lazyTree: true } : {}) },
    timeoutMs
  );
  return isTreeRead ? ({ ...result, outOfProcess: true } as T) : result;
}

/**
 * Why argent drives the app from outside its process, or undefined when it can
 * load its library into the build: argent's own copy runs, or a launch can
 * start one.
 */
async function outOfProcessReason(bundleId: string, appPath?: string): Promise<string | undefined> {
  if (await runningTrackedApp(bundleId)) return undefined;
  const build =
    appPath ?? getTrackedMacosApp(bundleId)?.appPath ?? (await findMacosAppByBundleId(bundleId));
  const info = build ? await inspectMacosApp(build).catch(() => undefined) : undefined;
  if (!info || info.bundleId !== bundleId) return undefined;
  if (!isInjectableBundleId(bundleId)) return "macOS loads no library into an Apple app";
  if (info.chromium === "electron") return "it is an Electron app";
  if (info.chromium === "browser") return "it is a Chromium browser";
  if (hardenedRuntimeRefusal(info)) return "its code signature keeps the argent library out";
  const copies = await findRunningCopies(bundleId, info.executable);
  return copies.same.length > 0 ? "it was already running, started outside argent" : undefined;
}

const HELPER_OUTDATED_NOTE =
  " The argent-macos-helper of this install is missing or older than this argent, so argent " +
  "cannot drive the app from outside its process either. Reinstall argent, then retry.";

/**
 * `injected` with the out-of-process path beside it, chosen per app: the
 * library when argent's own copy runs or a launch can load it, else the
 * helper. `boot-device` with `force` and `restart-app` always go to the
 * library, which quits the running copy.
 */
export function withMacosDesktopFallback(injected: MacosAppApi): MacosAppApi {
  const { bundleId } = injected;
  /** A launch that has not chosen its path yet: calls wait, as they wait for a launch of the library. */
  let choosing: Promise<unknown> | null = null;

  const desktopSession = async (): Promise<MacosDesktopSession | undefined> => {
    await choosing;
    if (!isMacosControlOn() || injected.isConnected()) return undefined;
    const live = liveSession(bundleId);
    if (live) return live;
    if ((await runningTrackedApp(bundleId)) || !(await desktopHelperWorks())) return undefined;
    return attachSession(bundleId);
  };

  const chooseLaunchPath = async (opts: MacosLaunchOptions): Promise<string | undefined> => {
    if (!isMacosControlOn() || opts.takeOver || opts.restart) return undefined;
    const reason = await outOfProcessReason(bundleId, opts.appPath);
    return reason && (await desktopHelperWorks()) ? reason : undefined;
  };

  /**
   * The library path for a request the helper could not take. When the app
   * needed the helper and this install's helper cannot drive apps, the
   * library's refusal says so.
   */
  const explainMissingHelper = async (err: unknown, appPath?: string): Promise<never> => {
    const reason =
      helperFailed && err instanceof Error
        ? await outOfProcessReason(bundleId, appPath).catch(() => undefined)
        : undefined;
    if (reason) (err as Error).message += HELPER_OUTDATED_NOTE;
    throw err;
  };

  const launchOnChosenPath = async (opts: MacosLaunchOptions): Promise<MacosLaunchResult> => {
    const choice = chooseLaunchPath(opts);
    choosing = choice.catch(() => undefined);
    const reason = await choice;
    return reason
      ? launchDesktopApp(bundleId, opts, reason)
      : injected.launch(opts).catch((err: unknown) => explainMissingHelper(err, opts.appPath));
  };

  return {
    ...injected,
    bundleId,
    call: async <T>(
      method: string,
      params?: Record<string, unknown>,
      opts?: Parameters<MacosAppApi["call"]>[2]
    ): Promise<T> => {
      // A call bound to a connection of the library never goes anywhere else.
      const session = opts?.connection ? undefined : await desktopSession();
      return session
        ? callDesktopApp<T>(session, method, params, opts?.timeoutMs)
        : injected.call<T>(method, params, opts).catch(explainMissingHelper);
    },
    launch: (opts = {}) => {
      // A forced launch is the library's own: a repeat in flight gets that launch's promise.
      return opts.takeOver || opts.restart ? injected.launch(opts) : launchOnChosenPath(opts);
    },
    connect: async () => {
      const session = await desktopSession();
      return session ? { pid: session.pid, isOpen: true } : injected.connect();
    },
    isConnected: () => injected.isConnected() || liveSession(bundleId) !== undefined,
    outOfProcess: () => !injected.isConnected() && liveSession(bundleId) !== undefined,
    handshake: () => {
      const session = injected.isConnected() ? undefined : liveSession(bundleId);
      return session
        ? { bundleId, pid: session.pid, platform: "macos", protocol: 0 }
        : injected.handshake();
    },
  };
}
