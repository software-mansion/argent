import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  FAILURE_CODES,
  FailureError,
  TypedEventEmitter,
  getFailureSignal,
  type DeviceInfo,
  type FailureCode,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import { macosArtifacts } from "@argent/native-devtools-ios";
import {
  attachNdjsonReader,
  createNdjsonCdpRequester,
  reportDroppedFrameToStderr,
  writeNdjsonFrame,
  type NdjsonCdpRequester,
} from "../utils/ndjson-socket";
import { macosAppIdFromBundleId, parseMacosAppBundleId } from "../utils/device-info";
import { pidIsAlive, pollPidsUntilGone, signalGroupThenPid } from "../utils/process-kill";
import { settleWithin, sleep } from "../utils/timing";
import { startSuspensionWatch, type SuspensionWatch } from "../utils/macos-suspension-watch";
import type { AppSuspensionWindow } from "../utils/ios-profiler/app-suspensions";
import {
  chromiumRefusal,
  findMacosAppByBundleId,
  findRunningCopies,
  getTrackedMacosApp,
  hardenedRuntimeRefusal,
  inspectMacosApp,
  macosAppLogPath,
  macosFailure,
  macosListenSocket,
  macosVersionRefusal,
  noListenSocketNote,
  prepareSocketDir,
  processRunsExecutable,
  recordTrackedMacosApp,
  runningTrackedApp,
  stageLibraryFor,
  trackedAppKind,
  type MacosAppInfo,
} from "../utils/macos-apps";
import type { MacosAppKind } from "../utils/macos-app-kind";
import { withMacosDesktopFallback } from "../utils/macos-desktop";
import {
  createIosNetworkRecords,
  lastIosRecordNumber,
  type IosNetworkCaptureState,
  type IosNetworkRecords,
} from "./ios-network-records";
import { isInjectableBundleId } from "./native-devtools";
import type { NativeNetworkRecord } from "../utils/native-network-record";

/** The library acknowledges Network.enable and Network.disable within this. */
const NETWORK_CAPTURE_ACK_TIMEOUT_MS = 5_000;
/**
 * How long a closed channel's process gets to exit. Then its open requests
 * fail: as ended when the process is gone, else as cut off by the drop while
 * argent has not reconnected.
 */
const PROCESS_EXIT_WAIT_MS = 2_000;

/**
 * The in-app library of one native Mac app (device id `macos-app-<bundle id>`):
 * starting the app with the library loaded, the channel to it, and stopping
 * the app.
 *
 * `argent-macos-helper launch` starts the app and hands it one end of a socket
 * pair as descriptor 3; argent keeps the other end. The library also listens on
 * a socket path, so a new tool-server can reconnect to an app an earlier one
 * started.
 *
 * Wire format: newline-delimited JSON. The first message on each connection is
 * the handshake `{"type":"Control","payload":{"bundleId","pid","platform":"macos","protocol","libraryVersion"}}`,
 * with `identifierForVendor` too in a Mac Catalyst app.
 * A request is `{"type":"ViewInspector","payload":{"id","method","params","deadline"}}`;
 * its reply carries the same id with `result` or `error: {message}`. `deadline`
 * (ms since 1970) is when argent stops waiting: a request that has not run by
 * then never runs, so a retry after a timeout does not type or click twice.
 * The network capture speaks CDP: `{"type":"CDP","payload":{"id","method"}}`
 * with Network.enable or Network.disable, which the library answers with the
 * same id. While capture is on, it reports each request as events
 * `{"type":"CDP","payload":{"method","params"}}`. A new connection starts with
 * capture off.
 */

export const MACOS_APP_NAMESPACE = "MacosApp";

export function macosAppRef(device: DeviceInfo): { urn: string; options: { device: DeviceInfo } } {
  return { urn: `${MACOS_APP_NAMESPACE}:${device.id}`, options: { device } };
}

interface MacosLibraryHandshake {
  bundleId: string;
  pid: number;
  platform: "macos";
  protocol: number;
  libraryVersion?: string;
  /**
   * A Mac Catalyst app's `UIDevice.identifierForVendor`, which React Native
   * hashes into the app's id in Metro's inspector. Absent in an AppKit app and
   * from a library that predates it.
   */
  identifierForVendor?: string;
}

/** `NSUUID.UUIDString`: uppercase hex in the 8-4-4-4-12 groups. */
const VENDOR_ID_PATTERN = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

interface MacosLaunchOptions {
  /**
   * The `.app` bundle, resolved through symlinks. Defaults to the tracked path,
   * then to the Spotlight lookup of the bundle id. While argent runs a copy
   * from another path, a launch is refused, also with `takeOver`.
   */
  appPath?: string;
  /**
   * Extra arguments for the app executable. Omitted, the app gets the
   * arguments of its last start (launch-app and restart-app rely on that), or
   * none with `noLastArgs`. Only given `args` are compared with a running app's.
   */
  args?: string[];
  /** Omitted `args` start the app with no arguments. */
  noLastArgs?: boolean;
  /**
   * Extra environment variables for this start only, such as
   * `MallocStackLogging` for a profile. A later start does not repeat them,
   * and they cannot replace the variables of the argent library.
   */
  env?: Readonly<Record<string, string>>;
  /** How long the library gets to answer after the spawn. Default 20 s. */
  handshakeTimeoutMs?: number;
  /** How long a new process gets to show its first window. Default 10 s. */
  windowTimeoutMs?: number;
  /**
   * Quit argent's own copy and start it again, instead of handing it back. A
   * copy that runs without the argent library is still refused.
   */
  restart?: boolean;
  /**
   * As `restart`, and also quit the copies of the same build that run without
   * the argent library (the user opened the app, or Xcode Run started it),
   * instead of refusing. Only `boot-device` with `force` asks for it. Copies
   * are quit only after every check that can refuse the start. A copy of
   * another build is never quit, argent's own included.
   */
  takeOver?: boolean;
}

export interface MacosLaunchResult extends MacosLibraryHandshake {
  /** The device kind of the running build: an AppKit app or a Mac Catalyst app. */
  kind: MacosAppKind;
  /** The arguments the running app was started with. */
  args: string[];
  appPath: string;
  sandboxed: boolean;
  /** The app's stdout and stderr. */
  logPath: string;
  /** The app was already running with the library; nothing was started. */
  alreadyRunning?: true;
  /** Something about the start that the caller should report. */
  note?: string;
}

/**
 * One connection to the library, from {@link MacosAppApi.connect}. The library
 * drops what a connection started, such as a screen recording, when that
 * connection closes: when the app quits, when stop-simulator-server closes it,
 * or when another tool-server connects to the app.
 */
export interface MacosAppConnection {
  /** The app process at the other end. */
  readonly pid: number;
  readonly isOpen: boolean;
}

/** Requests that only read the app, or scroll to what it shows. */
const READS =
  /^(?:Accessibility\.getTree|App\.(?:state|answers|readiness)|Window\.(?:frame|list)|Panel\.list|Menu\.(?:list|find)|Element\.(?:value|address|form|takesKeys|namesOutOfView|reveal)|Files\.(?:selection|selected|menuTitles|folder|at)|Input\.textFocus)$/;

/** Whether a request can press, type, or change something, which holds for any unknown one. */
export function actsOnApp(method: string, params: Record<string, unknown>): boolean {
  return !READS.test(method) && !(method === "Element.act" && params.action === "locate");
}

export interface MacosAppApi {
  readonly bundleId: string;
  /** How many requests have gone out that can change something in the app. */
  acted?: number;
  /**
   * Send one ViewInspector request to the in-app library and resolve with its
   * `result`. Rejects with the library's error message, or with an error that
   * names `boot-device` / `launch-app` when the app is not running. Reconnects
   * through the library's listening socket when the first channel is gone.
   * A request that times out never runs in the app later, unless `runLate`.
   * With `connection`, the request goes over that connection only and never
   * over a new one: it fails with `MACOS_APP_CONNECTION_LOST` once that
   * connection closed.
   */
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; runLate?: boolean; connection?: MacosAppConnection }
  ): Promise<T>;
  /**
   * Waits for a launch in flight, connects when there is no connection, and
   * returns the connection that calls go over now.
   */
  connect(): Promise<MacosAppConnection>;
  launch(opts?: MacosLaunchOptions): Promise<MacosLaunchResult>;
  isConnected(): boolean;
  /**
   * True while `argent-macos-helper` drives the app from outside its process.
   * It takes a whole click or a whole text in one request and waits for the
   * app to settle before it answers. Absent on the library alone.
   */
  outOfProcess?(): boolean;
  handshake(): MacosLibraryHandshake | null;
  /**
   * Watches when macOS holds the app (process `pid`) suspended, which
   * Instruments does while it checks the app for leaks during a native
   * profile. While it watches, a call waits until the app runs again before it
   * is sent, and its timeout leaves out the time the app was suspended. `end()`
   * stops the watch and returns what it saw. Null when the helper cannot watch.
   */
  watchSuspensions(pid: number): Promise<{ end(): AppSuspensionWindow[] } | null>;
  /**
   * Starts native network capture: ends a stop and stays on, so every later
   * connection, also the one to a restarted app, is armed when argent adopts
   * it. Resolves armed once the app's connection acknowledges Network.enable,
   * and with a reason when it does not within 5 s or the app does not run.
   * Marks where the start begins, with the caller's Metro port, before the
   * enable, so a request during the arming counts. Never rejects.
   */
  startNetworkCapture(metroPort: number): Promise<{ armed: boolean; reason?: string }>;
  /**
   * Stops native network capture and keeps the records: no new request is
   * recorded, and no later connection is armed until the next start. A
   * connected app is sent Network.disable, which it acknowledges within 5 s.
   * Never rejects.
   */
  stopNetworkCapture(): Promise<{ confirmed: boolean; reason?: string }>;
  /**
   * Turns off the capture that an earlier start left on for the app's next
   * connection, as before any start, when a later start finds that argent
   * cannot capture the copy that runs. A stop stays, and so do the records
   * and the stop's mark. Does nothing while the app is connected.
   */
  forgetNetworkCaptureStart(): void;
  isNetworkCaptureStarted(): boolean;
  isNetworkCaptureStopped(): boolean;
  /** Where the last start began: records numbered higher came after it. A stop keeps it. */
  networkCaptureMark(): { lastRecord: number; metroPort: number } | undefined;
  /**
   * The connected process did not acknowledge the last stop's
   * Network.disable, so it may still intercept its requests. A late
   * acknowledgement, a start and a new connection end it.
   */
  isNetworkCaptureStopUnconfirmed(): boolean;
  /**
   * True once per start that found the app running: its requests before the
   * start were not recorded. Reading it clears it.
   */
  takeCaptureGap(): boolean;
  /** The app's request records, kept across reconnects and relaunches until the service stops. */
  networkRecords(): IosNetworkRecords;
  /**
   * Tells `observer` when argent quits its own copy of the app to start it
   * again (restart-app, boot-device with force, an e2e launch step), and when
   * a launch leaves the app running, so what runs over one connection can end
   * before the quit and go on over the next. The launch waits for the
   * observer, so the observer must bind its calls to a connection: an unbound
   * call or `connect()` waits for the launch. Returns the function that stops
   * the observation.
   */
  observeRelaunch(observer: MacosRelaunchObserver): () => void;
}

export interface MacosRelaunchObserver {
  /** argent is about to quit its own copy of the app. The quit waits for this. */
  beforeQuit(): Promise<void>;
  /**
   * A launch ended with the app running and connected: a new process, or the
   * one whose quit was refused. The launch waits for this.
   */
  afterLaunch(connection: MacosAppConnection): Promise<void>;
}

/**
 * The protocol this tool-server speaks. The library raises it only for changes an older tool-server cannot read,
 * and together with this one when a newer tool-server needs what an older library lacks: 2 answers `covers`.
 */
const MACOS_LIBRARY_PROTOCOL = 2;

const DEFAULT_CALL_TIMEOUT_MS = 10_000;
const HELPER_TIMEOUT_MS = 10_000;
/** From the spawn to the handshake, which the library sends when the app finishes launching or shows a dialog before. */
const HANDSHAKE_TIMEOUT_MS = 20_000;
const RECONNECT_TIMEOUT_MS = 5_000;
/**
 * How long a busy app gets to take the quit, and how long `Application.terminate`
 * gets before argent looks for a prompt, then signals the app.
 */
const TERMINATE_GRACE_MS = 5_000;
/** Window kinds of `Window.list` that keep an app from quitting until the agent answers them. */
const PROMPT_KINDS = ["alert", "sheet", "file-panel"];
const SIGNAL_GRACE_MS = 2_000;
const POLL_MS = 100;
const WINDOW_TIMEOUT_MS = 10_000;
/**
 * The longest a call waits for a suspended app before it is sent. Instruments'
 * leak checks suspended an app that argent drove for up to about 25 s (most for
 * 1 to 10 s).
 */
const MAX_SUSPENDED_WAIT_MS = 25_000;
/**
 * The suspension watch of each app, by bundle id: module-wide, as a
 * stop-simulator-server disposes the service instance while the native profile
 * that started the watch keeps it until its stop.
 */
const suspensionWatches = new Map<string, SuspensionWatch>();

/** Replaces the library's bare "No window", which leaves the agent without a way back. */
export const MACOS_NO_WINDOW_MESSAGE =
  "The app has no open window. Open one with the app's own command, such as File > New, " +
  "through menu-bar or its keyboard shortcut.";

/** One window of a `Window.list` reply. */
interface MacosListedWindow {
  number?: unknown;
  kind?: unknown;
  isReference?: unknown;
  isVisible?: unknown;
  isMiniaturized?: unknown;
}

/** The windows of a `Window.list` reply, or none when it has no list. */
export function listedWindows(reply: unknown): MacosListedWindow[] {
  const windows = (reply as { windows?: unknown } | null)?.windows;
  return Array.isArray(windows) ? windows : [];
}

function shownPrompts(reply: unknown): MacosListedWindow[] {
  return listedWindows(reply).filter(
    (w) => w.isVisible === true && PROMPT_KINDS.includes(w.kind as string)
  );
}

function quitPromptRefusal(bundleId: string, prompt: MacosListedWindow): FailureError {
  return macosFailure(
    prompt.kind === "file-panel"
      ? `${bundleId} did not quit: it shows a file panel, probably asking whether to keep ` +
          `a new document. Answer it with file-panel (discard closes the document without ` +
          `saving), then try again.`
      : `${bundleId} did not quit: it shows a prompt, probably asking whether to save ` +
          `changes. Answer it (describe shows it), then try again.`,
    FAILURE_CODES.MACOS_APP_TERMINATE_FAILED,
    "macos_app_terminate",
    "validation"
  );
}

function notRunningError(bundleId: string): FailureError {
  return macosFailure(
    `${bundleId} is not running. Start it with boot-device (macosAppPath) or launch-app ` +
      `on the device ${macosAppIdFromBundleId(bundleId)}.`,
    FAILURE_CODES.MACOS_APP_NOT_RUNNING,
    "macos_app_connect",
    "not_found"
  );
}

/** The stage of the not-running error when argent has no build of the app to look for a copy of. */
const BUILD_UNKNOWN_STAGE = "macos_app_locate";

/**
 * No copy that argent started runs, and argent has no build to look for
 * another copy of: a copy can run, so the error does not say that the app does
 * not run. launch-app cannot find the build either, so only boot-device with
 * the path starts it, and boot-device reports a copy that runs.
 */
function buildUnknownError(bundleId: string): FailureError {
  return macosFailure(
    `No copy of ${bundleId} that argent started is running. argent cannot find the app's ` +
      `build, so it cannot tell whether a copy that it did not start runs. Start the app ` +
      `with boot-device with macosAppPath (the .app path) on the device ` +
      `${macosAppIdFromBundleId(bundleId)}: boot-device reports a copy that already runs.`,
    FAILURE_CODES.MACOS_APP_NOT_RUNNING,
    BUILD_UNKNOWN_STAGE,
    "not_found"
  );
}

/**
 * The error for a call while no copy that argent started runs: a copy that
 * argent did not start, as launch-app finds it, must quit before a launch can
 * start one with the library. The build is the one argent started last, else
 * Spotlight's. With no such copy the app is not running; with no build to look
 * for, argent cannot tell.
 */
async function noLaunchedCopyError(bundleId: string): Promise<FailureError> {
  const appPath = getTrackedMacosApp(bundleId)?.appPath ?? (await findMacosAppByBundleId(bundleId));
  let info: MacosAppInfo | undefined;
  try {
    info = appPath ? await inspectMacosApp(appPath) : undefined;
  } catch {
    info = undefined;
  }
  if (!info || info.bundleId !== bundleId) return buildUnknownError(bundleId);
  const copies = await findRunningCopies(bundleId, info.executable);
  const refuse = (message: string) =>
    macosFailure(
      message,
      FAILURE_CODES.MACOS_APP_ALREADY_RUNNING,
      "macos_app_reconnect",
      "validation"
    );
  if (copies.same.length > 0) {
    return refuse(
      `${bundleId} is running (pid ${copies.same.join(", ")}) without the argent library: ` +
        `argent did not start that copy, and argent drives only a copy that it starts. ` +
        `launch-app refuses to start a second copy beside it. That copy may be the user's: ` +
        `ask the user to quit it, or to agree to boot-device with force: true, which quits it ` +
        `and starts the app with the library. Unsaved changes in that copy are lost.`
    );
  }
  if (copies.otherBuilds.length > 0) {
    const where = copies.otherBuilds.map((b) => `${b.appPath} (pid ${b.pid})`).join(", ");
    return refuse(
      `${bundleId} is running from ${where} without the argent library: argent did not start ` +
        `that copy, and argent drives only a copy that it starts. argent runs one copy of a ` +
        `bundle id at a time, so launch-app refuses to start ${info.appPath} beside it. Quit ` +
        `that copy if it is yours.`
    );
  }
  return notRunningError(bundleId);
}

/**
 * Why argent refuses to start the app, so that no launch arms its capture: an
 * Electron app or a build that the hardened runtime keeps the library out of.
 * Undefined while argent's own copy runs, and when argent cannot tell, for
 * example when Spotlight does not know the app. The build is the one argent
 * started last. Before argent started the app, it is the build of a copy that
 * runs without the library (the user's, or one that Xcode Run started), which
 * is the app under test. With no such copy, Spotlight's build is only a guess
 * at the build that runs next, so its hardened runtime does not refuse: a Debug
 * build can still run.
 */
export async function macosLaunchRefusal(bundleId: string): Promise<string | undefined> {
  if (await runningTrackedApp(bundleId)) return undefined;
  const tracked = getTrackedMacosApp(bundleId)?.appPath;
  const appPath = tracked ?? (await findMacosAppByBundleId(bundleId));
  if (!appPath) return undefined;
  const inspect = (at: string) => inspectMacosApp(at).catch(() => undefined);
  const info = await inspect(appPath);
  if (info?.bundleId !== bundleId) return undefined;
  const refusal = chromiumRefusal(info);
  if (refusal || tracked) return refusal ?? hardenedRuntimeRefusal(info) ?? undefined;
  const copies = await findRunningCopies(bundleId, info.executable);
  const other = copies.otherBuilds[0];
  const running = copies.same.length > 0 ? info : other && (await inspect(other.appPath));
  if (!running) return undefined;
  return chromiumRefusal(running) ?? hardenedRuntimeRefusal(running) ?? undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorCode(err: unknown): FailureCode | undefined {
  return getFailureSignal(err)?.error_code;
}

/**
 * SIGTERM, up to 2 s, then SIGKILL, up to 2 s, each to a pid only while it
 * still runs `executable` (it can belong to another process by now), or, with
 * `executable` null, to a pid argent has just started (a launcher script runs
 * as `/bin/sh`). No Apple Events, which would need the Automation permission.
 * `group` signals the process group too: argent's copy runs in a process group
 * of its own. A copy argent did not start gets the signal alone, since its
 * group can hold other programs, such as the shell that started it. Returns the
 * pids that got SIGTERM, and those that still run after SIGKILL or that argent
 * may not signal (a process of another user).
 */
async function stopProcesses(
  pids: readonly number[],
  executable: string | null,
  group: boolean
): Promise<{ signalled: number[]; survivors: number[] }> {
  const runs = async (pid: number) =>
    executable === null ? pidIsAlive(pid) : processRunsExecutable(pid, executable);
  const denied: number[] = [];
  const signal = async (targets: readonly number[], name: NodeJS.Signals): Promise<number[]> => {
    const running: number[] = [];
    for (const pid of targets) {
      if (!(await runs(pid))) continue;
      if (group) {
        signalGroupThenPid(process.kill.bind(process), pid, name);
        running.push(pid);
        continue;
      }
      try {
        process.kill(pid, name);
        running.push(pid);
      } catch (err) {
        // Gone meanwhile is fine; a process of another user stays.
        if ((err as NodeJS.ErrnoException).code === "EPERM") denied.push(pid);
      }
    }
    return running;
  };
  const poll = { timeoutMs: SIGNAL_GRACE_MS, pollIntervalMs: POLL_MS };
  const signalled = await signal(pids, "SIGTERM");
  const killed = await signal(await pollPidsUntilGone(signalled, poll), "SIGKILL");
  const survivors = [...new Set(denied)];
  for (const pid of await pollPidsUntilGone(killed, poll)) {
    if (await runs(pid)) survivors.push(pid);
  }
  return { signalled, survivors };
}

function readLogTail(logPath: string): string {
  try {
    const lines = fs.readFileSync(logPath, "utf8").trimEnd().split("\n");
    const tail = lines.slice(-20).join("\n").trim();
    return tail ? `\nLast lines of ${logPath}:\n${tail}` : "";
  } catch {
    return "";
  }
}

/** Validates a handshake payload against the app argent expects on this channel. */
function parseHandshake(
  payload: unknown,
  bundleId: string,
  pid: number | null
): MacosLibraryHandshake {
  const p = (payload ?? {}) as Record<string, unknown>;
  const fail = (detail: string) =>
    macosFailure(
      `The argent library in ${bundleId} sent an unexpected handshake: ${detail}.`,
      FAILURE_CODES.MACOS_APP_HANDSHAKE_INVALID,
      "macos_app_handshake",
      "validation"
    );
  if (p.bundleId !== bundleId) throw fail(`bundle id ${JSON.stringify(p.bundleId)}`);
  if (typeof p.pid !== "number" || !Number.isInteger(p.pid)) throw fail("no pid");
  if (pid !== null && p.pid !== pid) throw fail(`pid ${p.pid}, but the app has pid ${pid}`);
  if (p.platform !== "macos") throw fail(`platform ${JSON.stringify(p.platform)}`);
  if (p.protocol !== MACOS_LIBRARY_PROTOCOL) {
    throw fail(
      `protocol ${JSON.stringify(p.protocol)}, while this argent speaks ${MACOS_LIBRARY_PROTOCOL}. ` +
        `The macOS library and the tool-server come from different releases`
    );
  }
  return {
    bundleId,
    pid: p.pid,
    platform: "macos",
    protocol: p.protocol,
    ...(typeof p.libraryVersion === "string" ? { libraryVersion: p.libraryVersion } : {}),
    ...(typeof p.identifierForVendor === "string" && VENDOR_ID_PATTERN.test(p.identifierForVendor)
      ? { identifierForVendor: p.identifierForVendor }
      : {}),
  };
}

/** Requests that only read the app, so that sending them again changes nothing. */
const READ_METHODS = /^(Accessibility|Screenshot|ViewHierarchy)\.|^Web\.tree$|\.list$/;

/**
 * Another agent's stop-simulator-server, say, during this agent's call: nothing
 * is wrong with the app, and the next call reconnects. Input that the call sent
 * before the close (typing sends one request per character) stays in the app.
 */
function closedByArgentError(bundleId: string, method?: string): FailureError {
  return macosFailure(
    `argent closed its connection to ${bundleId} before the call was answered ` +
      `(the device's services were stopped or the connection was replaced). ` +
      (method === undefined || READ_METHODS.test(method)
        ? `Retry the call: argent connects again.`
        : `Part of its input may have reached the app: check the app's state with describe ` +
          `before you retry, so that nothing is typed or clicked twice. argent connects again.`),
    FAILURE_CODES.MACOS_APP_CONNECTION_CLOSED,
    "macos_app_connection",
    "unknown"
  );
}

interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * The next id of a CDP request on the wire. The channels share it, so no two
 * of them send the same id. The app answers a request body read that it holds
 * until the upload ends on its connection of that time, so a reply can come
 * on a later channel than its request, also on one of a later tool-server.
 * There it must answer no request. The random start keeps the ids of two
 * tool-servers apart.
 */
let nextCdpWireId = randomInt(2 ** 47);

/** What a channel hands its app's service about the network capture. */
interface ChannelNetworkSink {
  /** One network event, with the pid of the process that sent it. */
  event(method: string, params: unknown, pid: number): void;
  /** The channel closed, for whatever reason. */
  closed(channel: LibraryChannel): void;
  /** The library acknowledged the channel's last Network.enable, also after its timeout. */
  enabled(channel: LibraryChannel): void;
}

/**
 * One NDJSON connection to the library: the inherited socket of a launch, or a
 * reconnect through the listening socket. The reader is attached at
 * construction so a handshake that arrives before the helper reports the app's
 * pid is never dropped.
 */
class LibraryChannel {
  /** The CDP requests of the network capture, such as Network.enable. */
  readonly cdp: NdjsonCdpRequester;
  /** The library acknowledged Network.enable on this channel. */
  armed = false;
  /** The Network.enable on its way, resolved by the acknowledgement. */
  enabling?: Promise<boolean>;
  /** Resolves `enabling` as armed when the acknowledgement of an earlier Network.enable arms the channel first. */
  armEnabling?: () => void;
  /** Why the last Network.enable did not arm this channel. */
  enableFailure?: string;
  /** A stop's Network.disable timed out, and no acknowledgement of a Network.disable came since. */
  stopUnconfirmed = false;
  /** Confirms the waiting stop when the acknowledgement of an earlier Network.disable comes first. */
  confirmDisabling?: () => void;
  /**
   * The CDP ids of the Network.enable requests sent on this channel since its
   * last Network.disable: an acknowledgement of any of them arms it.
   */
  private readonly enableIds = new Set<number>();
  /**
   * The CDP ids of the Network.disable requests sent on this channel since its
   * last Network.enable: an acknowledgement of any of them confirms a stop.
   */
  private readonly disableIds = new Set<number>();
  private readonly pending = new Map<number, PendingCall>();
  /** The requester's id of each CDP request this channel sent, by its id on the wire. */
  private readonly cdpIds = new Map<number, number>();
  private nextId = 1;
  private hello: MacosLibraryHandshake | null = null;
  private closeError: FailureError | null = null;
  private socketError: Error | null = null;
  /** argent closed the channel itself (dispose, a replaced channel), not the app. */
  private closedByArgent = false;
  private settleHello!: { resolve: (h: MacosLibraryHandshake) => void; reject: (e: Error) => void };
  /** The handshake, or the error that closed the channel before it. */
  private readonly ready = new Promise<MacosLibraryHandshake>((resolve, reject) => {
    this.settleHello = { resolve, reject };
  });

  /**
   * @param expectedPid the app's pid when known; a launch learns it from the helper after the spawn.
   * @param network receives the network events and the close.
   */
  constructor(
    private readonly socket: net.Socket,
    private readonly bundleId: string,
    private readonly expectedPid: number | null,
    private readonly network: ChannelNetworkSink
  ) {
    this.cdp = createNdjsonCdpRequester(socket, {
      label: `macos-app ${bundleId}`,
      send: (frame) => {
        const p = (frame as { payload: { id: number; method: string } }).payload;
        if (p.method === "Network.enable") {
          this.disableIds.clear();
          this.enableIds.add(p.id);
        }
        if (p.method === "Network.disable") {
          this.enableIds.clear();
          this.disableIds.add(p.id);
        }
        return this.sendCdp(frame as { type: string; payload: { id: number } });
      },
    });
    this.ready.catch(() => undefined);
    attachNdjsonReader(socket, {
      onDropped: reportDroppedFrameToStderr(`macos-app ${bundleId}`),
      onMessage: (msg) => this.onMessage(msg),
    });
    socket.on("error", (err) => {
      this.socketError = err;
    });
    socket.on("close", () => this.onClose());
  }

  get handshake(): MacosLibraryHandshake | null {
    return this.hello;
  }

  get isOpen(): boolean {
    return this.closeError === null;
  }

  async waitForHandshake(timeoutMs: number): Promise<MacosLibraryHandshake> {
    const settled = await settleWithin(this.ready, timeoutMs);
    if (settled.type === "value") return settled.value;
    if (settled.type === "error") throw settled.cause;
    throw macosFailure(
      `The argent library in ${this.bundleId} did not answer within ${timeoutMs} ms.`,
      FAILURE_CODES.MACOS_APP_HANDSHAKE_TIMEOUT,
      "macos_app_handshake",
      "timeout"
    );
  }

  /**
   * @param suspensions when set, a timeout says how long the app was suspended
   *   while it waited. The library drops a request that is past its deadline
   *   when the app runs again, with no answer, so waiting longer would not help.
   */
  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    runLate = false,
    suspensions?: SuspensionWatch
  ): Promise<unknown> {
    if (this.closeError) return Promise.reject(this.closeError);
    const id = this.nextId++;
    const sentAt = Date.now();
    const deadline = runLate ? undefined : sentAt + timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        const suspendedMs = suspensions?.suspendedMsBetween(sentAt, Date.now()) ?? 0;
        reject(
          macosFailure(
            suspendedMs > 0
              ? `${this.bundleId} did not answer ${method} within ${timeoutMs} ms: macOS held it ` +
                  `suspended for ${Math.round(suspendedMs)} ms of that time, as Instruments does ` +
                  `while it checks an app for leaks. The ${method} may or may not have happened: ` +
                  `look at the app (describe) before you repeat it.`
              : `${this.bundleId} did not answer ${method} within ${timeoutMs} ms.`,
            FAILURE_CODES.MACOS_APP_RPC_TIMEOUT,
            "macos_app_rpc",
            "timeout"
          )
        );
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.socket.write(
        JSON.stringify({ type: "ViewInspector", payload: { id, method, params, deadline } }) + "\n"
      );
    });
  }

  close(): void {
    this.closedByArgent = true;
    this.socket.destroy();
  }

  /** Sends a CDP request under a wire id that no other channel uses. */
  private sendCdp(frame: { type: string; payload: { id: number } }): boolean {
    const wireId = nextCdpWireId++;
    if (!writeNdjsonFrame(this.socket, { ...frame, payload: { ...frame.payload, id: wireId } })) {
      return false;
    }
    this.cdpIds.set(wireId, frame.payload.id);
    return true;
  }

  private onMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as { type?: unknown; payload?: Record<string, unknown> };
    if (this.hello === null) {
      // The handshake comes first; anything before it is not ours to read.
      if (msg.type !== "Control") return;
      try {
        this.hello = parseHandshake(msg.payload, this.bundleId, this.expectedPid);
        this.settleHello.resolve(this.hello);
      } catch (err) {
        this.fail(err as FailureError);
        this.socket.destroy();
      }
      return;
    }
    if (msg.type === "CDP") {
      // A frame with an id answers a CDP request, before the events after it
      // are read. An id that this channel did not send answers a request of
      // an earlier channel, so it answers nothing here. A network event has a
      // method and no id.
      const p = msg.payload;
      if (p?.id !== undefined) {
        const id = typeof p.id === "number" ? this.cdpIds.get(p.id) : undefined;
        // An app held suspended (Instruments, a debugger) acknowledges after the
        // request timed out, also while a retry waits for its own, and from then on it captures.
        if (id !== undefined && this.enableIds.has(id) && "result" in p) this.network.enabled(this);
        if (id !== undefined && this.disableIds.has(id) && "result" in p) {
          this.stopUnconfirmed = false;
          this.confirmDisabling?.();
        }
        if (id !== undefined && this.cdp.handleResponse({ ...p, id })) {
          this.cdpIds.delete(p.id as number);
        }
        return;
      }
      if (p && typeof p.method === "string") {
        this.network.event(p.method, p.params, this.hello.pid);
      }
      return;
    }
    if (msg.type !== "ViewInspector" || !msg.payload) return;
    const id = msg.payload.id;
    const call = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!call) return;
    this.pending.delete(id as number);
    clearTimeout(call.timer);
    const error = msg.payload.error as { message?: unknown } | undefined;
    if (!error) {
      call.resolve(msg.payload.result);
      return;
    }
    const message =
      typeof error.message === "string" && error.message
        ? error.message
        : `${call.method} failed in ${this.bundleId}.`;
    call.reject(
      macosFailure(
        message === "No window" ? MACOS_NO_WINDOW_MESSAGE : message,
        FAILURE_CODES.MACOS_APP_RPC_ERROR,
        "macos_app_rpc",
        "unknown"
      )
    );
  }

  private onClose(): void {
    const detail = this.socketError ? ` (${this.socketError.message})` : "";
    this.fail(
      this.closedByArgent
        ? closedByArgentError(this.bundleId)
        : macosFailure(
            this.hello
              ? `The connection to ${this.bundleId} closed${detail}: the app quit or crashed.`
              : `The connection to ${this.bundleId} closed before the argent library answered${detail}.`,
            FAILURE_CODES.MACOS_APP_CONNECTION_LOST,
            "macos_app_connection",
            "unknown"
          )
    );
    this.network.closed(this);
  }

  private fail(err: FailureError): void {
    if (this.closeError) return;
    this.closeError = err;
    this.armed = false;
    this.cdp.close();
    this.settleHello.reject(err);
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(err);
    }
    this.pending.clear();
  }
}

/** The variables of a Finder launch that the tool-server can pass on. */
const FINDER_ENV_KEYS = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "PATH",
  "LANG",
  "SSH_AUTH_SOCK",
  "__CF_USER_TEXT_ENCODING",
];

/**
 * The helper's environment, which the app inherits: what a Finder launch gives
 * an app, plus the library's variables. Not the tool-server's own, which holds
 * the user's tokens and argent's: ARGENT_AUTH_TOKEN with ARGENT_PORT would let
 * the app, even a sandboxed one, drive the tool-server. The bootstrap travels
 * as `--insert-library`.
 */
function macosLaunchEnv(
  bundleId: string,
  listenSocketEnv: string | undefined,
  extra: Readonly<Record<string, string>> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of FINDER_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, extra);
  env.ARGENT_INJECT_BUNDLE_ID = bundleId;
  env.NATIVE_DEVTOOLS_FD = "3";
  if (listenSocketEnv) env.NATIVE_DEVTOOLS_LISTEN_SOCKET = listenSocketEnv;
  return env;
}

function helperLaunchFailure(executable: string, detail: string, cause?: unknown): FailureError {
  return macosFailure(
    `argent-macos-helper could not start ${executable}: ${detail}`,
    FAILURE_CODES.MACOS_APP_SPAWN_FAILED,
    "macos_app_helper_launch",
    "subprocess",
    cause
  );
}

/** Waits for the `{"pid":N}` of `argent-macos-helper launch`, which exits once the app is spawned. */
async function helperPid(child: ReturnType<typeof spawn>, executable: string): Promise<number> {
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, HELPER_TIMEOUT_MS);
  let code: number | null;
  let signal: NodeJS.Signals | null;
  try {
    // `close` would wait for descriptor 3, which the app keeps open: wait for
    // the exit and for the end of the two output pipes instead.
    [[code, signal]] = await Promise.all([
      once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>,
      once(child.stdout!, "close"),
      once(child.stderr!, "close"),
    ]);
  } catch (err) {
    throw helperLaunchFailure(executable, errorMessage(err), err);
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw helperLaunchFailure(executable, `no answer within ${HELPER_TIMEOUT_MS} ms`);
  if (code !== 0)
    throw helperLaunchFailure(
      executable,
      stderr.trim() || (signal ? `killed by ${signal}` : `exit ${code}`)
    );
  const line = stdout.split("\n").find((l) => l.trim().startsWith("{"));
  let pid: unknown;
  try {
    pid = line ? (JSON.parse(line) as { pid?: unknown }).pid : undefined;
  } catch {
    // Reported below.
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    throw helperLaunchFailure(executable, `unexpected output ${JSON.stringify(stdout.trim())}`);
  }
  return pid;
}

/**
 * The last launch of each app, by bundle id. Launches run one at a time, and
 * call() waits for the one in flight, also one that a stop-simulator-server
 * started on the service instance it disposed.
 */
const lifecycles = new Map<
  string,
  { key: string; run: Promise<MacosLaunchResult>; settled: Promise<unknown>; pending: boolean }
>();

/** The connection handed out for each channel, and the channel behind each one. */
const connections = new WeakMap<LibraryChannel, MacosAppConnection>();
const connectionChannels = new WeakMap<MacosAppConnection, LibraryChannel>();

function connectionOf(ch: LibraryChannel): MacosAppConnection {
  let connection = connections.get(ch);
  if (!connection) {
    connection = {
      pid: ch.handshake!.pid,
      get isOpen() {
        return ch.isOpen;
      },
    };
    connections.set(ch, connection);
    connectionChannels.set(connection, ch);
  }
  return connection;
}

/** A call pinned to a connection that closed is not sent over a new one. */
function connectionGoneError(bundleId: string, method: string, cause?: unknown): FailureError {
  return macosFailure(
    `The connection to ${bundleId} that ${method} was bound to has closed: the app quit or ` +
      `restarted, stop-simulator-server closed it, or another tool-server connected to the ` +
      `app. argent did not send ${method} over a new connection, as the app dropped what the ` +
      `old one started.`,
    FAILURE_CODES.MACOS_APP_CONNECTION_LOST,
    "macos_app_connection",
    "unknown",
    cause
  );
}

/**
 * The quit of argent's own copy that a prompt holds up, by bundle id: the pid
 * and the prompts that were open before argent asked the app to quit. Asked
 * again while it waits for that answer, AppKit quits without saving, so a retry
 * is refused while the app shows a prompt that was not open before. Module-wide,
 * as a stop-simulator-server between the two calls disposes the service instance.
 */
const heldQuits = new Map<string, { pid: number; openBefore: Set<unknown> }>();

/** How a CDP request of the records fails when the app's connection is gone. */
function connectionClosedBefore(bundleId: string, method: string): FailureError {
  return new FailureError(
    `macos-app ${bundleId}: the connection closed before ${method} was answered`,
    {
      error_code: FAILURE_CODES.NDJSON_CDP_CONNECTION_CLOSED,
      failure_stage: "ndjson_cdp_request",
      failure_area: "tool_server",
      error_kind: "network",
    }
  );
}

/**
 * The network capture of every Mac app service, so a reader that knows only a
 * `macos-` id finds its record without the service.
 */
const macosCaptures = new Set<{ records: IosNetworkRecords; captured: () => boolean }>();

/** Ids are unique per tool-server, so the app that recorded one does not matter. */
export function findMacosNativeRecord(
  id: string
): { records: IosNetworkRecords; record: NativeNetworkRecord } | undefined {
  for (const { records } of macosCaptures) {
    const record = records.record(id);
    if (record) return { records, record };
  }
  return undefined;
}

/** Some Mac app has capture started or stopped, so its ids can be listed. */
export function hasMacosNetworkCapture(): boolean {
  return [...macosCaptures].some(({ captured }) => captured());
}

/**
 * Sending a request to a suspended app starts its deadline while nothing in the
 * app can run: a suspension longer than the deadline drops the request. So the
 * request waits until the app runs again, as an iOS simulator app gets its touch
 * after the suspension.
 */
async function waitWhileSuspended(watch: SuspensionWatch, method: string): Promise<void> {
  const since = watch.suspendedSince();
  if (since === null) return;
  if (await watch.waitUntilRunning(MAX_SUSPENDED_WAIT_MS)) return;
  throw macosFailure(
    `macOS has held the app suspended for ${Math.round((Date.now() - since) / 1000)} s, so argent ` +
      `did not send ${method}: Instruments suspends an app while it checks it for leaks (up ` +
      `to about 25 s), and a debugger while it stops it. Try again; if the app stays ` +
      `suspended, continue it in the debugger or stop the native profile.`,
    FAILURE_CODES.MACOS_APP_RPC_TIMEOUT,
    "macos_app_rpc",
    "timeout"
  );
}

function createMacosAppApi(bundleId: string): { api: MacosAppApi; dispose: () => void } {
  let channel: LibraryChannel | null = null;
  let connecting: Promise<LibraryChannel> | null = null;
  let launching = false;
  let disposed = false;

  // Network capture: on from network-capture-start until network-capture-stop.
  // A new channel starts with capture off, so adopt sends Network.enable on
  // each one while capture is on.
  let captureStarted = false;
  let captureStopped = false;
  let captureMark: { lastRecord: number; metroPort: number } | undefined;
  let captureGap = false;
  /** argent launched the recorded process while capture was on, and capture stayed on. */
  let armedSinceLaunch = false;
  /**
   * The app process whose events the records take, and the channel they come
   * on. The records number the process as their connection: argent can
   * reconnect to the same process, which keeps its number, and a new process
   * gets the next one. A process without a listening socket keeps only the
   * channel of its start, so argent cannot reconnect to it.
   */
  let recordedProcess: {
    pid: number;
    index: number;
    channel: LibraryChannel;
    listens: boolean;
  } | null = null;
  let nextProcessIndex = 1;

  /** The adopted channel, while it is open. */
  const liveChannel = (): LibraryChannel | null =>
    channel?.isOpen && channel.handshake ? channel : null;

  const captureState = (): IosNetworkCaptureState => {
    const ch = liveChannel();
    if (!ch) {
      return {
        armed: false,
        note: captureStarted
          ? "the app is not connected; capture arms when argent starts the app or connects to it, as network-capture-start does"
          : "the app is not connected",
      };
    }
    return {
      armed: ch.armed,
      pid: ch.handshake!.pid,
      ...(ch.armed
        ? {}
        : ch.enabling
          ? { note: "waiting for the app to acknowledge Network.enable" }
          : ch.enableFailure
            ? { note: ch.enableFailure }
            : {}),
    };
  };

  const records = createIosNetworkRecords(
    captureState,
    {
      liveConnection: () => {
        const ch = liveChannel();
        return ch && recordedProcess?.pid === ch.handshake!.pid ? recordedProcess.index : undefined;
      },
      request: (index, method, params, timeoutMs) => {
        const ch = liveChannel();
        return ch && recordedProcess?.index === index && recordedProcess.pid === ch.handshake!.pid
          ? ch.cdp.request(method, params, { timeoutMs })
          : Promise.reject(connectionClosedBefore(bundleId, method));
      },
      // Not once the app's services stopped, which drops the records, or the process ended.
      canReconnect: (index) =>
        !disposed &&
        recordedProcess?.index === index &&
        recordedProcess.listens &&
        pidIsAlive(recordedProcess.pid),
    },
    () => captureStarted,
    "macos-native"
  );
  const capture = { records, captured: () => captureStarted || captureStopped };
  macosCaptures.add(capture);

  const network: ChannelNetworkSink = {
    event(method, params, pid) {
      // The app sends the events of a request in flight to whichever client is
      // connected: also after Network.disable, and on a new connection to the
      // same process before it acknowledges Network.enable. Only a new request
      // waits for the capture to be on.
      if (recordedProcess?.pid === pid) records.fold(recordedProcess.index, method, params);
    },
    closed(ch) {
      const process = recordedProcess;
      if (!ch.handshake || process?.pid !== ch.handshake.pid) return;
      // The app turns capture off when argent's connection closes. The events
      // of its open requests that come before argent reconnects reach no
      // client, so an end can be lost. A reconnect fails them in adopt, and
      // one that still runs completes when its end comes on the new connection.
      void pollPidsUntilGone([process.pid], {
        timeoutMs: PROCESS_EXIT_WAIT_MS,
        pollIntervalMs: POLL_MS,
      }).then((left) => {
        if (disposed) return;
        if (left.length === 0) {
          records.connectionClosed(process.index, { superseded: false, running: false });
        } else if (recordedProcess?.channel === ch) {
          records.connectionClosed(process.index, { superseded: false, running: true });
        }
      });
    },
    enabled(ch) {
      if (!captureStarted) return;
      ch.armed = true;
      delete ch.enableFailure;
      ch.armEnabling?.();
    },
  };

  /**
   * Sends Network.enable unless the channel is armed or already waiting for
   * the reply. The reply arms the channel as its frame is read, before the
   * events after it, unless capture was stopped meanwhile. A channel that does
   * not answer in time stays unarmed until its late reply comes: the next
   * start asks again, and the late reply of an earlier start also arms it.
   */
  const enableOn = (ch: LibraryChannel): Promise<boolean> => {
    if (ch.armed) return Promise.resolve(true);
    if (ch.enabling) return ch.enabling;
    delete ch.enableFailure;
    const enabling = new Promise<boolean>((resolve) => {
      ch.armEnabling = () => resolve(true);
      ch.cdp.request("Network.enable", {}, { timeoutMs: NETWORK_CAPTURE_ACK_TIMEOUT_MS }).then(
        () => resolve(ch.armed),
        (err: unknown) => {
          if (ch.isOpen && !disposed && !ch.armed) {
            ch.enableFailure =
              getFailureSignal(err)?.error_kind === "timeout"
                ? `the app did not acknowledge Network.enable within ${NETWORK_CAPTURE_ACK_TIMEOUT_MS / 1000} s; network-capture-start asks again`
                : `the app did not enable capture (${errorMessage(err)}); network-capture-start asks again`;
          }
          resolve(false);
        }
      );
    }).finally(() => {
      if (ch.enabling !== enabling) return;
      ch.enabling = undefined;
      ch.armEnabling = undefined;
    });
    ch.enabling = enabling;
    return enabling;
  };

  const adopt = (ch: LibraryChannel, launched = false, listens = true): void => {
    if (channel !== ch) channel?.close();
    channel = ch;
    const pid = ch.handshake!.pid;
    if (recordedProcess?.pid !== pid) {
      // The last process is gone, so its open requests never finish.
      if (recordedProcess) {
        records.connectionClosed(recordedProcess.index, { superseded: true });
      }
      recordedProcess = { pid, index: nextProcessIndex++, channel: ch, listens };
      // A process argent did not start just now ran before capture reached it.
      captureGap = captureStarted && !launched;
      armedSinceLaunch = launched && captureStarted;
    } else if (recordedProcess.channel !== ch) {
      // The open requests of the same process lost their events while argent
      // was not connected. One that still runs completes when its end comes.
      records.connectionClosed(recordedProcess.index, { superseded: false, running: true });
      recordedProcess.channel = ch;
    }
    if (captureStarted) void enableOn(ch);
  };

  const closeChannel = (): void => {
    channel?.close();
    channel = null;
  };

  /** Connects through the listening socket of the app argent started (a new tool-server, or a dropped channel). */
  const reconnect = async (): Promise<LibraryChannel> => {
    const app = await runningTrackedApp(bundleId);
    if (!app) throw await noLaunchedCopyError(bundleId);
    const notConnected = (detail: string, cause?: unknown) =>
      macosFailure(
        `${bundleId} is running (pid ${app.pid}) but argent cannot reach its library: ${detail} ` +
          `If it is paused in a debugger, continue it and try again. Otherwise run restart-app to ` +
          `start it again with the library.`,
        FAILURE_CODES.MACOS_APP_NOT_CONNECTED,
        "macos_app_reconnect",
        "unknown",
        cause
      );
    if (!app.listenSocket) {
      throw macosFailure(
        `${bundleId} is running (pid ${app.pid}), but argent reaches it only through the ` +
          `connection of its start, which this tool-server does not hold: its bundle id is too ` +
          `long for a listening socket. Quit the app, or run restart-app (or boot-device with ` +
          `force: true) to quit it and start it again.`,
        FAILURE_CODES.MACOS_APP_NOT_CONNECTED,
        "macos_app_reconnect",
        "unknown"
      );
    }
    const ch = new LibraryChannel(
      net.createConnection(app.listenSocket),
      bundleId,
      app.pid,
      network
    );
    try {
      await ch.waitForHandshake(RECONNECT_TIMEOUT_MS);
    } catch (err) {
      ch.close();
      throw notConnected(errorMessage(err), err);
    }
    // A launch in flight closes the channel at its end.
    if (disposed && !launching) {
      ch.close();
      throw closedByArgentError(bundleId);
    }
    adopt(ch);
    return ch;
  };

  const ensureChannel = (): Promise<LibraryChannel> => {
    if (channel?.isOpen && channel.handshake) return Promise.resolve(channel);
    connecting ??= reconnect().finally(() => {
      connecting = null;
    });
    return connecting;
  };

  /**
   * The handshake often comes before the first window is on screen, and a
   * click before it finds no window. Waits for the window argent drives the
   * app through: visible, not minimized, one that can be the main window.
   * Running out of time is a note when the app shows no window, as it may open
   * one later, and a refusal when it shows only panels or borderless windows
   * or has no menu bar. An app that quits meanwhile is a failure.
   */
  const waitForFirstWindow = async (
    ch: LibraryChannel,
    pid: number,
    logPath: string,
    timeoutMs: number,
    uiElement: boolean
  ): Promise<{ note?: string; refusal?: string }> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let shown = false;
      try {
        const windows = listedWindows(await ch.request("Window.list", {}, 2_000)).filter(
          (w) => w.isVisible === true && w.isMiniaturized !== true
        );
        if (windows.some((w) => w.isReference === true)) return {};
        // An open panel at the start leads to a document window.
        shown = windows.some((w) => w.kind !== "file-panel");
      } catch (err) {
        const code = errorCode(err);
        if (code === FAILURE_CODES.MACOS_APP_CONNECTION_LOST && !pidIsAlive(pid)) {
          throw macosFailure(
            `${bundleId} exited right after it started.${readLogTail(logPath)}`,
            FAILURE_CODES.MACOS_APP_EXITED_BEFORE_READY,
            "macos_app_launch_window",
            "subprocess",
            err
          );
        }
        // Anything but a slow answer will not change by asking again.
        if (code !== FAILURE_CODES.MACOS_APP_RPC_TIMEOUT) {
          return {
            note: `argent could not read the window list of ${bundleId}: ${errorMessage(err)}`,
          };
        }
      }
      if (Date.now() + POLL_MS > deadline) {
        if (shown || uiElement) {
          return {
            refusal:
              `${bundleId} shows no window that argent can drive, so argent quit it. argent ` +
              `drives a Mac app through its standard windows, not a menu bar app or an app ` +
              `that shows only panels or borderless windows.`,
          };
        }
        return {
          note:
            `${bundleId} started, but showed no window within ${Math.round(timeoutMs / 1000)} s. ` +
            `Taps and screenshots need a window: open one in the app, or read ${logPath}.`,
        };
      }
      await sleep(POLL_MS);
    }
  };

  /**
   * Quits argent's own copy: `Application.terminate`, then the signals. An app
   * that answers with a new prompt (save changes?) is left to the agent, also
   * on a retry while that prompt waits for its answer; a dialog that was open
   * before does not keep it from being signalled. Returns a note when the
   * signals stopped it or it quit while a dialog was open, which a clean quit
   * does not need.
   */
  const terminate = async (app: {
    pid: number;
    executable: string;
  }): Promise<string | undefined> => {
    let ch: LibraryChannel | null;
    let open = new Set<unknown>();
    let unanswered: MacosListedWindow | undefined;
    try {
      ch = await ensureChannel();
      // The app runs requests one at a time and drops one that waited past its
      // deadline: the list waits for a call in progress, the quit then gets its turn.
      const before = await ch.request("Window.list", {}, TERMINATE_GRACE_MS).catch(() => null);
      const shown = shownPrompts(before);
      const held = heldQuits.get(bundleId);
      unanswered =
        held?.pid === app.pid ? shown.find((w) => !held.openBefore.has(w.number)) : undefined;
      if (!unanswered) {
        open = new Set(shown.map((w) => w.number));
        await ch.request("Application.terminate", {}, 2_000);
      }
    } catch {
      // No channel, or no answer even after the wait: the signals stop it.
      ch = null;
    }
    // The prompt of argent's last quit still waits for its answer.
    if (unanswered) throw quitPromptRefusal(bundleId, unanswered);
    heldQuits.delete(bundleId);
    const left = ch
      ? await pollPidsUntilGone([app.pid], {
          timeoutMs: TERMINATE_GRACE_MS,
          pollIntervalMs: POLL_MS,
        })
      : [app.pid];
    if (ch && left.length > 0) {
      const after = await ch.request("Window.list", {}, 2_000).catch(() => null);
      const prompt = shownPrompts(after).find((w) => !open.has(w.number));
      if (prompt) {
        heldQuits.set(bundleId, { pid: app.pid, openBefore: open });
        throw quitPromptRefusal(bundleId, prompt);
      }
    }
    const { signalled, survivors } = await stopProcesses(left, app.executable, true);
    closeChannel();
    if (survivors.length > 0) {
      throw macosFailure(
        `${bundleId} (pid ${app.pid}) did not exit after SIGKILL.`,
        FAILURE_CODES.MACOS_APP_TERMINATE_FAILED,
        "macos_app_terminate",
        "unknown"
      );
    }
    if (signalled.length === 0) {
      // The dialog may ask about a quit that this tool-server does not know of, such as
      // one from before a tool-server restart, or the user's own Quit: asked to quit
      // again, AppKit quits without saving.
      return open.size > 0
        ? `argent quit ${bundleId} (pid ${app.pid}) while it showed a dialog. Unsaved ` +
            `changes in it may be lost.`
        : undefined;
    }
    const reason =
      open.size > 0
        ? "a dialog it showed kept it from quitting"
        : ch
          ? `it did not quit within ${TERMINATE_GRACE_MS / 1000} s`
          : "argent could not ask it to quit";
    return `argent force-quit ${bundleId} (pid ${app.pid}): ${reason}. Unsaved changes in it may be lost.`;
  };

  const doLaunch = async (opts: MacosLaunchOptions): Promise<MacosLaunchResult> => {
    const hostRefusal =
      process.platform === "darwin"
        ? macosVersionRefusal(os.release())
        : "Native Mac apps can only be driven on macOS.";
    if (hostRefusal) {
      throw macosFailure(
        hostRefusal,
        FAILURE_CODES.MACOS_APP_UNSUPPORTED_HOST,
        "macos_app_launch",
        "unsupported"
      );
    }
    const own = await runningTrackedApp(bundleId);
    const refuse = (message: string, code: FailureCode) =>
      macosFailure(message, code, "macos_app_launch", "validation");

    if (own) {
      // Returning that copy would let the caller test another build without knowing, and a
      // take-over would quit a build that may be another agent's.
      if (opts.appPath && opts.appPath !== own.appPath) {
        throw refuse(
          `${bundleId} already runs from ${own.appPath} (pid ${own.pid}), a different build ` +
            `than ${opts.appPath}. argent runs one copy of a bundle id at a time, and that copy ` +
            `may belong to another agent or worktree, so argent does not replace it. Quit that ` +
            `copy if it is yours (menu-bar can choose its Quit command), or start this build ` +
            `under a bundle id of its own to run both.`,
          FAILURE_CODES.MACOS_APP_ALREADY_RUNNING
        );
      }
      if (!opts.takeOver && !opts.restart) {
        let ch: LibraryChannel;
        try {
          ch = await ensureChannel();
        } catch (err) {
          throw macosFailure(
            errorMessage(err),
            FAILURE_CODES.MACOS_APP_ALREADY_RUNNING,
            "macos_app_launch",
            "unknown",
            err
          );
        }
        // The start's write of the vendor id is missing when that tool-server
        // died before the handshake, or the write failed. This handshake has it.
        const vendorId = ch.handshake?.identifierForVendor;
        if (
          own.catalyst &&
          vendorId &&
          ch.handshake?.pid === own.pid &&
          own.identifierForVendor !== vendorId
        ) {
          try {
            recordTrackedMacosApp({ ...own, identifierForVendor: vendorId });
          } catch {
            // Only the React profiler's lookup needs it; the next reconnect tries again.
          }
        }
        const { appPath, sandboxed, logPath, args } = own;
        const asked = opts.args && JSON.stringify(opts.args);
        const note = [
          asked && asked !== JSON.stringify(args)
            ? `${bundleId} already runs with the arguments ${JSON.stringify(args)}, so it ` +
              `did not get ${asked}. To start it with them, call boot-device with force: true.`
            : undefined,
          own.listenSocket ? undefined : noListenSocketNote(bundleId),
        ]
          .filter(Boolean)
          .join(" ");
        return {
          ...ch.handshake!,
          kind: trackedAppKind(own),
          args,
          appPath,
          sandboxed,
          logPath,
          alreadyRunning: true,
          ...(note ? { note } : {}),
        };
      }
      // A take-over quits the copy below, through the library when it answers, else with signals.
    }

    const tracked = own ?? getTrackedMacosApp(bundleId);
    const appPath =
      opts.appPath ?? tracked?.appPath ?? (await findMacosAppByBundleId(bundleId)) ?? undefined;
    if (!appPath) {
      throw macosFailure(
        `Spotlight knows no app with the bundle id ${bundleId}. Pass the .app path to ` +
          `boot-device as macosAppPath.`,
        FAILURE_CODES.MACOS_APP_NOT_FOUND,
        "macos_app_launch",
        "not_found"
      );
    }
    if (!opts.appPath && tracked && !fs.existsSync(appPath)) {
      throw macosFailure(
        `argent last started ${bundleId} from ${appPath}, which no longer exists. Pass the ` +
          `.app path to boot-device as macosAppPath.`,
        FAILURE_CODES.MACOS_APP_PATH_INVALID,
        "macos_app_launch",
        "not_found"
      );
    }
    const info = await inspectMacosApp(appPath);
    if (info.bundleId !== bundleId) {
      throw refuse(
        `The app at ${info.appPath} has the bundle id ${info.bundleId}, not ${bundleId}. ` +
          `Its device id is ${macosAppIdFromBundleId(info.bundleId)}.`,
        FAILURE_CODES.MACOS_APP_BUNDLE_ID_MISMATCH
      );
    }
    // macOS ignores DYLD_* for Apple's own apps, and they are never the app under test.
    const unsupported = !isInjectableBundleId(bundleId)
      ? `${bundleId} is an Apple app. argent drives only apps it can load its library into, ` +
        `such as your own builds.`
      : chromiumRefusal(info);
    if (unsupported) {
      throw macosFailure(
        unsupported,
        FAILURE_CODES.MACOS_APP_BUNDLE_INVALID,
        "macos_app_launch",
        "unsupported"
      );
    }
    const refusal = hardenedRuntimeRefusal(info);
    if (refusal) {
      throw macosFailure(
        refusal,
        FAILURE_CODES.MACOS_APP_HARDENED_RUNTIME,
        "macos_app_launch",
        "unsupported"
      );
    }
    // A copy of another build is refused even on a take-over: it may be another
    // agent's, and a second copy beside it would take over its socket and its log.
    // argent's own copy runs this build (another one is refused above): the take-over replaces it.
    const copies = await findRunningCopies(bundleId, info.executable, own?.pid);
    if (copies.otherBuilds.length > 0) {
      const where = copies.otherBuilds.map((b) => `${b.appPath} (pid ${b.pid})`).join(", ");
      throw refuse(
        `${bundleId} already runs from ${where}, a different build than ${info.appPath}. ` +
          `argent runs one copy of a bundle id at a time and replaces only a copy of the same ` +
          `build. Quit that copy if it is yours, or start this build under a bundle id of its ` +
          `own to run both.`,
        FAILURE_CODES.MACOS_APP_ALREADY_RUNNING
      );
    }
    if (copies.same.length > 0 && !opts.takeOver) {
      throw refuse(
        `${bundleId} is already running (pid ${copies.same.join(", ")}) without the argent ` +
          `library, and argent drives only a copy that it starts. That copy may be the user's: ` +
          `ask the user to quit it, or to agree to boot-device with force: true, which quits it ` +
          `and starts the app with the library. Unsaved changes in that copy are lost.`,
        FAILURE_CODES.MACOS_APP_ALREADY_RUNNING
      );
    }

    let artifacts: ReturnType<typeof macosArtifacts>;
    try {
      artifacts = macosArtifacts();
    } catch (err) {
      throw macosFailure(
        errorMessage(err),
        FAILURE_CODES.MACOS_APP_LIBRARY_MISSING,
        "macos_app_launch",
        "not_found",
        err
      );
    }
    const bootstrapPath = await stageLibraryFor(info, artifacts);
    const listen = macosListenSocket(bundleId, info.sandboxed);
    const logPath = macosAppLogPath(bundleId);
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    if (listen && !info.sandboxed) prepareSocketDir(listen.path);

    // After every check that can refuse the start: argent's own copy and a copy
    // the user runs are quit only when argent can start the app again.
    let forceQuit: string | undefined;
    if (own) {
      await notifyBeforeQuit();
      try {
        forceQuit = await terminate(own);
      } catch (err) {
        // A refused quit (a save prompt) leaves the app running.
        await notifyAfterLaunch();
        throw err;
      }
    }
    let tookOver: string | undefined;
    if (copies.same.length > 0) {
      const { signalled, survivors } = await stopProcesses(copies.same, info.executable, false);
      if (survivors.length > 0) {
        throw macosFailure(
          `argent could not quit the copy of ${bundleId} that runs without the argent library ` +
            `(pid ${survivors.join(", ")}): it still runs after SIGTERM and SIGKILL, or argent ` +
            `may not signal it. Quit it yourself, then start the app again through argent.`,
          FAILURE_CODES.MACOS_APP_TERMINATE_FAILED,
          "macos_app_take_over",
          "unknown"
        );
      }
      if (signalled.length > 0) {
        tookOver =
          `argent quit the copy of ${bundleId} that ran without the argent library ` +
          `(pid ${signalled.join(", ")}) and started the app with the library. Unsaved changes ` +
          `in that copy are lost.`;
      }
    }

    if (listen && !info.sandboxed) fs.rmSync(listen.path, { force: true });
    fs.writeFileSync(logPath, "");
    const args = opts.args ?? (opts.noLastArgs ? undefined : tracked?.args) ?? [];

    const helper = spawn(
      artifacts.helper,
      [
        "launch",
        "--exe",
        info.executable,
        "--fd",
        "3",
        "--insert-library",
        bootstrapPath,
        "--stdout",
        logPath,
        "--stderr",
        logPath,
        "--",
        ...args,
      ],
      // On macOS every "pipe" entry is a socket pair: the helper's descriptor 3,
      // which the app inherits, is the library's channel; argent keeps stdio[3].
      // The app inherits the working directory, which a Finder launch sets to /.
      {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        env: macosLaunchEnv(bundleId, listen?.env, opts.env),
        cwd: "/",
      }
    );
    // A failed spawn may have no stdio at all. On success, attach the reader
    // as soon as the pipes exist: the handshake can precede the helper's pid.
    try {
      await once(helper, "spawn");
    } catch (err) {
      throw helperLaunchFailure(info.executable, errorMessage(err), err);
    }
    const ch = new LibraryChannel(helper.stdio[3] as net.Socket, bundleId, null, network);
    let pid: number;
    try {
      pid = await helperPid(helper, info.executable);
    } catch (err) {
      ch.close();
      throw err;
    }

    // Recorded before the handshake: if this tool-server dies now, the next
    // one still knows which process to stop.
    const record = {
      bundleId,
      appPath: info.appPath,
      executable: info.executable,
      name: info.name,
      pid,
      sandboxed: info.sandboxed,
      userSelectedReadOnly: info.userSelectedReadOnly,
      listenSocket: listen?.path ?? null,
      logPath,
      args,
      startedAt: Date.now(),
      catalyst: info.catalyst,
    };
    try {
      recordTrackedMacosApp(record);
    } catch (err) {
      // A copy that no record names is one that argent never lists or stops.
      ch.close();
      await stopProcesses([pid], null, true);
      throw err;
    }

    let hello: MacosLibraryHandshake;
    try {
      const timeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
      hello = parseHandshake(await ch.waitForHandshake(timeoutMs), bundleId, pid);
    } catch (err) {
      ch.close();
      if (!pidIsAlive(pid)) {
        throw macosFailure(
          `${bundleId} exited before the argent library answered.${readLogTail(logPath)}`,
          FAILURE_CODES.MACOS_APP_EXITED_BEFORE_READY,
          "macos_app_launch",
          "subprocess",
          err
        );
      }
      const { survivors } = await stopProcesses([pid], null, true);
      const stopped = survivors.length
        ? `argent could not stop it (pid ${pid}).`
        : `argent stopped it again.`;
      const invalid = errorCode(err) === FAILURE_CODES.MACOS_APP_HANDSHAKE_INVALID;
      throw macosFailure(
        invalid
          ? `${errorMessage(err)} ${stopped}`
          : `${bundleId} started, but the argent library did not connect (${errorMessage(err)}), ` +
              `so ${stopped} Check that nothing blocks the app's main thread while it launches, ` +
              `and that its executable is not a launcher script or shell wrapper that starts the app.` +
              readLogTail(logPath),
        invalid
          ? FAILURE_CODES.MACOS_APP_HANDSHAKE_INVALID
          : FAILURE_CODES.MACOS_APP_HANDSHAKE_TIMEOUT,
        "macos_app_launch",
        invalid ? "validation" : "timeout",
        err
      );
    }
    if (hello.identifierForVendor) {
      // For the React profiler, which finds a Mac Catalyst app's JS runtime in
      // Metro by it, also after a tool-server restart. Without it only that
      // lookup fails, so a failed write does not fail the launch.
      try {
        recordTrackedMacosApp({ ...record, identifierForVendor: hello.identifierForVendor });
      } catch {
        // The record of the first write stays.
      }
    }
    const result: MacosLaunchResult = {
      ...hello,
      kind: info.catalyst ? "catalyst" : "app",
      args,
      appPath: info.appPath,
      sandboxed: info.sandboxed,
      logPath,
    };
    adopt(ch, true, listen !== null);
    const { note: noWindow, refusal: noDrivableWindow } = await waitForFirstWindow(
      ch,
      pid,
      logPath,
      opts.windowTimeoutMs ?? WINDOW_TIMEOUT_MS,
      info.uiElement
    );
    if (noDrivableWindow) {
      await terminate({ pid, executable: info.executable });
      throw macosFailure(
        noDrivableWindow,
        FAILURE_CODES.MACOS_APP_BUNDLE_INVALID,
        "macos_app_launch_window",
        "unsupported"
      );
    }
    const note = [forceQuit, tookOver, noWindow, listen ? undefined : noListenSocketNote(bundleId)]
      .filter(Boolean)
      .join(" ");
    await notifyAfterLaunch(connectionOf(ch));
    return note ? { ...result, note } : result;
  };

  const relaunchObservers = new Set<MacosRelaunchObserver>();

  const notifyBeforeQuit = async (): Promise<void> => {
    for (const observer of [...relaunchObservers]) {
      try {
        await observer.beforeQuit();
      } catch {
        // An observer's failure is its own; the launch goes on.
      }
    }
  };

  /** With no connection, tells of the one calls go over now, when the app still runs. */
  const notifyAfterLaunch = async (connection?: MacosAppConnection): Promise<void> => {
    // A dispose closes the connection a launch in flight made.
    if (disposed) return;
    const live = connection ?? (channel?.isOpen && channel.handshake && connectionOf(channel));
    if (!live) return;
    for (const observer of [...relaunchObservers]) {
      try {
        await observer.afterLaunch(live);
      } catch {
        // An observer's failure is its own; the launch goes on.
      }
    }
  };

  const api: MacosAppApi = {
    bundleId,
    async call<T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
      opts: { timeoutMs?: number; runLate?: boolean; connection?: MacosAppConnection } = {}
    ): Promise<T> {
      const pinned = opts.connection ? connectionChannels.get(opts.connection) : undefined;
      if (opts.connection && !pinned?.isOpen) throw connectionGoneError(bundleId, method);
      if (!pinned) await lifecycles.get(bundleId)?.settled;
      if (actsOnApp(method, params)) api.acted = (api.acted ?? 0) + 1;
      try {
        const ch = pinned ?? (await ensureChannel());
        const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
        const suspensions = suspensionWatches.get(bundleId);
        if (suspensions) await waitWhileSuspended(suspensions, method);
        return (await ch.request(method, params, timeoutMs, opts.runLate, suspensions)) as T;
      } catch (err) {
        if (pinned && !pinned.isOpen) throw connectionGoneError(bundleId, method, err);
        if (errorCode(err) === FAILURE_CODES.MACOS_APP_CONNECTION_CLOSED) {
          throw closedByArgentError(bundleId, method);
        }
        throw err;
      }
    },
    async connect() {
      await lifecycles.get(bundleId)?.settled;
      return connectionOf(await ensureChannel());
    },
    launch: (opts = {}) => {
      const key = JSON.stringify(opts);
      const last = lifecycles.get(bundleId);
      // The MCP adapter sends a call again when its attempt times out, while the
      // first attempt still runs: the repeat gets its result instead of a restart.
      if (last?.pending && last.key === key) return last.run;
      const run = (last?.settled ?? Promise.resolve()).then(async () => {
        launching = true;
        try {
          return await doLaunch(opts);
        } finally {
          launching = false;
          // stop-simulator-server came during the launch: the next instance connects anew.
          if (disposed) closeChannel();
        }
      });
      const entry = { key, run, settled: run.catch(() => undefined), pending: true };
      void entry.settled.then(() => (entry.pending = false));
      lifecycles.set(bundleId, entry);
      return run;
    },
    async watchSuspensions(pid) {
      suspensionWatches.get(bundleId)?.end();
      suspensionWatches.delete(bundleId);
      let helper: string;
      try {
        helper = macosArtifacts().helper;
      } catch {
        return null;
      }
      const watch = await startSuspensionWatch(helper, pid);
      if (!watch) return null;
      suspensionWatches.set(bundleId, watch);
      return {
        end: () => {
          if (suspensionWatches.get(bundleId) === watch) suspensionWatches.delete(bundleId);
          return watch.end();
        },
      };
    },
    isConnected: () => Boolean(channel?.isOpen && channel.handshake),
    handshake: () => (channel?.isOpen ? channel.handshake : null),
    async startNetworkCapture(metroPort) {
      captureStopped = false;
      captureMark = { lastRecord: lastIosRecordNumber(), metroPort };
      const startedNow = !captureStarted;
      captureStarted = true;
      if (channel) channel.stopUnconfirmed = false;
      // A stop of the app's services during this start ends the capture: the
      // next service starts with capture off.
      const servicesStopped = {
        armed: false,
        reason:
          "the app's services stopped during this start, which ended the capture; call network-capture-start again",
      };
      // A launch in flight adopts its channel, which arms it.
      await lifecycles.get(bundleId)?.settled;
      if (disposed) return servicesStopped;
      let ch: LibraryChannel;
      try {
        ch = await ensureChannel();
      } catch (err) {
        if (disposed) return servicesStopped;
        const code = errorCode(err);
        const notRunning = code === FAILURE_CODES.MACOS_APP_NOT_RUNNING;
        const buildUnknown =
          notRunning && getFailureSignal(err)?.failure_stage === BUILD_UNKNOWN_STAGE;
        // A copy that argent did not start: capture arms only in a copy that argent starts.
        const notOurs = code === FAILURE_CODES.MACOS_APP_ALREADY_RUNNING;
        // The app runs, so its requests before this start are not recorded, also
        // when argent later reconnects to a process it was connected to before.
        if (!notRunning && !notOurs && startedNow && !armedSinceLaunch) captureGap = true;
        return {
          armed: false,
          reason: buildUnknown
            ? `no copy of ${bundleId} that argent started is running, and argent cannot find the app's build to look for another copy; capture arms when boot-device with macosAppPath starts it`
            : notRunning
              ? `${bundleId} is not running; capture arms when boot-device, launch-app or restart-app starts it`
              : notOurs
                ? `capture arms when argent starts ${bundleId}, which needs the copy that runs now to quit first: ${errorMessage(err)}`
                : `argent cannot reach ${bundleId}, so capture arms when argent connects to it: ${errorMessage(err)}`,
        };
      }
      // A launch this start waited for armed its process from the start.
      if (startedNow && !armedSinceLaunch) captureGap = true;
      const armed = await enableOn(ch);
      if (disposed) return servicesStopped;
      if (armed) return { armed };
      return { armed, reason: captureState().note ?? "the app did not acknowledge Network.enable" };
    },
    async stopNetworkCapture() {
      captureStopped = true;
      captureStarted = false;
      captureGap = false;
      armedSinceLaunch = false;
      const ch = liveChannel();
      // A channel that closed took the capture off with it.
      if (!ch) return { confirmed: true };
      // The next start sends Network.enable again, whatever became of one on its way now.
      ch.armed = false;
      ch.enabling = undefined;
      ch.armEnabling = undefined;
      delete ch.enableFailure;
      // An unconfirmed earlier stop stays in the listing while this one waits.
      // The late acknowledgement of its Network.disable also confirms this stop.
      let confirm!: () => void;
      const disabling = new Promise<void>((resolve, reject) => {
        confirm = resolve;
        ch.cdp
          .request("Network.disable", {}, { timeoutMs: NETWORK_CAPTURE_ACK_TIMEOUT_MS })
          .then(() => resolve(), reject);
      });
      ch.confirmDisabling = confirm;
      try {
        await disabling;
        return { confirmed: true };
      } catch (err) {
        // A stop of the app's services during this stop closed the channel and dropped the records.
        if (disposed) {
          return {
            confirmed: true,
            reason:
              "the app's services stopped during this stop, which dropped the requests it recorded",
          };
        }
        if (!ch.isOpen) return { confirmed: true };
        // Not when a start during the wait turned capture on again.
        if (captureStopped) ch.stopUnconfirmed = true;
        return {
          confirmed: false,
          reason: `${
            getFailureSignal(err)?.error_kind === "timeout"
              ? `the app did not acknowledge Network.disable within ${NETWORK_CAPTURE_ACK_TIMEOUT_MS / 1000} s`
              : `the app did not disable capture (${errorMessage(err)})`
          }; argent records none of its new requests, and its next process starts without capture`,
        };
      } finally {
        if (ch.confirmDisabling === confirm) ch.confirmDisabling = undefined;
      }
    },
    forgetNetworkCaptureStart() {
      // A connected app is a copy that argent captures, and a stop keeps its mark.
      if (liveChannel() || !captureStarted) return;
      captureStarted = false;
      captureGap = false;
      armedSinceLaunch = false;
      // await-network-request reads no layer whose capture is off.
      captureMark = undefined;
    },
    isNetworkCaptureStarted: () => captureStarted,
    isNetworkCaptureStopped: () => captureStopped,
    networkCaptureMark: () => captureMark,
    isNetworkCaptureStopUnconfirmed: () => liveChannel()?.stopUnconfirmed === true,
    takeCaptureGap: () => {
      const gap = captureGap;
      captureGap = false;
      return gap;
    },
    networkRecords: () => records,
    observeRelaunch: (observer) => {
      relaunchObservers.add(observer);
      return () => relaunchObservers.delete(observer);
    },
  };

  return {
    api,
    dispose: () => {
      disposed = true;
      relaunchObservers.clear();
      macosCaptures.delete(capture);
      // The records go with the service: a call that still holds it lists none.
      records.clear();
      // A launch in flight finishes its checks on its channel first. A closed
      // channel takes the network capture off with it.
      if (!launching) closeChannel();
    },
  };
}

export const macosAppBlueprint: ServiceBlueprint<MacosAppApi, string> = {
  namespace: MACOS_APP_NAMESPACE,
  getURN(deviceId: string) {
    return `${MACOS_APP_NAMESPACE}:${deviceId}`;
  },
  async factory(_deps, deviceId) {
    const bundleId = parseMacosAppBundleId(deviceId);
    if (!bundleId) {
      throw macosFailure(
        `'${deviceId}' is not a Mac app device id (macos-app-<bundle id>).`,
        FAILURE_CODES.MACOS_APP_BUNDLE_INVALID,
        "macos_app_factory",
        "validation"
      );
    }
    const { api, dispose } = createMacosAppApi(bundleId);
    return {
      api: withMacosDesktopFallback(api),
      // Closes argent's end of the channel only. The app keeps running, and the
      // next resolve reconnects through the listening socket.
      dispose: async () => dispose(),
      events: new TypedEventEmitter<ServiceEvents>(),
    };
  },
};
