import { spawn, ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import {
  TypedEventEmitter,
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  subprocessFailureMetadata,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceInstance,
  type ServiceEvents,
  type FailureSignal,
} from "@argent/registry";
import { helperManifest } from "@argent/native-devtools-android";
import { adbForward, runAdb } from "../utils/adb";
import { resolveAndroidBinary } from "../utils/android-binary";
import { ensureAndroidDevtoolsInstalled } from "../utils/android-helper-install";
import { apksimDevtoolsInstance, isApksim, isApksimDeviceChanged } from "../utils/apksim";
import {
  connectAndroidDevtoolsClient,
  type AndroidDevtoolsClient,
  type AndroidDevtoolsRequestOptions,
} from "../utils/android-devtools-client";

export const ANDROID_DEVTOOLS_NAMESPACE = "AndroidDevtools";

type AndroidDevtoolsFactoryOptions = Record<string, unknown> & { device: DeviceInfo };

/**
 * The helper exits after {@link HELPER_IDLE_RELEASE_MS} without a call, and
 * resolving does not reset that timer: call the api right after
 * `resolveService`, with no other await between.
 */
export function androidDevtoolsRef(device: DeviceInfo): {
  urn: string;
  options: AndroidDevtoolsFactoryOptions;
} {
  return {
    urn: `${ANDROID_DEVTOOLS_NAMESPACE}:${device.id}`,
    options: { device },
  };
}

export interface GetHierarchyOptions extends AndroidDevtoolsRequestOptions {
  waitForIdleMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  /**
   * Drop the helper's accessibility-node cache before capturing — cached reads
   * can serve stale text. Defaults to the cheaper cached read.
   */
  clearCache?: boolean;
  /**
   * Also write the data that tells what gets a tap: each window's touch area
   * (`window-region`, API 30+), each view's `drawing-order`, and the `size` of
   * a view with empty bounds (helper 0.6.0; an older helper ignores it). Only
   * the e2e runner's read asks for it.
   */
  hitData?: boolean;
}

interface HierarchyResult {
  xml: string;
  captureMode: string;
  windowCount: number;
  nodeCount: number;
  truncated: boolean;
  elapsedMs: number;
  /**
   * 2: nodes carry hint, editable, visible-to-user and heading, roots window-type.
   * 3: nodes an ancestor cuts carry unclipped-size. Absent before 2.
   */
  treeVersion?: number;
  /** The device's API level; hint needs 26, heading 28. Sent with `treeVersion` 2. */
  sdkInt?: number;
}

/** The `setText` RPC's answer. Never carries text: only whether it matched. */
export interface SetTextResult {
  /** False when no editable node that takes ACTION_SET_TEXT holds input focus. */
  focused: boolean;
  /** ACTION_SET_TEXT returned true. Absent for a check. */
  performed?: boolean;
  /** The node now holds the requested text (a password: as many characters). */
  verified: boolean;
  password?: boolean;
  /** The text has a line break and the node holds one line. Nothing was changed. */
  singleLine?: boolean;
  /** The helper did not answer in time: the field may have changed. */
  timedOut?: boolean;
}

export interface AndroidDevtoolsApi {
  isReady(): boolean;
  getHierarchy(options?: GetHierarchyOptions): Promise<HierarchyResult>;
  getScreenSize(
    opts?: AndroidDevtoolsRequestOptions
  ): Promise<{ width: number; height: number; rotation: number }>;
  ping(): Promise<{ ok: boolean; idleMs: number; protocol: string }>;
  /**
   * Set the input-focused node's text ("" clears it) with ACTION_SET_TEXT,
   * then read it back; with `check`, only read it back. Fails when the
   * installed helper predates the RPC.
   */
  setText(text: string, options?: { check?: boolean }): Promise<SetTextResult>;
}

const READY_TIMEOUT_MS = 30_000;
/** How long `close` gets to follow `exit` before the exit alone is the verdict. */
const EXIT_GRACE_MS = 200;
/** How long `am instrument` gets to exit once `shutdown` is answered; it takes about 0.1 s. */
const HELPER_EXIT_TIMEOUT_MS = 3_000;
/** How long dispose waits for `am force-stop`; it takes about 0.2 s. */
const DISPOSE_FORCE_STOP_WAIT_MS = 2_000;
/**
 * How long the helper may go unused before it exits, ahead of the helper's own
 * 5-minute idle exit. Android allows one UiAutomation connection per device, so
 * while the helper runs, `uiautomator dump`, instrumented tests, and other
 * UiAutomation clients on the device fail. Well above the usual gap between an
 * agent's tool calls, so a session rarely pays the restart.
 */
export const HELPER_IDLE_RELEASE_MS = 180_000;
const HELPER_PORT_MARKER = /^INSTRUMENTATION_STATUS:\s*port=(\d+)/;
const ADB_FORWARD_PORT_MARKER = /^(\d+)\s*$/;

/**
 * `am instrument` reports why it refused on STDOUT — the `Error=` line of its
 * status block — and writes nothing to stderr but a stack, so a report built
 * from the stderr tail alone says `code=1` and nothing else. The status code
 * beside it is always -1 and names nothing.
 */
const HELPER_STATUS_MARKER = /^INSTRUMENTATION_STATUS:\s*Error=/;
const HELPER_STATUS_MAX_CHARS = 400;

type HelperSpawnFault = "instrumentation-missing" | "unknown";

/**
 * Whether the device says the helper package is not installed. Every `am
 * instrument` failure exits 1, so the status text is the only thing separating
 * "reinstall the helper" from a fault reinstalling cannot fix.
 */
export function classifyHelperSpawnFault(text: string): HelperSpawnFault {
  return /Unable to find instrumentation (?:info|target package)/i.test(text)
    ? "instrumentation-missing"
    : "unknown";
}

/** Carries the fault from {@link spawnHelper} to the repair path. */
class HelperSpawnError extends FailureError {
  readonly fault: HelperSpawnFault;

  constructor(message: string, signal: FailureSignal, fault: HelperSpawnFault) {
    super(message, signal);
    this.name = "HelperSpawnError";
    this.fault = fault;
  }
}

interface SpawnedHelper {
  proc: ChildProcess;
  devicePort: number;
  localPort: number;
}

async function spawnHelper(serial: string): Promise<SpawnedHelper> {
  const manifest = helperManifest();
  const adbPath = await resolveAndroidBinary("adb");
  if (!adbPath) {
    throw new FailureError(
      "`adb` not found on PATH or under `$ANDROID_HOME/platform-tools` while spawning the argent android helper.",
      {
        error_code: FAILURE_CODES.ANDROID_DEVTOOLS_ADB_NOT_FOUND,
        failure_stage: "android_devtools_spawn_helper",
        failure_area: "tool_server",
        error_kind: "dependency_missing",
      }
    );
  }

  const proc = spawn(
    adbPath,
    ["-s", serial, "shell", "am", "instrument", "-w", manifest.instrumentationRunner],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  );

  return new Promise<SpawnedHelper>((resolve, reject) => {
    let devicePort: number | null = null;
    let localPort: number | null = null;
    let settled = false;
    let stderrBuf = "";
    let statusBuf = "";
    let exitGrace: NodeJS.Timeout | undefined;

    const settle = (fn: () => void, cleanup?: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitGrace);
      // Closing the reader flushes what it has already read, so a verdict built
      // from `statusBuf` sees every line the pipe delivered.
      rl?.close();
      cleanup?.();
      fn();
    };

    proc.on("error", (err) => {
      settle(() =>
        reject(
          new FailureError(
            "android-devtools helper process error.",
            {
              error_code: FAILURE_CODES.ANDROID_DEVTOOLS_HELPER_PROCESS_ERROR,
              failure_stage: "android_devtools_helper_process",
              failure_area: "tool_server",
              error_kind: "subprocess",
              ...subprocessFailureMetadata(err, "android_devtools"),
            },
            { cause: err }
          )
        )
      );
    });

    const rl = proc.stdout ? readline.createInterface({ input: proc.stdout }) : null;
    rl?.on("line", async (rawLine: string) => {
      const line = rawLine.trim();
      // Keep the first lines, not the last: the reason leads the status block
      // and the exception stack that follows would push it out of the cap.
      if (statusBuf.length < HELPER_STATUS_MAX_CHARS && HELPER_STATUS_MARKER.test(line)) {
        statusBuf = (statusBuf ? `${statusBuf} ${line}` : line).slice(0, HELPER_STATUS_MAX_CHARS);
      }
      const portMatch = HELPER_PORT_MARKER.exec(line);
      if (!portMatch || devicePort !== null) return;
      devicePort = parseInt(portMatch[1]!, 10);

      // `tcp:0` makes adb pick a free local port and print it on stdout.
      try {
        const printed = await adbForward(serial, 0, devicePort, { timeoutMs: 5_000 });
        const lpMatch = ADB_FORWARD_PORT_MARKER.exec(printed);
        if (!lpMatch) {
          throw new FailureError(`adb forward returned unexpected output: ${printed}`, {
            error_code: FAILURE_CODES.ANDROID_DEVTOOLS_ADB_FORWARD_UNEXPECTED,
            failure_stage: "android_devtools_adb_forward",
            failure_area: "tool_server",
            error_kind: "subprocess",
          });
        }
        localPort = parseInt(lpMatch[1]!, 10);
        settle(() => resolve({ proc, devicePort: devicePort!, localPort: localPort! }));
      } catch (err) {
        settle(
          () => reject(err instanceof Error ? err : new Error(String(err))),
          () => proc.kill()
        );
      }
    });

    proc.stderr?.on("data", (data: Buffer) => {
      stderrBuf += data.toString("utf-8");
      if (stderrBuf.length > 4 * 1024) stderrBuf = stderrBuf.slice(-4 * 1024);
    });

    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;

    const rejectExited = () => {
      // The device's own reason where there is one; the exit status only where
      // there is not, since `code=1` is what every refusal exits with.
      const detail = statusBuf
        ? statusBuf
        : stderrBuf.trim()
          ? `code=${exitCode} signal=${exitSignal}. stderr=${stderrBuf.trim().slice(0, 200)}`
          : `code=${exitCode} signal=${exitSignal}`;
      reject(
        new HelperSpawnError(
          `am instrument exited before becoming ready: ${detail}`,
          {
            error_code: FAILURE_CODES.ANDROID_DEVTOOLS_HELPER_EXITED_BEFORE_READY,
            failure_stage: "android_devtools_helper_ready",
            failure_area: "tool_server",
            error_kind: "subprocess",
            failure_command: "android_devtools",
            ...(typeof exitCode === "number" ? { failure_exit_code: exitCode } : {}),
            ...(exitSignal === "SIGABRT" ||
            exitSignal === "SIGHUP" ||
            exitSignal === "SIGINT" ||
            exitSignal === "SIGKILL" ||
            exitSignal === "SIGQUIT" ||
            exitSignal === "SIGTERM"
              ? { failure_signal: exitSignal }
              : {}),
          },
          classifyHelperSpawnFault(statusBuf)
        )
      );
    };

    proc.on("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      // `close` is the verdict to wait for — it means the pipes drained, so the
      // status block naming the reason has reached the reader, which `exit`
      // alone does not promise. But the adb server adb forks on first use can
      // inherit stdout and hold it open after the child is gone, and then
      // `close` never arrives: without this grace that run would wait out the
      // ready timeout and reject as a timeout, which the repair path cannot
      // classify and would never repair.
      exitGrace = setTimeout(() => settle(rejectExited), EXIT_GRACE_MS);
    });

    proc.on("close", () => settle(rejectExited));

    const timer = setTimeout(() => {
      settle(
        () =>
          reject(
            new FailureError("Timed out waiting for android-devtools helper to become ready", {
              error_code: FAILURE_CODES.ANDROID_DEVTOOLS_HELPER_READY_TIMEOUT,
              failure_stage: "android_devtools_helper_ready",
              failure_area: "tool_server",
              error_kind: "timeout",
              failure_command: "android_devtools",
              failure_signal: "SIGTERM",
            })
          ),
        () => proc.kill()
      );
    }, READY_TIMEOUT_MS);
  });
}

async function installHelper(serial: string, options: { force?: boolean }): Promise<void> {
  try {
    await ensureAndroidDevtoolsInstalled(serial, options);
  } catch (err) {
    const cause = err instanceof Error ? err : new Error(String(err));
    // runAdb prefixes the whole argv — including the bundled APK's absolute
    // path — so capping the raw message cuts the `Failure [INSTALL_FAILED_…]`
    // code off the end. Drop the prefix first; the cap is for a device that
    // answers with more than adb's usual one line.
    const reason = cause.message
      .replace(/^.*? failed: /s, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    throw new FailureError(
      `the argent android helper is not installed on ${serial} and could not be installed: ${reason}`,
      {
        error_code: FAILURE_CODES.ANDROID_DEVTOOLS_HELPER_INSTALL_FAILED,
        failure_stage: "android_devtools_helper_install",
        failure_area: "tool_server",
        error_kind: "subprocess",
        failure_command: "adb",
      },
      { cause }
    );
  }
}

/**
 * Install the helper, start it, and — when the device answers that the
 * instrumentation is not there — reinstall it once and start it again.
 *
 * The install probe cannot see that case coming: it accepts any build at or
 * above the manifest's versionCode, so a wiped or snapshot-restored emulator
 * and a foreign APK with the same or a higher versionCode both read as
 * installed. `am instrument` is what finds out, and by then only a forced
 * reinstall helps.
 *
 * Only that fault is repaired. A missing `adb`, a ready timeout or an
 * unexpected `adb forward` reply are all reported as they were.
 */
async function spawnHelperWithRepair(serial: string): Promise<SpawnedHelper> {
  await installHelper(serial, {});
  try {
    return await spawnHelper(serial);
  } catch (err) {
    if (!(err instanceof HelperSpawnError) || err.fault !== "instrumentation-missing") throw err;

    await installHelper(serial, { force: true });
    try {
      return await spawnHelper(serial);
    } catch (repairErr) {
      if (!(repairErr instanceof HelperSpawnError)) throw repairErr;
      throw new FailureError(
        `the argent android helper could not start on ${serial} even after reinstalling it: ${repairErr.message}`,
        {
          error_code: FAILURE_CODES.ANDROID_DEVTOOLS_HELPER_REPAIR_FAILED,
          failure_stage: "android_devtools_helper_repair",
          failure_area: "tool_server",
          error_kind: "subprocess",
          failure_command: "android_devtools",
        },
        { cause: repairErr }
      );
    }
  }
}

async function removeAdbForward(serial: string, localPort: number): Promise<void> {
  try {
    await runAdb(["-s", serial, "forward", "--remove", `tcp:${localPort}`], { timeoutMs: 5_000 });
  } catch {
    /* best-effort */
  }
}

export const androidDevtoolsBlueprint: ServiceBlueprint<AndroidDevtoolsApi, DeviceInfo> = {
  namespace: ANDROID_DEVTOOLS_NAMESPACE,

  getURN(device: DeviceInfo) {
    return `${ANDROID_DEVTOOLS_NAMESPACE}:${device.id}`;
  },

  recoverable: isApksimDeviceChanged,

  async factory(_deps, _payload, options) {
    const opts = options as unknown as AndroidDevtoolsFactoryOptions | undefined;
    if (!opts?.device) {
      throw new FailureError(
        `${ANDROID_DEVTOOLS_NAMESPACE}.factory requires a resolved DeviceInfo via options.device. ` +
          `Use androidDevtoolsRef(device) when registering the service ref, or pass { device } when calling resolveService directly.`,
        {
          error_code: FAILURE_CODES.ANDROID_DEVTOOLS_FACTORY_OPTIONS_MISSING,
          failure_stage: "android_devtools_factory_options",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }

    const { device } = opts;
    if (device.platform !== "android") {
      throw new FailureError(
        `${ANDROID_DEVTOOLS_NAMESPACE} is Android-only. The target '${device.id}' classifies as iOS — use the iOS describe path instead.`,
        {
          error_code: FAILURE_CODES.ANDROID_DEVTOOLS_WRONG_PLATFORM,
          failure_stage: "android_devtools_factory_options",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }
    if (typeof device.id !== "string" || device.id.length === 0) {
      throw new FailureError(
        `${ANDROID_DEVTOOLS_NAMESPACE}.factory requires a non-empty device.id; got ${JSON.stringify(device.id)}.`,
        {
          error_code: FAILURE_CODES.ANDROID_DEVTOOLS_DEVICE_ID_INVALID,
          failure_stage: "android_devtools_factory_options",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }

    const serial = device.id;
    if (await isApksim(serial)) return apksimDevtoolsInstance(serial);
    const events = new TypedEventEmitter<ServiceEvents>();

    const spawned = await spawnHelperWithRepair(serial);
    let ready = false;
    let disposed = false;
    let procExited = false;
    spawned.proc.once("exit", () => {
      procExited = true;
    });

    // Each connection gets a generation; only the active one may report its
    // close, so a socket the blueprint replaced or opened for `shutdown`
    // never tears the service down.
    let generation = 0;
    let activeGeneration = 0;
    // The helper drops a connection after 60 s without a request but keeps
    // listening, and `am instrument` stays alive: the next request reconnects
    // to the same forward instead of tearing down a working helper.
    let socketLost = false;
    let clientClosed = false;
    let reconnecting: Promise<AndroidDevtoolsClient> | null = null;

    const onClientClosed = (gen: number, err?: Error) => {
      if (gen !== activeGeneration) return;
      clientClosed = true;
      if (disposed) return;
      if (
        !procExited &&
        getFailureSignal(err)?.error_code === FAILURE_CODES.ANDROID_DEVTOOLS_SOCKET_CLOSED
      ) {
        socketLost = true;
        return;
      }
      events.emit("terminated", err);
    };

    const openClient = async (): Promise<{ client: AndroidDevtoolsClient; gen: number }> => {
      const gen = ++generation;
      const opened = await connectAndroidDevtoolsClient(spawned.localPort, (err) =>
        onClientClosed(gen, err)
      );
      return { client: opened, gen };
    };

    let client: AndroidDevtoolsClient;
    try {
      const opened = await openClient();
      client = opened.client;
      activeGeneration = opened.gen;
    } catch (err) {
      try {
        spawned.proc.kill();
      } catch {
        /* ignore */
      }
      await removeAdbForward(serial, spawned.localPort);
      throw err;
    }

    // A connected socket doesn't prove the helper answers; ping is the gate.
    try {
      await client.request("ping");
      ready = true;
    } catch (err) {
      client.close();
      try {
        spawned.proc.kill();
      } catch {
        /* ignore */
      }
      await removeAdbForward(serial, spawned.localPort);
      throw err;
    }

    spawned.proc.on("exit", (code, signal) => {
      if (!disposed) {
        events.emit(
          "terminated",
          new FailureError(`android-devtools helper exited (code=${code} signal=${signal})`, {
            error_code: FAILURE_CODES.ANDROID_DEVTOOLS_HELPER_TERMINATED,
            failure_stage: "android_devtools_helper_lifecycle",
            failure_area: "tool_server",
            error_kind: "subprocess",
            failure_command: "android_devtools",
            ...(typeof code === "number" ? { failure_exit_code: code } : {}),
            ...(signal === "SIGABRT" ||
            signal === "SIGHUP" ||
            signal === "SIGINT" ||
            signal === "SIGKILL" ||
            signal === "SIGQUIT" ||
            signal === "SIGTERM"
              ? { failure_signal: signal }
              : {}),
          })
        );
      }
    });
    spawned.proc.on("error", (err) => {
      if (!disposed) events.emit("terminated", err);
    });

    // Killing `adb shell am instrument` on the host does not stop a helper
    // that has stopped answering; `am force-stop` does, and `am instrument`
    // exits with it. Once per instance.
    let forceStopping: Promise<void> | undefined;
    const forceStopHelper = (): Promise<void> =>
      (forceStopping ??= runAdb(
        ["-s", serial, "shell", "am", "force-stop", helperManifest().packageName],
        { timeoutMs: 5_000 }
      ).then(
        () => undefined,
        () => undefined
      ));

    // One attempt per lost socket. The forward accepts a connection even when
    // nothing listens behind it and closes it at once, so only an answered
    // ping proves the helper is still there; anything else tears down.
    const reconnect = async (): Promise<AndroidDevtoolsClient> => {
      let opened: { client: AndroidDevtoolsClient; gen: number } | undefined;
      try {
        opened = await openClient();
        await opened.client.request("ping");
      } catch (err) {
        opened?.client.close();
        if (!disposed) {
          events.emit("terminated", err instanceof Error ? err : undefined);
          // The forward connected and the ping went unanswered: the helper is
          // there, holding UiAutomation, as on a request timeout below (#1880).
          if (getFailureSignal(err)?.error_code === FAILURE_CODES.ANDROID_DEVTOOLS_RPC_TIMEOUT) {
            await forceStopHelper();
          }
        }
        throw err;
      }
      if (disposed) {
        opened.client.close();
        throw new FailureError("AndroidDevtools client closed", {
          error_code: FAILURE_CODES.ANDROID_DEVTOOLS_RPC_CLIENT_CLOSED,
          failure_stage: "android_devtools_rpc_reconnect",
          failure_area: "tool_server",
          error_kind: "subprocess",
        });
      }
      client = opened.client;
      activeGeneration = opened.gen;
      socketLost = false;
      clientClosed = false;
      return client;
    };

    const waitForHelperExit = (timeoutMs: number) =>
      new Promise<void>((resolve) => {
        if (procExited) return resolve();
        const timer = setTimeout(resolve, timeoutMs);
        spawned.proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });

    /** The live client, reconnecting first when the helper closed the socket. */
    const connected = async (): Promise<AndroidDevtoolsClient> => {
      if (!socketLost || disposed || procExited) return client;
      reconnecting ??= reconnect().finally(() => {
        reconnecting = null;
      });
      return reconnecting;
    };

    const send = async <T>(
      current: AndroidDevtoolsClient,
      method: string,
      params?: Record<string, unknown>,
      options?: AndroidDevtoolsRequestOptions
    ): Promise<T> => {
      try {
        return await current.request<T>(method, params, options);
      } catch (err) {
        // The helper answers `ping` with UiAutomation unregistered (#1442) and
        // then fails every read. Before reconnecting, the 60 s close was what
        // replaced it; now this does.
        if (
          !disposed &&
          getFailureSignal(err)?.error_code === FAILURE_CODES.ANDROID_DEVTOOLS_RPC_ERROR &&
          err instanceof Error &&
          err.message.includes("UiAutomation not connected")
        ) {
          events.emit("terminated", err);
        }
        // A helper that stops answering stays alive and keeps the device's only
        // UiAutomation registration, so the caller's `uiautomator dump` fallback
        // is killed with "already registered" and this helper is reused on every
        // later call (#1880). Stop it before the error reaches the fallback.
        // `setText` is left alone: its timeout means the text may have landed.
        if (
          !disposed &&
          method !== "setText" &&
          getFailureSignal(err)?.error_code === FAILURE_CODES.ANDROID_DEVTOOLS_RPC_TIMEOUT
        ) {
          events.emit("terminated", err instanceof Error ? err : undefined);
          await forceStopHelper();
        }
        throw err;
      }
    };

    let idleTimer: NodeJS.Timeout | undefined;
    const armIdleRelease = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => events.emit("terminated"), HELPER_IDLE_RELEASE_MS);
      idleTimer.unref();
    };
    const tracked = <T>(call: () => Promise<T>): Promise<T> => {
      clearTimeout(idleTimer);
      return call().finally(() => {
        if (!disposed) armIdleRelease();
      });
    };
    armIdleRelease();

    const request = <T>(
      method: string,
      params?: Record<string, unknown>,
      options?: AndroidDevtoolsRequestOptions
    ): Promise<T> => tracked(async () => send<T>(await connected(), method, params, options));

    const sendSetText = async (
      text: string,
      setOpts: { check?: boolean }
    ): Promise<SetTextResult> => {
      // Outside the `try`: a reconnect that times out never sent the text,
      // so it must not be reported below as a fill that may have landed.
      const current = await connected();
      let result: Partial<SetTextResult>;
      try {
        result = await send<Partial<SetTextResult>>(current, "setText", {
          text,
          ...(setOpts.check ? { check: true } : {}),
        });
      } catch (err) {
        // A helper older than 3 answers the dispatcher's own rejection.
        if (err instanceof Error && err.message.includes("Unknown method: setText")) {
          throw new FailureError("The devtools helper predates `setText`; update argent", {
            error_code: FAILURE_CODES.ANDROID_DEVTOOLS_RPC_ERROR,
            failure_stage: "android_devtools_set_text",
            failure_area: "tool_server",
            error_kind: "unknown",
          });
        }
        // The RPC or the helper's worker ran out of time; the action may
        // still have landed.
        if (
          getFailureSignal(err)?.error_code === FAILURE_CODES.ANDROID_DEVTOOLS_RPC_TIMEOUT ||
          (err instanceof Error && err.message.includes("Helper worker timed out"))
        ) {
          return { focused: true, verified: false, timedOut: true };
        }
        throw err;
      }
      return {
        focused: result.focused === true,
        verified: result.verified === true,
        ...(typeof result.performed === "boolean" ? { performed: result.performed } : {}),
        ...(typeof result.password === "boolean" ? { password: result.password } : {}),
        ...(result.singleLine === true ? { singleLine: true } : {}),
      };
    };

    const api: AndroidDevtoolsApi = {
      isReady: () => ready && !disposed,
      getHierarchy(getOpts: GetHierarchyOptions = {}) {
        return request<HierarchyResult>(
          "getHierarchy",
          {
            waitForIdleMs: getOpts.waitForIdleMs ?? 500,
            maxDepth: getOpts.maxDepth ?? 128,
            maxNodes: getOpts.maxNodes ?? 5000,
            clearCache: getOpts.clearCache ?? false,
            hitData: getOpts.hitData ?? false,
          },
          { overlap: getOpts.overlap }
        );
      },
      getScreenSize(sizeOpts: AndroidDevtoolsRequestOptions = {}) {
        return request<{ width: number; height: number; rotation: number }>(
          "getScreenSize",
          undefined,
          sizeOpts
        );
      },
      ping() {
        return request<{ ok: boolean; idleMs: number; protocol: string }>("ping");
      },
      setText(text: string, setOpts: { check?: boolean } = {}) {
        return tracked(() => sendSetText(text, setOpts));
      },
    };

    const instance: ServiceInstance<AndroidDevtoolsApi> = {
      api,
      dispose: async () => {
        disposed = true;
        ready = false;
        clearTimeout(idleTimer);
        // Ask the helper to exit on its own and let `am instrument` follow it.
        // The helper finishes 50 ms after it replies, and once `am` is gone
        // that `finish()` crashes on the dead UiAutomation connection, so
        // killing adb on the reply crashes the helper, and killing it without
        // a reply orphans it, so a helper that does not reply is force-stopped.
        let opening: Promise<{ client: AndroidDevtoolsClient }> | undefined;
        let acknowledged = false;
        if (!procExited) {
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              (async () => {
                // A socket the helper closed leaves its listener and the
                // forward in place, so a fresh one still reaches it.
                let target = client;
                if (clientClosed) {
                  opening = openClient();
                  target = (await opening).client;
                }
                await target.request("shutdown");
              })(),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("shutdown timeout")), 1_000);
              }),
            ]);
            acknowledged = true;
          } catch {
            /* fall through to force-kill */
          } finally {
            clearTimeout(timer);
          }
        }
        if (acknowledged) await waitForHelperExit(HELPER_EXIT_TIMEOUT_MS);
        else if (!procExited) {
          // Bounded: on a hung adb transport the command runs out its own 5 s,
          // and the launcher's SIGKILL follows 6 s after it asks for a stop.
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            forceStopHelper(),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, DISPOSE_FORCE_STOP_WAIT_MS);
            }),
          ]);
          clearTimeout(timer);
        }
        void opening?.then(
          (opened) => opened.client.close(),
          () => undefined
        );
        client.close();
        if (!procExited) {
          try {
            spawned.proc.kill();
          } catch {
            /* ignore */
          }
        }
        await removeAdbForward(serial, spawned.localPort);
      },
      events,
    };

    return instance;
  },
};
