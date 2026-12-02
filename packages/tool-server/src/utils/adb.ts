import { isForeignCloudAndroidSerial } from "./cloud-android/config";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { parse as parseIni } from "ini";
import {
  FAILURE_CODES,
  FailureError,
  getFailureSignal,
  subprocessFailureMetadata,
  type FailureSignal,
} from "@argent/registry";
import { resolveAndroidBinary } from "./android-binary";
import { formatSubprocessFailure } from "./subprocess-error";
import { assertExternalCapabilitySync, externalNativeId } from "./external-devices";

const execFileAsync = promisify(execFile);

// Tools declaring `requires: ["adb"]` / `["emulator"]` preflight via
// `ensureDep`, which surfaces a 424 with the install hint. These throws are a
// safety net for direct callers that skipped that preflight, not the primary
// user-facing diagnostic.
async function resolveAdbOrThrow(): Promise<string> {
  const path = await resolveAndroidBinary("adb");
  if (!path) {
    throw new FailureError(
      "`adb` not found on PATH or under `$ANDROID_HOME/platform-tools`. " +
        "Install Android SDK Platform Tools or set `$ANDROID_HOME` to your SDK root.",
      {
        error_code: FAILURE_CODES.ANDROID_ADB_NOT_FOUND,
        failure_stage: "android_adb_resolve_binary",
        failure_area: "tool_server",
        error_kind: "dependency_missing",
      }
    );
  }
  return path;
}

export async function resolveEmulatorOrThrow(): Promise<string> {
  const path = await resolveAndroidBinary("emulator");
  if (!path) {
    throw new FailureError(
      "`emulator` not found on PATH or under `$ANDROID_HOME/emulator`. " +
        "Install the Android Emulator package or set `$ANDROID_HOME` to your SDK root.",
      {
        error_code: FAILURE_CODES.ANDROID_EMULATOR_NOT_FOUND,
        failure_stage: "android_emulator_resolve_binary",
        failure_area: "tool_server",
        error_kind: "dependency_missing",
      }
    );
  }
  return path;
}

// `emulator -help` output is stable for a given binary, so the verdict is
// memoized for the process lifetime.
const emulatorFlagSupportCache = new Map<string, boolean>();

/**
 * Whether the resolved `emulator` binary lists `flag` in its `-help` output.
 *
 * Some launch flags are undocumented in the release notes and present on only
 * a subset of builds (e.g. `-crash-report-mode`, which 36.1.9.0 does not list),
 * so the binary's own `-help` listing is the only reliable signal. Passing an
 * unrecognized flag makes the emulator abort before boot, so callers must gate
 * on this before adding such a flag to the launch args.
 *
 * Best-effort: returns false if the binary cannot be resolved or `-help` cannot
 * be run, and never throws. Any killed `-help` run — whatever it managed to
 * capture before dying — counts as a failed probe rather than a verdict, as
 * does an empty capture from any other failure; both are reported to stderr
 * and not memoized, so the next call retries instead of inheriting the verdict
 * for the process lifetime.
 */
export async function emulatorSupportsFlag(
  flag: string,
  options: { timeoutMs?: number } = {}
): Promise<boolean> {
  let emulatorPath: string;
  try {
    emulatorPath = await resolveEmulatorOrThrow();
  } catch {
    return false;
  }

  const cacheKey = `${emulatorPath}|${flag}`;
  const cached = emulatorFlagSupportCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let output: string;
  let failure: string | null = null;
  try {
    const { stdout, stderr } = await execFileAsync(emulatorPath, ["-help"], {
      timeout: options.timeoutMs ?? 10_000,
      // Same hazard runAdb guards against: a SIGTERM-immune child (emulator
      // wedged in Qt/graphics init) leaves execFile unsettled forever, and
      // this await has no deadline of its own.
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    output = stdout + stderr;
  } catch (err) {
    // `emulator -help` exits non-zero on some builds; the listing is still
    // attached to the error. Inspect whatever was captured before giving up.
    const e = err as { stdout?: string; stderr?: string; killed?: boolean };
    // A killed run (timeout) may have captured only part of the listing; the
    // flag could sit in the untransmitted remainder, so that is no verdict.
    output = e.killed ? "" : (e.stdout ?? "") + (e.stderr ?? "");
    failure = err instanceof Error ? err.message : String(err);
  }
  if (output === "") {
    // The probe learned nothing complete (timeout under load, transient spawn
    // failure, silent exit), so leave the verdict uncached: the next boot
    // retries instead of pinning a permanent verdict.
    process.stderr.write(
      `[argent] \`${emulatorPath} -help\` produced no complete listing ` +
        (failure ? `(${failure})` : "but exited successfully") +
        `; assuming "${flag}" unsupported for this boot and retrying on the next one\n`
    );
    return false;
  }

  const supported = output.includes(flag);
  emulatorFlagSupportCache.set(cacheKey, supported);
  return supported;
}

interface AdbRunResult {
  stdout: string;
  stderr: string;
}

// execFile's default kill signal is SIGTERM, which an `adb` client blocked on a
// hung daemon can ignore, leaving callers waiting past their deadline. Killing
// only the direct child is enough — and correct: an `adb <command>` invocation
// is a single process talking to the shared, deliberately long-lived `adb
// server`, which a process-group kill would take down with it.
const ADB_KILL_SIGNAL = "SIGKILL" as const;

function describeAdbFailure(args: string[], err: unknown): Error {
  // killed/signal means the timeout SIGKILL rather than an adb-reported failure.
  const e = err as { signal?: string | null; killed?: boolean };
  const signal: FailureSignal = {
    error_code: FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
    failure_stage: "android_adb_command",
    failure_area: "tool_server",
    error_kind: e.killed || e.signal ? "timeout" : "subprocess",
    ...subprocessFailureMetadata(err, "adb"),
  };
  return new FailureError(formatSubprocessFailure("adb", args, err), signal);
}

/**
 * Substitute an external provider's real adb serial wherever Argent's `ext:`
 * device id appears in an adb argv.
 *
 * Mapping the whole argv covers every `-s <serial>` call site at once, rather
 * than threading a device-aware helper through dozens of functions. It is safe
 * because only a device id can carry the prefix.
 *
 * This is also the gate for the `adb` capability. The real serial is only
 * revealed when the provider granted it, which covers every adb call site at
 * once.
 *
 * {@linkcode runAdb} applies it, so anything routed through there is covered.
 * It is exported for the callers that cannot: a long-running `adb` whose
 * stdin and stdout are the protocol has to spawn for itself, and must map its
 * own argv or hand `adb` an `ext:` id it has never heard of.
 */
export function adbArgv(args: string[]): string[] {
  return args.map((argument) => {
    /**
     * Unconditional, because a provider's emulator is reachable under the raw
     * serial `adb devices` reports as well as under our `ext:` id and the grant
     * covers the device either way. The check costs one failed `readdir` when
     * no provider is registered, which is every install that has none.
     */
    assertExternalCapabilitySync("adb", argument, "adb");

    const id = externalNativeId(argument);
    if (isForeignCloudAndroidSerial(id)) throw new Error("Device not found.");
    return id;
  });
}

/**
 * With `ADB_TRACE` set, adb writes its own trace to stderr, and that trace
 * repeats the command, so a caller judging the command by its stderr would
 * match its own arguments.
 */
function envWithoutAdbTrace(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ADB_TRACE;
  return env;
}

/**
 * Run `adb` directly. Callers that target a single device must pass `-s <serial>`
 * themselves via `args` — `runAdb` does not inject it, so a serial-less call
 * will hit whichever device `ANDROID_SERIAL` / the default heuristic picks.
 *
 * On non-zero exit or timeout, throws with adb's own stderr (or stdout) in the
 * message.
 */
export async function runAdb(
  args: string[],
  options: { timeoutMs?: number } = {}
): Promise<AdbRunResult> {
  const adbPath = await resolveAdbOrThrow();
  /**
   * Report the argv that actually ran: an error quoting the `ext:` id rather
   * than the serial adb saw would not be copy-pasteable.
   */
  const argv = adbArgv(args);

  try {
    const { stdout, stderr } = await execFileAsync(adbPath, argv, {
      timeout: options.timeoutMs ?? 30_000,
      killSignal: ADB_KILL_SIGNAL,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf-8",
      env: envWithoutAdbTrace(),
      windowsHide: true,
    });
    return { stdout, stderr };
  } catch (err) {
    throw describeAdbFailure(argv, err);
  }
}

/**
 * Run `adb` returning raw stdout bytes, for payloads utf-8 decoding would
 * corrupt.
 */
async function runAdbBinary(args: string[], options: { timeoutMs?: number } = {}): Promise<Buffer> {
  const adbPath = await resolveAdbOrThrow();
  const argv = adbArgv(args);

  try {
    const { stdout } = await execFileAsync(adbPath, argv, {
      timeout: options.timeoutMs ?? 30_000,
      killSignal: ADB_KILL_SIGNAL,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "buffer",
      windowsHide: true,
    });
    return stdout as unknown as Buffer;
  } catch (err) {
    throw describeAdbFailure(argv, err);
  }
}

/**
 * `adb disconnect` for an Argent Cloud emulator whose tool-server is gone. The
 * ownership guard in {@linkcode adbArgv} hides that serial from every
 * tool-server, so only this cleanup may name it.
 */
export async function disconnectOrphanedCloudSerial(serial: string): Promise<void> {
  const adbPath = await resolveAdbOrThrow();
  await execFileAsync(adbPath, ["disconnect", serial], {
    timeout: 5_000,
    killSignal: ADB_KILL_SIGNAL,
    encoding: "utf-8",
    env: envWithoutAdbTrace(),
  });
}

/**
 * POSIX single-quote escape for a value interpolated into an `adb shell`
 * command string: the device re-parses that string through its own /bin/sh, so
 * an unquoted bundleId/activity like `x; rm -rf /` would execute on the device.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** `adb -s <serial> shell <shellCommand>` with the shell command passed as a single argv entry. */
export async function adbShell(
  serial: string,
  shellCommand: string,
  options: { timeoutMs?: number } = {}
): Promise<string> {
  const { stdout } = await runAdb(["-s", serial, "shell", shellCommand], options);
  return stdout;
}

/**
 * {@linkcode adbShell} with `input` written to the device command's stdin, for
 * data that must stay out of every argv: the host's and the device's process
 * lists show the command line, and so does the error a failure throws.
 */
export async function adbShellInput(
  serial: string,
  shellCommand: string,
  input: string,
  options: { timeoutMs?: number } = {}
): Promise<string> {
  const adbPath = await resolveAdbOrThrow();
  const argv = adbArgv(["-s", serial, "shell", shellCommand]);
  return new Promise((resolve, reject) => {
    const child = execFile(
      adbPath,
      argv,
      {
        timeout: options.timeoutMs ?? 30_000,
        killSignal: ADB_KILL_SIGNAL,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf-8",
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(describeAdbFailure(argv, Object.assign(err, { stdout, stderr })));
          return;
        }
        resolve(stdout);
      }
    );
    // A stdin that broke early surfaces through the exit callback instead.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** `adb -s <serial> exec-out <shellCommand>` — preserves stdout bytes for binary payloads. */
export async function adbExecOutBinary(
  serial: string,
  shellCommand: string,
  options: { timeoutMs?: number } = {}
): Promise<Buffer> {
  return runAdbBinary(["-s", serial, "exec-out", shellCommand], options);
}

/**
 * With `hostPort` 0 adb picks a free host port and prints it, and that output
 * is what this returns; it is empty otherwise. `devicePort` is a TCP port, or
 * a `{ localabstract }` socket name.
 */
export async function adbForward(
  serial: string,
  hostPort: number,
  devicePort: number | { localabstract: string },
  options: { timeoutMs?: number } = {}
): Promise<string> {
  const device =
    typeof devicePort === "number"
      ? `tcp:${devicePort}`
      : `localabstract:${devicePort.localabstract}`;
  const { stdout } = await runAdb(["-s", serial, "forward", `tcp:${hostPort}`, device], options);
  return stdout.trim();
}

/**
 * With `noRebind`, a device port that already has a reverse fails with
 * "cannot rebind existing socket" instead of being taken over. A port a device
 * process listens on fails with "cannot bind listener" either way.
 */
export async function adbReverse(
  serial: string,
  devicePort: number,
  hostPort: number,
  options: { timeoutMs?: number; noRebind?: boolean } = {}
): Promise<void> {
  await runAdb(
    [
      "-s",
      serial,
      "reverse",
      ...(options.noRebind ? ["--no-rebind"] : []),
      `tcp:${devicePort}`,
      `tcp:${hostPort}`,
    ],
    { timeoutMs: options.timeoutMs }
  );
}

export async function removeAdbReverse(serial: string, devicePort: number): Promise<void> {
  try {
    await runAdb(["-s", serial, "reverse", "--remove", `tcp:${devicePort}`], {
      timeoutMs: 5_000,
    });
  } catch {
    /* best-effort */
  }
}

export interface AndroidDevice {
  serial: string;
  state: string;
  isEmulator: boolean;
  model: string | null;
  avdName: string | null;
  sdkLevel: number | null;
  /**
   * "tv" for an Android TV (leanback) target, "mobile" otherwise. Populated
   * only for devices in the "device" state, and only when the caller opts in;
   * undefined when unknown.
   */
  runtimeKind?: "mobile" | "tv";
}

// States `adb devices` actually emits. Any other second token — garbage, or a
// malformed line the `*` banner filter misses — must not become a phantom
// device in downstream loops.
const ADB_DEVICE_STATES = new Set([
  "device",
  "offline",
  "unauthorized",
  "authorizing",
  "connecting",
  "no",
  "recovery",
  "sideload",
  "bootloader",
  "host",
  "rescue",
]);

/**
 * Parse the tab-separated output of `adb devices` (or `adb devices -l`).
 * Unauthorized and offline entries are kept so the caller can surface them —
 * filter by `state === "device"` for ready-to-use devices. The `* daemon …`
 * banner adb prints on the same stream when it had to spawn its background
 * server is skipped.
 */
export function parseAdbDevices(stdout: string): Array<{ serial: string; state: string }> {
  const devices: Array<{ serial: string; state: string }> = [];
  const lines = stdout.split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    // Format: "<serial>\t<state>" optionally followed by key:value pairs
    const match = line.match(/^(\S+)\s+(\S+)/);
    if (!match) continue;
    const state = match[2]!;
    if (!ADB_DEVICE_STATES.has(state)) continue;
    if (!isForeignCloudAndroidSerial(match[1]!)) devices.push({ serial: match[1]!, state });
  }
  return devices;
}

/**
 * Emulator *console* port for an adb serial, or `null`. `emulator-5554`→5554;
 * loopback `127.0.0.1:5555`→5554 (adb port = console+1). Loopback-only, so a
 * wireless physical device (`192.168.x.x:5555`) is never taken for an emulator/VVD.
 */
export function consolePortFromAdbSerial(serial: string): number | null {
  const emu = serial.match(/^emulator-(\d+)$/);
  if (emu) return parseInt(emu[1]!, 10);
  const tcp = serial.match(/^(?:127\.0\.0\.1|localhost|::1):(\d+)$/);
  if (tcp) return parseInt(tcp[1]!, 10) - 1;
  return null;
}

// Bound for the `adb devices` shell-out on the `alwaysLoad` `list-devices` hot
// path; callers opt in by passing it as `devicesTimeoutMs`. `adb devices` only
// queries the local daemon (~1-2s when it has to autostart it), so 6s here plus
// the ~5s enrichment keeps the Android branch under list-devices'
// BRANCH_DEADLINE_MS (25s) — past which the backstop substitutes `[]` and drops
// every Android device. A daemon hang past 6s degrades to the same `[]`, just
// sooner and with adb's own error logged.
//
// Deliberately not the default: boot-device's before/after device snapshots keep
// runAdb's 30s, because a snapshot truncated to `[]` there could misidentify an
// already-connected emulator as newly booted.
export const ADB_DEVICES_TIMEOUT_MS = 6_000;

/**
 * Serial + state only: one `adb devices` shell-out, no per-device getprops.
 * `devicesTimeoutMs` bounds that call; omit it to inherit runAdb's 30s default
 * (see ADB_DEVICES_TIMEOUT_MS).
 */
async function listAndroidSerials(
  options: { devicesTimeoutMs?: number } = {}
): Promise<Array<{ serial: string; state: string }>> {
  const { stdout } = await runAdb(["devices"], { timeoutMs: options.devicesTimeoutMs });
  return parseAdbDevices(stdout);
}

// Short timeout for the enrichment getprops: runAdb's 30s default would let a
// single mid-attach device eat a boot-loop stage budget, and 5s is plenty for a
// getprop on any responsive device.
//
// Exported so list-devices' BRANCH_DEADLINE_MS accounting can include it: every
// device and every per-device getprop runs concurrently, so the enrichment caps
// at one ENRICH_TIMEOUT_MS rather than a multiple of it.
export const ENRICH_TIMEOUT_MS = 5_000;

/** One enrichment shell read, bounded by ENRICH_TIMEOUT_MS; "" when it fails or times out. */
function readEnrichment(serial: string, shellCommand: string): Promise<string> {
  return adbShell(serial, shellCommand, { timeoutMs: ENRICH_TIMEOUT_MS }).catch(() => "");
}

/**
 * Resolve the AVD name of a running emulator. The property moved from
 * `ro.kernel.qemu.avd_name` to `ro.boot.qemu.avd_name` on newer emulator
 * images; prefer the modern name, fall back to the legacy one.
 *
 * The two getprops run concurrently so a wedged emulator costs one
 * ENRICH_TIMEOUT_MS here, not two.
 */
async function readAvdName(serial: string): Promise<string | null> {
  return (await readAvd(serial)).name;
}

/**
 * {@linkcode readAvdName} plus whether the device answered either getprop, so
 * a null name from a device without the avd props can be told apart from one
 * that didn't answer.
 */
async function readAvd(serial: string): Promise<{ name: string | null; answered: boolean }> {
  const read = (prop: string) =>
    adbShell(serial, `getprop ${prop}`, { timeoutMs: ENRICH_TIMEOUT_MS }).then(
      (value) => value.trim(),
      () => null
    );
  const [modern, legacy] = await Promise.all([
    read("ro.boot.qemu.avd_name"),
    read("ro.kernel.qemu.avd_name"),
  ]);
  return { name: modern || legacy || null, answered: modern !== null || legacy !== null };
}

export type EmulatorConsoleAvdName =
  | { status: "ok"; avdName: string }
  // Nothing listens on the console port: qemu has exited (adb may still list the
  // serial for up to a second), so the port is free for the next emulator.
  | { status: "unreachable" }
  // Timed out or answered something else: alive but not responding (frozen,
  // shutting down), or an unexpected console.
  | { status: "unknown" };

/**
 * Ask an emulator's console for its AVD name (`adb -s <serial> emu avd name`).
 *
 * Unlike getprop, the console answers within milliseconds from the moment the
 * serial is listed, while adb still reports it `offline`, and it tells a serial
 * nothing is behind any more ("Connection refused") apart from one that is alive
 * but not answering. `adb emu` connects to the console port straight from the
 * serial, so it works whether or not the adb server still lists the device.
 */
export async function readEmulatorConsoleAvdName(
  serial: string,
  options: { timeoutMs?: number } = {}
): Promise<EmulatorConsoleAvdName> {
  try {
    const { stdout } = await runAdb(["-s", serial, "emu", "avd", "name"], {
      timeoutMs: options.timeoutMs ?? 2_000,
    });
    // "<name>\nOK\n" on success; "KO: …" when the console rejects the command.
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const name = lines.find((line) => line !== "OK" && !line.startsWith("KO"));
    if (name && lines.includes("OK")) return { status: "ok", avdName: name };
    return { status: "unknown" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/Connection refused/i.test(message)) return { status: "unreachable" };
    return { status: "unknown" };
  }
}

/**
 * Detect whether an Android target is a TV (leanback) device — TV AVDs share the
 * `emulator-NNNN` serial shape with phones, so only a device capability can tell
 * them apart.
 *
 * `pm list features` is authoritative: `android.software.leanback` /
 * `android.hardware.type.television` are what
 * `PackageManager.hasSystemFeature(FEATURE_LEANBACK)` checks, and both are
 * present on every Android TV / Google TV image. `ro.build.characteristics` is
 * only a fallback for images where the feature list is unavailable — the Google
 * ATV *emulator* reports `characteristics=emulator` with no `tv` token, so a
 * characteristics-only check misclassifies every TV AVD as a phone.
 *
 * An empty feature list returns undefined rather than "mobile", so a
 * still-booting TV re-probes instead of being pinned to "mobile".
 */
async function readRuntimeKind(serial: string): Promise<"mobile" | "tv" | undefined> {
  // Both run concurrently so a device that answers neither costs one
  // ENRICH_TIMEOUT_MS, not two.
  const [features, characteristics] = await Promise.all([
    readEnrichment(serial, "pm list features"),
    readEnrichment(serial, "getprop ro.build.characteristics"),
  ]);
  if (/feature:android\.(software\.leanback|hardware\.type\.television)\b/.test(features)) {
    return "tv";
  }

  // A populated, non-leanback feature list is determinate: don't let a stray
  // characteristics token override it.
  if (features.trim()) return "mobile";

  // Empty feature list (mid-boot / timeout / image without `pm`): fall back to
  // the characteristics token, correct on most physical TV hardware.
  const isTv = characteristics
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .includes("tv");
  if (isTv) return "tv";

  // A missing `tv` token proves nothing (the ATV emulator reports `emulator`),
  // so stay indeterminate rather than caching "mobile".
  return undefined;
}

// Form factor is fixed for the life of a boot, so memoize it to keep the hot
// describe/navigate path off the `pm list features` round-trip. Keyed by serial
// AND avdName because an `emulator-NNNN` serial is a positional console slot the
// next emulator reclaims: a different AVD on the same slot forces a re-probe
// instead of inheriting the prior occupant's verdict.
const androidRuntimeKindCache = new Map<
  string,
  { avdName: string | null; kind: "mobile" | "tv" }
>();

/** Test-only: clear the runtime-kind memo so cases don't leak verdicts across serials. */
export function __resetAndroidRuntimeKindCacheForTesting(): void {
  androidRuntimeKindCache.clear();
}

/**
 * Probe (or return the cached) runtime kind for a serial, keyed by its current
 * avdName so a reclaimed emulator slot can't inherit the prior AVD's verdict.
 * Indeterminate probes are not cached. Used by `getAndroidRuntimeKind`.
 */
async function resolveRuntimeKindCached(
  serial: string,
  avdName: string | null
): Promise<"mobile" | "tv" | undefined> {
  const cached = androidRuntimeKindCache.get(serial);
  if (cached && cached.avdName === avdName) return cached.kind;
  const kind = await readRuntimeKind(serial);
  if (kind === undefined) return undefined;
  androidRuntimeKindCache.set(serial, { avdName, kind });
  return kind;
}

/**
 * `listAndroidDevices` variant of {@linkcode resolveRuntimeKindCached}, sharing
 * its cache. On a cache miss the probe starts without waiting for the avd read,
 * so a wedged device costs one ENRICH_TIMEOUT_MS for the whole enrichment. A
 * cached emulator that doesn't answer the avd read gets undefined instead of a
 * re-probe: it may be a new occupant of a reused slot, and a fresh probe would
 * cost a second window on a device that isn't answering. A new occupant that
 * does answer re-probes when its avd name differs from the cached one.
 */
async function resolveRuntimeKindAlongside(
  serial: string,
  avdPromise: Promise<{ name: string | null; answered: boolean }>
): Promise<"mobile" | "tv" | undefined> {
  const cached = androidRuntimeKindCache.get(serial);
  const probe = cached ? undefined : readRuntimeKind(serial);
  const avd = await avdPromise;
  if (cached && !avd.answered && consolePortFromAdbSerial(serial) !== null) return undefined;
  if (cached && cached.avdName === avd.name) return cached.kind;
  const kind = await (probe ?? readRuntimeKind(serial));
  if (kind === undefined) return undefined;
  androidRuntimeKindCache.set(serial, { avdName: avd.name, kind });
  return kind;
}

/**
 * Runtime kind ("mobile" | "tv") of an Android serial, or undefined when the
 * device isn't currently listed in the "device" state (so a TV-only tool can
 * surface a clear error rather than driving an offline target) or its form
 * factor can't yet be determined.
 *
 * `resolveDevice` classifies by serial shape alone and tags every Android target
 * `platform: "android"`; code paths that must branch on Android TV call this for
 * the real form factor. Parallels `getSimulatorRuntimeKind` on the iOS side.
 *
 * Readiness goes through the cheap `adb devices` listing rather than the full
 * `listAndroidDevices` enrichment. The avdName getprop is read only for
 * `emulator-NNNN` serials, where it detects a reused console slot; a physical
 * serial is never reclaimed and has no qemu avd_name. `devicesTimeoutMs` bounds
 * that listing, as in `listAndroidSerials`.
 */
export async function getAndroidRuntimeKind(
  serial: string,
  options: { devicesTimeoutMs?: number } = {}
): Promise<"mobile" | "tv" | undefined> {
  const serials = await listAndroidSerials(options);
  const ready = serials.find((d) => d.serial === serial && d.state === "device");
  if (!ready) {
    // Gone / offline: drop any cached verdict so a future occupant of this
    // reused slot starts from a clean re-probe.
    androidRuntimeKindCache.delete(serial);
    return undefined;
  }
  const avdName = serial.startsWith("emulator-") ? await readAvdName(serial) : null;
  return resolveRuntimeKindCached(serial, avdName);
}

/** True when the given Android serial is an Android TV (leanback) target. */
export async function isAndroidTv(
  serial: string,
  options: { devicesTimeoutMs?: number } = {}
): Promise<boolean> {
  return (await getAndroidRuntimeKind(serial, options)) === "tv";
}

/**
 * Cache-only view of a serial's runtime kind: it NEVER runs `adb`, so callers on
 * a latency-sensitive hot path (telemetry platform inference) can distinguish
 * Android TV from a phone when the kind is already known and fall back to the
 * coarse `android` otherwise. The cache is warmed by the
 * describe/launch/keyboard/tv-control paths any real Android TV session
 * exercises.
 *
 * Unlike the async path this can't re-read `ro.boot.qemu.avd_name` to detect a
 * reclaimed `emulator-NNNN` slot, so within one tool-server lifetime it can
 * report the prior occupant's kind. Acceptable for coarse telemetry — dispatch
 * stays TV-agnostic — and the entry is corrected only if an async path later
 * re-touches the serial.
 */
export function getCachedAndroidRuntimeKind(serial: string): "mobile" | "tv" | undefined {
  return androidRuntimeKindCache.get(serial)?.kind;
}

/**
 * List all Android devices + emulators known to adb, enriched with model, AVD
 * name, and SDK level via `getprop`. Use `listAndroidSerials` when you only need
 * the serial list — it avoids the extra round-trips.
 *
 * `runtimeKind` (TV vs mobile) is resolved only when `opts.runtimeKind` is set:
 * it costs an extra `pm list features` + characteristics getprop per uncached device,
 * and `pm` often doesn't answer mid-boot, so each probe can block up to
 * ENRICH_TIMEOUT_MS. `list-devices` is the only caller that opts in, because it
 * surfaces the kind to the agent; the tv-* tools go through
 * `getAndroidRuntimeKind` and its shared cache instead.
 *
 * `devicesTimeoutMs` bounds the initial `adb devices` call; omit it to inherit
 * runAdb's 30s default (see ADB_DEVICES_TIMEOUT_MS).
 */
export async function listAndroidDevices(
  opts: { runtimeKind?: boolean; devicesTimeoutMs?: number } = {}
): Promise<AndroidDevice[]> {
  const basic = await listAndroidSerials({ devicesTimeoutMs: opts.devicesTimeoutMs });

  const enriched = await Promise.all(
    basic.map(async (d): Promise<AndroidDevice> => {
      if (d.state !== "device") {
        return {
          serial: d.serial,
          state: d.state,
          isEmulator: d.serial.startsWith("emulator-"),
          model: null,
          avdName: null,
          sdkLevel: null,
        };
      }
      const avdPromise = readAvd(d.serial);
      const [model, sdk, avd, runtimeKind] = await Promise.all([
        readEnrichment(d.serial, "getprop ro.product.model"),
        readEnrichment(d.serial, "getprop ro.build.version.sdk"),
        avdPromise,
        opts.runtimeKind ? resolveRuntimeKindAlongside(d.serial, avdPromise) : undefined,
      ]);
      const sdkLevel = parseInt(sdk.trim(), 10);
      return {
        serial: d.serial,
        state: d.state,
        isEmulator: d.serial.startsWith("emulator-"),
        model: model.trim() || null,
        avdName: avd.name,
        sdkLevel: Number.isFinite(sdkLevel) ? sdkLevel : null,
        runtimeKind,
      };
    })
  );
  return enriched;
}

// Errors from `adb shell` that mean the device is in a state no boot wait can
// fix; retrying burns the full budget and hides the actionable cause.
//
// adb quotes the offending serial between `device` and the verdict, e.g.
// `error: device 'emulator-5554' offline`. The optional `(?: '[^']*')?` group
// tolerates that serial without requiring it, so serial-less paraphrases match
// too.
const TERMINAL_ADB_ERROR_PATTERNS: RegExp[] = [
  /device(?: '[^']*')? unauthorized/i,
  /device(?: '[^']*')? not found/i,
  /no devices\/emulators found/i,
  /device(?: '[^']*')? offline/i,
];

/**
 * True when an adb error message names a device state no retry can fix
 * (unauthorized / not found / offline / no devices). Lets callers tell a genuine
 * transport/device failure, which should propagate with adb's own cause, apart
 * from a command-level rejection they can classify themselves (e.g. `pm`
 * refusing a permission).
 */
export function isTerminalAdbError(message: string): boolean {
  return TERMINAL_ADB_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

// The client-to-daemon leg: `protocol fault ... Connection reset by peer` from
// the shared adb server restarting mid-command, `cannot connect to daemon` from
// it being down. Kept out of `isTerminalAdbError` because that predicate also
// gates `waitForBootCompleted`, where a reconnecting daemon mid-boot is a
// transient it deliberately swallows and retries.
const ADB_DAEMON_TRANSPORT_PATTERNS: RegExp[] = [
  /connection reset by peer/i,
  /cannot connect to daemon/i,
  /protocol fault/i,
];

/**
 * True when an `adb shell` call failed because adb could not run it (the device
 * or the daemon is gone, or the call timed out), so the command never ran and
 * every later one is unreliable. Callers propagate these with adb's own cause
 * and classify everything else as the device command refusing.
 */
export function isAdbTransportFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    isTerminalAdbError(message) ||
    ADB_DAEMON_TRANSPORT_PATTERNS.some((pattern) => pattern.test(message)) ||
    getFailureSignal(err)?.error_kind === "timeout"
  );
}

/**
 * Block until a device is fully booted. `adb wait-for-device` only waits for the
 * daemon connection; `sys.boot_completed=1` is the signal that package manager
 * and activity manager are ready to receive commands.
 *
 * Mid-boot getprop failures are swallowed and retried. Terminal errors (device
 * unauthorized, offline, not found) are not — they need caller action, and
 * waiting another 2 minutes only hides what's wrong.
 */
export async function waitForBootCompleted(
  serial: string,
  timeoutMs = 120_000,
  options: { shouldAbort?: () => Error | null } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Surface an emulator crash immediately rather than blocking for the full
    // boot budget after the process is already dead.
    const abortError = options.shouldAbort?.();
    if (abortError) throw abortError;
    try {
      const out = await adbShell(serial, "getprop sys.boot_completed", { timeoutMs: 3_000 });
      if (out.trim() === "1") return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isTerminalAdbError(message)) {
        throw new FailureError(
          `Cannot wait for ${serial} to boot — adb reports the device is in a terminal state: ${message}.` +
            ` Authorise the device, reconnect it, or pick a different target.`,
          {
            error_code: FAILURE_CODES.ANDROID_ADB_BOOT_TERMINAL_STATE,
            failure_stage: "android_wait_for_boot",
            failure_area: "tool_server",
            error_kind: "subprocess",
          },
          { cause: err instanceof Error ? err : new Error(String(err)) }
        );
      }
      // Otherwise the device may be mid-boot: swallow and retry.
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new FailureError(`Timed out waiting for ${serial} to finish booting`, {
    error_code: FAILURE_CODES.ANDROID_ADB_BOOT_TIMEOUT,
    failure_stage: "android_wait_for_boot",
    failure_area: "tool_server",
    error_kind: "timeout",
  });
}

interface AvdInfo {
  name: string;
}

// AVD names created by `avdmanager create avd` / Android Studio are limited to
// letters, digits, `.`, `_` and `-`, so matching that shape drops the
// diagnostics the emulator prints on the same stream (`INFO    | ...`, `HAX is
// working and emulator runs in fast virt mode.`).
const AVD_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * List available AVDs via `emulator -list-avds`; `[]` when the emulator binary
 * is unavailable. To tell that apart from "binary present, zero AVDs",
 * preflight via `ensureDep("emulator")`.
 */
export async function listAvds(): Promise<AvdInfo[]> {
  const emulatorPath = await resolveAndroidBinary("emulator");
  if (!emulatorPath) return [];
  try {
    const { stdout } = await execFileAsync(emulatorPath, ["-list-avds"], {
      timeout: 5_000,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && AVD_NAME_PATTERN.test(l))
      .map((name) => ({ name }));
  } catch {
    return [];
  }
}

/**
 * Result of probing a named snapshot with `emulator -check-snapshot-loadable`.
 * `loadable === true` is necessary but not sufficient — the probe validates
 * metadata + renderer but not `ram.bin` integrity (a partial save still says
 * "Loadable" then crashes QEMU). Pair with `-force-snapshot-load` in the boot
 * spawn so ram.bin corruption fails loudly.
 */
interface SnapshotProbeResult {
  loadable: boolean;
  reason: string | null;
}

export async function checkSnapshotLoadable(
  avdName: string,
  snapshotName = "default_boot",
  options: { timeoutMs?: number; extraArgs?: readonly string[] } = {}
): Promise<SnapshotProbeResult> {
  try {
    const emulatorPath = await resolveEmulatorOrThrow();
    // Renderer-affecting flags (`-gpu …`) MUST match the boot spawn's argv, or
    // the probe resolves a different renderer and rejects valid snapshots with
    // "different renderer configured". See boot-device.ts:RENDERER_ARGS.
    const args = [
      "-avd",
      avdName,
      ...(options.extraArgs ?? []),
      "-check-snapshot-loadable",
      snapshotName,
    ];
    const { stdout } = await execFileAsync(emulatorPath, args, {
      timeout: options.timeoutMs ?? 10_000,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    const tail = stdout.split("\n").slice(-6).join("\n");
    // "WARNING | change of renderer detected" is noise; real incompatibility
    // surfaces as a `Reason:` line with no `Loadable`. The `Loadable` line is
    // the emulator's authoritative verdict.
    if (/(^|\n)\s*Loadable\s*(\n|$)/.test(tail)) return { loadable: true, reason: null };
    const reasonMatch = tail.match(/Reason:\s*(.+)/);
    return { loadable: false, reason: reasonMatch?.[1]?.trim() ?? "unknown" };
  } catch (err) {
    return {
      loadable: false,
      reason: err instanceof Error ? err.message.slice(0, 200) : "probe failed",
    };
  }
}

/**
 * Candidate AVD-root directories, in the priority order the emulator binary
 * itself uses. Mirroring that order is what lets argent find AVDs on Studio
 * setups that default to `ANDROID_USER_HOME` or `XDG_CONFIG_HOME` instead of
 * `$HOME`.
 */
function avdRootCandidates(): string[] {
  // os.homedir() rather than $HOME: on Windows the default root is
  // %USERPROFILE%\.android\avd and $HOME is typically unset.
  const home = homedir();
  const candidates: Array<string | null | undefined> = [
    process.env.ANDROID_USER_HOME ? `${process.env.ANDROID_USER_HOME}/avd` : null,
    process.env.ANDROID_AVD_HOME,
    process.env.XDG_CONFIG_HOME ? `${process.env.XDG_CONFIG_HOME}/Android/avd` : null,
    process.env.ANDROID_SDK_HOME ? `${process.env.ANDROID_SDK_HOME}/.android/avd` : null,
    home ? `${home}/.android/avd` : null,
  ];
  // isAbsolute() rather than startsWith("/") so Windows roots (C:\…, \\unc\…)
  // aren't discarded.
  return candidates.filter((p): p is string => Boolean(p && isAbsolute(p)));
}

/**
 * Resolve an AVD's `.avd` folder by reading `path=` from `<root>/<name>.ini`.
 * The folder can live outside the convention root (Studio relocations,
 * snap-installed Studio puts them under `~/snap/...`), so the `.ini` is the
 * authoritative source. Null if no `<name>.ini` is found.
 */
export async function resolveAvdPath(avdName: string): Promise<string | null> {
  const { readFile } = await import("node:fs/promises");
  for (const root of avdRootCandidates()) {
    try {
      const content = await readFile(`${root}/${avdName}.ini`, "utf-8");
      // Flat key=value file; `ini.parse` handles the comments, surrounding
      // whitespace, CRLF and quoting an anchored regex would drop.
      const raw = parseIni(content).path;
      if (typeof raw !== "string") continue;
      // The emulator always writes an absolute path; a relative one would
      // resolve against cwd. isAbsolute() also accepts Windows drive/UNC paths.
      const trimmed = raw.trim();
      if (!isAbsolute(trimmed)) continue;
      return trimmed;
    } catch {
      // no readable .ini in this root; try the next
    }
  }
  return null;
}

/**
 * True iff the AVD's profile has a hinge (`hw.sensor.hinge` in its
 * `config.ini`): the Pixel folds and the generic foldables. Read from disk, so
 * it answers for a stopped AVD and costs a running one no `adb` round-trip.
 */
export async function isFoldableAvd(avdName: string): Promise<boolean> {
  const { readFile } = await import("node:fs/promises");
  const avdPath = await resolveAvdPath(avdName);
  if (!avdPath) return false;
  try {
    const hinge = parseIni(await readFile(`${avdPath}/config.ini`, "utf-8"))["hw.sensor.hinge"];
    return hinge === true || hinge === "yes" || hinge === "true";
  } catch {
    return false;
  }
}

/**
 * True iff a usable `default_boot` snapshot exists on disk for this AVD. Cheap
 * pre-filter — `-snapshot-list` would spawn the emulator, the very hang we're
 * trying to avoid.
 *
 * Intentionally lenient: `-check-snapshot-loadable` validates metadata +
 * renderer next, and `-force-snapshot-load` in the boot spawn surfaces ram.bin
 * corruption as a loud early exit. Don't gate on mtime skew: the emulator
 * touches `snapshot.pb` on every load (even with `-no-snapshot-save`), so a few
 * hot boots drift it days ahead of `ram.bin` and the check would reject every
 * valid snapshot.
 */
export async function hasDefaultBootSnapshot(avdName: string): Promise<boolean> {
  const { stat } = await import("node:fs/promises");
  const avdPath = await resolveAvdPath(avdName);
  if (!avdPath) return false;
  const snapshotPath = `${avdPath}/snapshots/default_boot`;
  try {
    const [metaStat, ramStat] = await Promise.all([
      stat(`${snapshotPath}/snapshot.pb`),
      stat(`${snapshotPath}/ram.bin`),
    ]);
    if (!metaStat.isFile()) return false;
    if (!ramStat.isFile() || ramStat.size === 0) return false;
    return true;
  } catch {
    return false;
  }
}
