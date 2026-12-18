import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import { ensureCdpReachable } from "../../blueprints/chromium-cdp";
import { chromiumIdFromPort } from "../../utils/device-info";
import { trackChromiumPort, untrackChromiumPort } from "../../utils/chromium-discovery";
import { electronGuiChildEnv } from "../../utils/electron-env";
import { isLoopbackPortAnswering, pickFreePort } from "../../utils/free-port";
import { scheduleGroupSigkill, signalGroup } from "../../utils/process-kill";

// An Electron app boots as a Chromium/CDP runtime, so the device id, platform
// and tool surface are the generic `chromium` ones; only the launcher here is
// Electron-specific.
export interface ElectronBootResult {
  platform: "chromium";
  id: string;
  port: number;
  pid: number;
  appPath: string;
  booted: true;
}

interface BootElectronOptions {
  appPath: string;
  port?: number;
  extraArgs?: string[];
  /** Defaults to 30s. */
  readyTimeoutMs?: number;
  /** Names the launcher in failure messages and telemetry. Defaults to "electron". */
  kind?: LauncherKind;
  /** Aborting it fails the boot and kills the process it spawned. */
  signal?: AbortSignal;
  /**
   * Runs once the process is gone, or never started. Only fires while this
   * tool-server is alive.
   */
  onProcessGone?: () => void;
  /**
   * Runs on the ready process while its port is still claimed; a throw fails
   * the boot, and the hook stops the process itself.
   */
  confirm?: (result: ElectronBootResult) => Promise<void>;
}

type LauncherKind = "electron" | "browser";
const LABELS: Record<LauncherKind, string> = { electron: "Electron", browser: "Browser" };

const DEFAULT_READY_TIMEOUT_MS = 30_000;

/** How long an exited child's stderr may take to deliver the lines naming the cause. */
const STDERR_DRAIN_MS = 250;
const STDERR_TAIL_LINES = 3;
const STDERR_TAIL_CHARS = 2000;

export function abortedBootError(label: string): Error {
  const err = new Error(`${label} boot was cancelled.`);
  err.name = "AbortError";
  return err;
}

/**
 * How long a successful readiness probe must hold before boot reports success.
 * An instance that loses Electron's single-instance lock opens its CDP listener
 * during startup and only then quits, so without the hold boot could name an
 * already-dead instance. Every successful boot pays this latency.
 */
const BOOT_CONFIRM_WINDOW_MS = 300;

/**
 * Resolve the Electron binary for `appPath`: a `.app` bundle yields its
 * Contents/MacOS executable, a directory its local `node_modules/.bin/electron`
 * (else PATH `electron`), and a file is assumed to be the executable itself.
 * Returned `args` precede the `--remote-debugging-port` flag.
 */
function resolveLauncher(appPath: string): { command: string; args: string[] } {
  const abs = path.resolve(appPath);
  if (!fs.existsSync(abs)) {
    throw new FailureError(`Electron boot: path does not exist: ${abs}`, {
      error_code: FAILURE_CODES.CHROMIUM_ELECTRON_APP_PATH_INVALID,
      failure_stage: "electron_app_path_missing",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
  const stat = fs.statSync(abs);
  if (stat.isDirectory()) {
    if (abs.endsWith(".app")) {
      const macOsDir = path.join(abs, "Contents", "MacOS");
      if (!fs.existsSync(macOsDir)) {
        throw new FailureError(
          `Electron boot: ${abs} is a .app bundle but has no Contents/MacOS. ` +
            `Pass the inner binary directly, or use the project directory of an unpackaged app.`,
          {
            error_code: FAILURE_CODES.CHROMIUM_ELECTRON_APP_PATH_INVALID,
            failure_stage: "electron_app_bundle_invalid",
            failure_area: "tool_server",
            error_kind: "validation",
          }
        );
      }
      const entries = fs.readdirSync(macOsDir).filter((name) => !name.startsWith("."));
      if (entries.length === 0) {
        throw new FailureError(`Electron boot: ${macOsDir} is empty.`, {
          error_code: FAILURE_CODES.CHROMIUM_ELECTRON_APP_PATH_INVALID,
          failure_stage: "electron_app_bundle_empty",
          failure_area: "tool_server",
          error_kind: "validation",
        });
      }
      const bundleName = path.basename(abs, ".app");
      const exec = entries.find((n) => n === bundleName) ?? entries[0]!;
      return { command: path.join(macOsDir, exec), args: [] };
    }
    const localBin = path.join(abs, "node_modules", ".bin", "electron");
    if (fs.existsSync(localBin)) {
      return { command: localBin, args: [abs] };
    }
    return { command: "electron", args: [abs] };
  }
  // A file — assume it's executable.
  return { command: abs, args: [] };
}

async function waitForCdpReady(
  port: number,
  deadlineMs: number,
  kind: LauncherKind,
  stop: AbortSignal
): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      await ensureCdpReachable(port);
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (stop.aborted) return;
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new FailureError(
    `${LABELS[kind]} CDP never became reachable on port ${port} within ${deadlineMs}ms. ${detail}`,
    {
      error_code: FAILURE_CODES.CHROMIUM_ELECTRON_CDP_TIMEOUT,
      failure_stage: `${kind}_cdp_ready`,
      failure_area: "tool_server",
      error_kind: "timeout",
    },
    { cause: lastErr instanceof Error ? lastErr : undefined }
  );
}

/**
 * The switch name each of `args` sets, or undefined for an argument. Chromium
 * trims each one and takes `--` and `-` as switch prefixes, and on Windows `/`
 * too, case-insensitively. A bare `-` (or `/`) is an argument, and so is
 * everything after a bare `--`, which itself is neither (its name is "").
 */
export function chromiumSwitchNames(
  args: string[],
  platform: NodeJS.Platform = process.platform
): (string | undefined)[] {
  const win = platform === "win32";
  let terminated = false;
  return args.map((arg) => {
    const trimmed = arg.trim();
    if (terminated || trimmed === "-" || (win && trimmed === "/")) return undefined;
    terminated = trimmed === "--";
    const key = (win ? /^(?:--|-|\/)([^=]*)/ : /^(?:--|-)([^=]*)/).exec(trimmed)?.[1];
    return win ? key?.toLowerCase() : key;
  });
}

/**
 * Drop user-supplied --remote-debugging-port: Chromium honours the last
 * occurrence, so an override would leave Electron listening somewhere other
 * than the port we tracked and reported to the caller.
 */
function sanitizeExtraArgs(extra: string[]): string[] {
  const names = chromiumSwitchNames(extra);
  return extra.filter((a, i) => {
    if (names[i] === "remote-debugging-port") {
      process.stderr.write(
        `[electron-boot] dropping user-supplied "${a}" — Argent manages the CDP port.\n`
      );
      return false;
    }
    return true;
  });
}

// signalGroup (imported above) is what makes group signalling meaningful here:
// detached spawn makes the child its own group leader, so descendants that
// survive a leader-only SIGTERM (an app trapping it in `before-quit`, helpers
// outliving a wedged browser) are still reachable through the pgid.

function killChildEscalating(child: ChildProcess): void {
  // SIGTERM through the handle lets Electron run its quit sequence and take its
  // helpers down with it; a group SIGTERM would hit every helper directly and
  // defeat that, so it is sent only once the handle is dead and child.kill
  // reaches nothing. SIGKILL after 2s catches processes stuck in shutdown.
  try {
    child.kill("SIGTERM");
  } catch {
    /* already gone */
  }
  if (child.pid !== undefined && (child.exitCode !== null || child.signalCode !== null)) {
    signalGroup(child.pid, "SIGTERM");
  }
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
    // Group liveness, not the leader's exit status, decides this escalation:
    // the leader routinely exits while a helper lives on. Probe-then-kill
    // leaves the same recycled-pgid window the raw-pid fallback documents.
    if (child.pid !== undefined && signalGroup(child.pid, 0)) {
      signalGroup(child.pid, "SIGKILL");
    }
  }, 2000).unref();
}

/**
 * ChildProcess handles for the Electron apps this tool-server booted, keyed by
 * CDP port. Killing through a handle lets {@link killChildEscalating} check
 * exit status, so its delayed SIGKILL can never land on a recycled pid (the
 * group sweep still relies on a liveness probe). Entries are dropped when the
 * child exits or a kill consumes them; holding a handle does not re-ref the
 * unref'd child.
 */
const liveChildren = new Map<number, ChildProcess>();

/**
 * Terminate a Chromium/Electron app this tool-server booted on `port`, via the
 * retained handle ({@link liveChildren}) when there is one, else best-effort
 * group signalling on the raw pid. An already-exited process is a no-op.
 *
 * `pid` must be a detached-spawn group leader: every signal here targets the
 * whole group led by it ({@link signalGroup}), so a pid learned some other way
 * (a CDP-reported browser pid, say) names a group the caller never spawned.
 */
export function killChromiumByPort(port: number, pid?: number): void {
  const child = liveChildren.get(port);
  if (child) {
    liveChildren.delete(port);
    killChildEscalating(child);
    return;
  }
  if (pid !== undefined) killChromiumByPidFallback(pid);
}

/** How long to wait for a killed instance to actually exit. */
const EXIT_WAIT_TIMEOUT_MS = 5000;
const EXIT_POLL_MS = 50;

/**
 * Terminate the instance on `port` and wait until the process is actually gone.
 * {@link killChromiumByPort} only delivers the signal, so an immediate reboot
 * of the same app would race the dying process's single-instance lock and the
 * replacement would quit on startup, never opening CDP. Best-effort: returns
 * after `timeoutMs` regardless. `pid` carries {@link killChromiumByPort}'s
 * group-leader requirement.
 */
export async function killChromiumByPortAndWait(
  port: number,
  pid?: number,
  timeoutMs = EXIT_WAIT_TIMEOUT_MS
): Promise<void> {
  const child = liveChildren.get(port);
  const alive = child && child.exitCode === null && child.signalCode === null;
  // Attached before the kill so an exit between the two can't be missed.
  const exited = alive ? new Promise<void>((resolve) => child.once("exit", () => resolve())) : null;

  killChromiumByPort(port, pid);

  if (exited) return Promise.race([exited, sleepUnref(timeoutMs)]);
  if (!child && pid !== undefined) {
    // No handle to await (the child exited and was evicted, or an earlier
    // tool-server booted it), so poll. The probe targets the group, not the
    // leader: the single-instance lock this wait guards is held by the browser
    // process, which can outlive the leader.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!signalGroup(pid, 0)) return;
      await sleepUnref(EXIT_POLL_MS);
    }
  }
}

/**
 * Terminate the instance `booted` names, untrack its port, and wait until it is
 * gone. Does nothing once that instance has exited, since another boot may have
 * taken its port since.
 */
export async function stopBootedAndWait(booted: ElectronBootResult): Promise<void> {
  if (liveChildren.get(booted.port)?.pid !== booted.pid) return;
  // Before the wait: a boot taking the port meanwhile tracks it again.
  untrackChromiumPort(booted.port);
  await killChromiumByPortAndWait(booted.port);
}

/** Delay that never holds the event loop open. */
function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * Raw-pid fallback: group SIGTERM, then group SIGKILL after a grace period.
 * Group signalling is safe because every producer ({@link bootElectronApp})
 * spawns detached, so pgid=pid names the app's own group, and necessary
 * because helpers routinely outlive the leader. The SIGKILL is gated on a
 * liveness re-probe, leaving the recycled-pgid window inherent to any raw-pid
 * signal.
 */
function killChromiumByPidFallback(pid: number): void {
  if (!signalGroup(pid, "SIGTERM")) return; // group already empty, nothing to escalate
  scheduleGroupSigkill(pid, 2000, { gateOnGroupLiveness: true });
}

/**
 * Chromium throttles an unfocused or occluded window: mouse-input acks stall
 * for seconds each on hit-testing, wheel scrolls hang, and
 * `document.visibilityState` flips to "hidden". These switches disable the
 * timer throttling and renderer backgrounding behind that.
 *
 * They do not reach minimization: a window carrying all three still reads
 * "hidden" and still costs ~5s per Input.dispatchMouseEvent once minimized
 * (measured on Electron 42 and Chrome 152). primePageSession's focus emulation
 * does cover that, but only while a CDP session is attached, and sessions are
 * created lazily and die with the tool-server (which idle-exits while the app
 * lives on) — hence flags as well, applied unconditionally to apps we spawn.
 */
const ANTI_THROTTLING_ARGS = [
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

function portInUseError(message: string, kind: LauncherKind): FailureError {
  return new FailureError(message, {
    error_code: FAILURE_CODES.CHROMIUM_ELECTRON_PORT_IN_USE,
    failure_stage: `${kind}_port_in_use`,
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

/** Ports with a boot in progress, whose child may not have bound yet. */
const bootingPorts = new Set<number>();

const PORT_PICK_ATTEMPTS = 3;

/** The killed children of failed boots, which may hold their port until they are gone. */
const dyingChildren = new Map<number, ChildProcess>();

/**
 * Whether something answers on loopback `port` once a failed boot's child there
 * has exited; until then it may still bind the port.
 */
async function portHeld(port: number, label: string, signal?: AbortSignal): Promise<boolean> {
  const dying = dyingChildren.get(port);
  dyingChildren.delete(port);
  const deadline = Date.now() + EXIT_WAIT_TIMEOUT_MS;
  while (dying?.exitCode === null && dying.signalCode === null && Date.now() < deadline) {
    if (signal?.aborted) {
      dyingChildren.set(port, dying);
      throw abortedBootError(label);
    }
    await sleepUnref(EXIT_POLL_MS);
  }
  return isLoopbackPortAnswering(port);
}

/** A port another boot claimed, or a failed boot's dying child, reads free until a child binds it. */
async function claimFreePort(kind: LauncherKind): Promise<number> {
  for (let attempt = 0; attempt < PORT_PICK_ATTEMPTS; attempt++) {
    const port = await pickFreePort();
    if (!bootingPorts.has(port) && !dyingChildren.has(port)) {
      bootingPorts.add(port);
      return port;
    }
  }
  throw portInUseError(
    `${LABELS[kind]} boot: every free port picked was held by another boot still starting or stopping. Retry.`,
    kind
  );
}

/**
 * Refuses a caller-chosen port that is taken: the new instance cannot bind it
 * yet keeps running, and readiness would accept the existing listener, so boot
 * would report a device that is really the other process.
 */
export async function bootElectronApp(options: BootElectronOptions): Promise<ElectronBootResult> {
  const kind = options.kind ?? "electron";
  let port: number;
  try {
    if (options.port === undefined) {
      port = await claimFreePort(kind);
    } else {
      port = options.port;
      if (bootingPorts.has(port)) {
        throw portInUseError(
          `${LABELS[kind]} boot: another boot on port ${port} is still starting; if it ` +
            `succeeds, it is chromium-cdp-${port}. Omit \`electronPort\` to get a free port.`,
          kind
        );
      }
      bootingPorts.add(port);
    }
  } catch (err) {
    options.onProcessGone?.();
    throw err;
  }
  try {
    const result = await bootOnce(options, kind, port);
    await options.confirm?.(result);
    // After confirm: a session claiming the instance during it would fail the caller's claim.
    trackChromiumPort(port);
    return result;
  } finally {
    bootingPorts.delete(port);
  }
}

async function bootOnce(
  options: BootElectronOptions,
  kind: LauncherKind,
  port: number
): Promise<ElectronBootResult> {
  const label = LABELS[kind];
  const { signal } = options;
  let launcher: { command: string; args: string[] };
  try {
    if (options.port !== undefined && (await portHeld(port, label, signal))) {
      throw portInUseError(
        `${label} boot: port ${port} is already in use on 127.0.0.1. If an app or ` +
          `browser with remote debugging holds it, drive that one as ` +
          `chromium-cdp-${port}; otherwise omit \`electronPort\` to get a free port.`,
        kind
      );
    }
    launcher = resolveLauncher(options.appPath);
    if (signal?.aborted) throw abortedBootError(label);
  } catch (err) {
    options.onProcessGone?.();
    throw err;
  }
  const extra = sanitizeExtraArgs(options.extraArgs ?? []);

  const args = [
    ...launcher.args,
    `--remote-debugging-port=${port}`,
    ...ANTI_THROTTLING_ARGS,
    ...extra,
  ];

  let child: ChildProcess;
  try {
    child = spawn(launcher.command, args, {
      detached: true,
      // stdout is discarded, not piped: nothing reads it, and an unread pipe
      // blocks the child's writes once the OS buffer fills. The
      // ELECTRON_ENABLE_LOGGING below is what keeps it writing.
      stdio: ["ignore", "ignore", "pipe"],
      // Strip ELECTRON_RUN_AS_NODE (see electronGuiChildEnv): inherited from an
      // Electron-based MCP host it would boot the binary in Node mode with no
      // CDP endpoint, failing boot-device instead of bringing the app up.
      env: electronGuiChildEnv({ ELECTRON_ENABLE_LOGGING: "1" }),
    });
  } catch (err) {
    options.onProcessGone?.();
    throw new FailureError(
      `${label} boot: failed to spawn ${launcher.command}: ${err instanceof Error ? err.message : String(err)}`,
      {
        error_code: FAILURE_CODES.CHROMIUM_ELECTRON_SPAWN_FAILED,
        failure_stage: `${kind}_spawn`,
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata(err, kind),
      },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }

  // Attach `error` before checking pid: spawn() returns synchronously but
  // ENOENT / EACCES / EAGAIN arrive as a deferred `error` event, and an
  // unhandled one crashes the whole tool-server (e.g. boot-device with
  // `electronAppPath` on a host without electron on PATH). Fold it into a
  // rejection so the caller sees the errno.
  const onSpawnError = (err: NodeJS.ErrnoException, reject: (e: Error) => void) => {
    const codeSuffix = err.code ? ` (${err.code})` : "";
    const installHint =
      launcher.command === "electron" && err.code === "ENOENT"
        ? ` Make sure 'electron' is installed (npm i electron in the app dir, or globally) and on PATH.`
        : "";
    reject(
      new FailureError(
        `${label} boot: failed to launch ${launcher.command}${codeSuffix}: ${err.message}.${installHint}`,
        {
          error_code: FAILURE_CODES.CHROMIUM_ELECTRON_SPAWN_FAILED,
          failure_stage: `${kind}_spawn_error`,
          failure_area: "tool_server",
          error_kind: "subprocess",
          ...subprocessFailureMetadata(err, kind),
        },
        { cause: err }
      )
    );
  };
  let spawnErrorReject: ((e: Error) => void) | null = null;
  const spawnError = new Promise<never>((_resolve, reject) => {
    spawnErrorReject = reject;
  });
  const spawnErrorListener = (err: NodeJS.ErrnoException) => {
    if (spawnErrorReject) onSpawnError(err, spawnErrorReject);
  };
  child.once("error", spawnErrorListener);

  if (!child.pid) {
    options.onProcessGone?.();
    // Node leaves pid unset exactly when it queues the spawn error for the next
    // tick; the timer only guards against a runtime that breaks that contract.
    return Promise.race([
      spawnError,
      sleepUnref(1000).then((): never => {
        throw new FailureError(
          `${label} boot: spawn returned without a pid (binary: ${launcher.command}).`,
          {
            error_code: FAILURE_CODES.CHROMIUM_ELECTRON_SPAWN_FAILED,
            failure_stage: `${kind}_spawn_no_pid`,
            failure_area: "tool_server",
            error_kind: "subprocess",
            failure_command: kind,
          }
        );
      }),
    ]);
  }

  // Forward stderr to the tool-server log; its tail also goes into an early-exit failure.
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(`[chromium-cdp-${port}] ${chunk}`);
    stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS);
  });
  child.unref();
  if (options.onProcessGone) child.once("exit", options.onProcessGone);

  // Race the readiness probe against the child's exit so a startup crash
  // reports "exited with code N" instead of a generic 30s readiness timeout.
  //
  // Both onExit and spawnErrorListener MUST be detached once this resolves,
  // success or failure: the child is detached + unref'd and outlives this
  // function, so a later natural exit (user closes the window) would reject the
  // orphan `earlyExit` promise and crash the tool-server.
  let earlyExitReject: ((e: Error) => void) | null = null;
  const earlyExit = new Promise<never>((_resolve, reject) => {
    earlyExitReject = reject;
  });
  // Set from a listener, so typed to keep TS from narrowing it to null at the catch.
  let exitStatus = null as { code: number | null; signal: NodeJS.Signals | null } | null;
  const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
    if (!earlyExitReject) return;
    exitStatus = { code, signal: exitSignal };
    earlyExitReject(new Error("exited before CDP was ready"));
  };
  child.once("exit", onExit);

  let abortReject: ((e: Error) => void) | null = null;
  const aborted = new Promise<never>((_resolve, reject) => {
    abortReject = reject;
  });
  const onAbort = () => abortReject?.(abortedBootError(label));
  signal?.addEventListener("abort", onAbort, { once: true });

  const detachBootListeners = () => {
    child.removeListener("error", spawnErrorListener);
    child.removeListener("exit", onExit);
    signal?.removeEventListener("abort", onAbort);
    spawnErrorReject = null;
    earlyExitReject = null;
    abortReject = null;
  };

  const readyPoll = new AbortController();
  try {
    await Promise.race([
      waitForCdpReady(
        port,
        options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
        kind,
        readyPoll.signal
      ),
      earlyExit,
      spawnError,
      aborted,
    ]);
    // Winning the race does not prove the app is staying up — see
    // BOOT_CONFIRM_WINDOW_MS. Confirm with the boot listeners still attached so
    // a landed or in-flight exit rejects and the catch below treats it as an
    // early exit; on a clean window detachBootListeners() nulls earlyExit's
    // reject before anything can fire it.
    await Promise.race([earlyExit, aborted, sleepUnref(BOOT_CONFIRM_WINDOW_MS)]);
  } catch (err) {
    // CDP didn't come up — terminate the orphan so we don't leak a process.
    //
    // INVARIANT: detachBootListeners() MUST be the first statement here, with
    // no awaits before it, or the boot-time listeners keep firing during
    // cleanup and reject the orphan promises.
    detachBootListeners();
    readyPoll.abort();
    killChildEscalating(child);
    if (child.exitCode === null && child.signalCode === null) {
      dyingChildren.set(port, child);
      child.once("exit", () => {
        if (dyingChildren.get(port) === child) dyingChildren.delete(port);
      });
    }
    if (!exitStatus) throw err;
    // 'exit' can fire before the last stderr chunk arrives.
    const stderr = child.stderr;
    if (stderr && !stderr.readableEnded) {
      await new Promise<void>((resolve) => {
        stderr.once("end", resolve);
        void sleepUnref(STDERR_DRAIN_MS).then(resolve);
      });
    }
    const { code, signal: exitSignal } = exitStatus;
    const tail = stderrTail
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-STDERR_TAIL_LINES)
      .join("\n");
    throw new FailureError(
      `${label} boot: child process exited with ` +
        `${exitSignal ? `signal ${exitSignal}` : `code ${code ?? "?"}`} before CDP was ready.` +
        (tail ? ` Its stderr ended with:\n${tail}` : ""),
      {
        error_code: FAILURE_CODES.CHROMIUM_ELECTRON_EXITED_BEFORE_READY,
        failure_stage: `${kind}_early_exit`,
        failure_area: "tool_server",
        error_kind: "subprocess",
        ...subprocessFailureMetadata({ code, signal: exitSignal }, kind),
      }
    );
  }
  // Detach the boot-time listeners: the child is intentionally long-lived, and
  // any later exit / error belongs to whoever manages the session next.
  detachBootListeners();

  // Retain the handle so teardown (killChromiumByPort) can kill via the
  // ChildProcess instead of a recyclable raw pid — see liveChildren. This
  // listener only clears the map entry, so a natural exit long after boot stays
  // inert; the identity check keeps a stale child's exit from evicting a newer
  // boot that reused the same fixed port.
  liveChildren.set(port, child);
  child.once("exit", () => {
    if (liveChildren.get(port) === child) liveChildren.delete(port);
  });

  return {
    platform: "chromium",
    id: chromiumIdFromPort(port),
    port,
    pid: child.pid,
    appPath: path.resolve(options.appPath),
    booted: true,
  };
}
