import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

/**
 * Thin wrapper around the Argent Cloud client bundled with Argent (see `argent-cloud-bin`).
 *
 * Failures throw with the client's stderr appended, so auth and orchestrator-side
 * errors reach the agent, with commands the client names spelled as
 * `argent cloud …` and its update advice as an Argent update
 * (`asArgentCloudCommand`). Commands taking a device id strip a `remote:`
 * prefix, so callers need not normalise first.
 */

import { stripRemotePrefix } from "./device-info";
import {
  argentCloudBin,
  argentCloudCommand,
  argentCloudEnv,
  asArgentCloudCommand,
  forgetArgentCloudBin,
} from "./argent-cloud-bin";
import { simulatorRuntimeKind } from "./ios-devices";

export const SIM_REMOTE_TIMEOUT_MS = 30_000;

/** The `execFile` rejection behind a `run()` failure, which holds `killed`, `code` and `signal`. */
export function simRemoteExecError(err: unknown): { killed?: boolean } {
  return ((err as { cause?: unknown }).cause ?? err) as { killed?: boolean };
}

interface SimRemoteOptions {
  timeoutMs?: number;
  stdin?: string;
  /** Kills the CLI when it aborts. */
  signal?: AbortSignal;
}

async function run(args: string[], options?: SimRemoteOptions): Promise<{ stdout: string }> {
  const bin = await argentCloudBin();
  try {
    const pending = execFileAsync(bin, args, {
      timeout: options?.timeoutMs ?? SIM_REMOTE_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
      signal: options?.signal,
      env: argentCloudEnv(),
    });
    if (options?.stdin !== undefined) {
      // The async execFile takes no `input`. A CLI that exited early breaks
      // the pipe; its exit status already reports that.
      pending.child.stdin?.on("error", () => {});
      pending.child.stdin?.end(options.stdin);
    }
    const { stdout } = await pending;
    return { stdout };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (e.code === "ENOENT") forgetArgentCloudBin();
    const stderr = (e.stderr ?? "").trim();
    const stdout = (e.stdout ?? "").trim();
    const suffix = asArgentCloudCommand(stderr || stdout || e.message);
    throw new Error(`${argentCloudCommand()} ${args.join(" ")} failed: ${suffix}`, { cause: err });
  }
}

/**
 * Shape of the client's `simctl list devices --json`, mirroring Apple's
 * `xcrun simctl list devices --json`.
 */
interface SimRemoteDevice {
  udid: string;
  name: string;
  state: string; // "Booted" | "Shutdown" | ...
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
}

interface SimRemoteListDevicesResult {
  devices: Record<string, SimRemoteDevice[]>;
}

export async function simctlListDevices(options?: {
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SimRemoteListDevicesResult> {
  const { stdout } = await run(["simctl", "list", "devices", "--json"], options);
  try {
    return JSON.parse(stdout) as SimRemoteListDevicesResult;
  } catch (err) {
    throw new Error(
      `${argentCloudCommand()} simctl list devices --json returned non-JSON output: ${(err as Error).message}`,
      { cause: err }
    );
  }
}

// A simulator's runtime kind is fixed at creation, so memoize it per-UDID and
// keep the client's `simctl list` round-trip off repeated calls. Only
// successful lookups are cached.
const remoteRuntimeKindCache = new Map<string, "mobile" | "tv">();

/**
 * Runtime kind of a remote simulator, or undefined when the listing does not
 * know the UDID or cannot be read. `timeoutMs` bounds the list call on a cache miss.
 *
 * `resolveDevice` classifies remote ids by shape alone, and iOS and tvOS sims
 * are both `platform: "ios-remote"` UUIDs, so the runtime is only knowable
 * from the orchestrator's device list, whose keys name the runtime.
 */
export async function getRemoteSimulatorRuntimeKind(
  udid: string,
  options?: { timeoutMs?: number }
): Promise<"mobile" | "tv" | undefined> {
  const id = stripRemotePrefix(udid);
  const cached = remoteRuntimeKindCache.get(id);
  if (cached) return cached;
  try {
    const { devices } = await simctlListDevices(options);
    for (const [runtime, entries] of Object.entries(devices)) {
      if (!entries.some((d) => d.udid === id)) continue;
      const kind = simulatorRuntimeKind(runtime);
      if (kind) remoteRuntimeKindCache.set(id, kind);
      return kind;
    }
  } catch {
    // unknown runtime
  }
  return undefined;
}

/**
 * True when a remote UDID is a tvOS (Apple TV) simulator.
 *
 * A failed lookup resolves to `false` rather than throwing: callers use this
 * to narrow an already-supported device, so it must not turn a working phone
 * simulator into an error.
 */
export async function isRemoteTvOsSimulator(
  udid: string,
  options?: { timeoutMs?: number }
): Promise<boolean> {
  return (await getRemoteSimulatorRuntimeKind(udid, options)) === "tv";
}

export async function simctlBoot(udid: string): Promise<void> {
  await run(["simctl", "boot", stripRemotePrefix(udid)]);
}

export async function simctlShutdown(udid: string): Promise<void> {
  await run(["simctl", "shutdown", stripRemotePrefix(udid)]);
}

export async function simctlBootstatus(udid: string, opts?: { boot?: boolean }): Promise<void> {
  const args = ["simctl", "bootstatus", stripRemotePrefix(udid)];
  if (opts?.boot) args.push("-b");
  // Cold boot can take minutes.
  await run(args, { timeoutMs: 5 * 60_000 });
}

export async function simctlLaunch(
  udid: string,
  bundleId: string,
  args: string[] = []
): Promise<void> {
  await run(["simctl", "launch", stripRemotePrefix(udid), bundleId, ...args]);
}

export async function simctlTerminate(udid: string, bundleId: string): Promise<void> {
  await run(["simctl", "terminate", stripRemotePrefix(udid), bundleId]);
}

export async function simctlInstall(udid: string, localAppPath: string): Promise<void> {
  // Uploading a large .app to the orchestrator can take minutes.
  await run(["simctl", "install", stripRemotePrefix(udid), localAppPath], {
    timeoutMs: 5 * 60_000,
  });
}

export async function simctlUninstall(udid: string, bundleId: string): Promise<void> {
  await run(["simctl", "uninstall", stripRemotePrefix(udid), bundleId]);
}

export async function simctlOpenUrl(udid: string, url: string): Promise<void> {
  await run(["simctl", "openurl", stripRemotePrefix(udid), url]);
}

/**
 * Remote analogue of `xcrun simctl privacy <udid> <action> <service> <bundleId>`
 * — edits the remote simulator's TCC store.
 */
export async function simctlPrivacy(
  udid: string,
  action: string,
  service: string,
  bundleId: string
): Promise<void> {
  await run(["simctl", "privacy", stripRemotePrefix(udid), action, service, bundleId]);
}

/**
 * Remote analogue of `xcrun simctl status_bar <udid> <action> ...` — overrides
 * or clears the remote simulator's status bar. The client's `simctl` forwards its
 * arguments verbatim, so the argv is the local one minus the udid.
 */
export async function simctlStatusBar(
  udid: string,
  args: string[],
  options?: { timeoutMs?: number }
): Promise<void> {
  await run(["simctl", "status_bar", stripRemotePrefix(udid), ...args], options);
}

/** Copy text into the simulator's pasteboard (streamed over stdin). */
export async function simctlPbcopy(udid: string, text: string): Promise<void> {
  await run(["simctl", "pbcopy", stripRemotePrefix(udid)], { stdin: text });
}

interface SpawnResult {
  /** Set when spawned detached. */
  pid?: number;
  /** Set when run to completion (non-detached). */
  exitCode?: number;
  stdout: string;
  stderr: string;
}

/**
 * Run `simctl spawn` on the remote simulator. With `binPath`, the binary is
 * uploaded and run as argv[0] with `args` appended; otherwise `args` is the
 * full in-simulator argv (e.g. `["launchctl", "list"]`). `detach` leaves the
 * process running and returns its pid.
 */
export async function simctlSpawn(
  udid: string,
  opts: { binPath?: string; args?: string[]; detach?: boolean; timeoutMs?: number }
): Promise<SpawnResult> {
  const cmd = ["spawn", stripRemotePrefix(udid)];
  if (opts.binPath) cmd.push("--bin", opts.binPath);
  if (opts.detach) cmd.push("--detach");
  // Without `--json` a non-detached spawn streams the child's raw output live
  // instead of the one-shot `{exit_code,stdout,stderr}` object parsed below.
  cmd.push("--json");
  const args = opts.args ?? [];
  if (args.length > 0) cmd.push("--", ...args);
  // Allow for a binary upload, unless the caller has a tighter budget.
  const { stdout } = await run(cmd, { timeoutMs: opts.timeoutMs ?? 60_000 });
  try {
    const parsed = JSON.parse(stdout) as {
      pid?: number | null;
      exit_code?: number | null;
      stdout?: string | null;
      stderr?: string | null;
    };
    return {
      pid: parsed.pid ?? undefined,
      exitCode: parsed.exit_code ?? undefined,
      stdout: parsed.stdout ?? "",
      stderr: parsed.stderr ?? "",
    };
  } catch (err) {
    throw new Error(
      `${argentCloudCommand()} spawn returned non-JSON output: ${(err as Error).message}`,
      {
        cause: err,
      }
    );
  }
}

/**
 * Upload a dylib to the remote simulator. With `insert`, it is added to
 * `DYLD_INSERT_LIBRARIES`; otherwise it is only staged, co-located so a
 * primary dylib can `@loader_path`-resolve it.
 */
export async function injectDylib(
  udid: string,
  opts: { filePath: string; insert?: boolean }
): Promise<void> {
  const args = ["dylib", "add", stripRemotePrefix(udid), opts.filePath];
  if (opts.insert) args.push("--insert");
  await run(args, { timeoutMs: 60_000 });
}

/** Set a launchd environment variable inside the remote simulator. */
export async function setSimulatorEnv(udid: string, key: string, value: string): Promise<void> {
  await run(["setenv", stripRemotePrefix(udid), key, value]);
}

/**
 * Start a TCP tunnel on `<port>` between the host and the remote simulator.
 *
 * Idempotent: re-running with the same (udid, port) tolerates "already
 * started" errors so blueprints don't have to track tunnel ownership across
 * service restarts.
 */
export async function proxyStart(udid: string, port: number): Promise<void> {
  try {
    await run(["reverse", "start", stripRemotePrefix(udid), String(port)]);
  } catch (err) {
    const message = (err as Error).message ?? "";
    if (/already/i.test(message)) return;
    throw err;
  }
}

export async function proxyStop(udid: string, port: number): Promise<void> {
  try {
    await run(["reverse", "stop", stripRemotePrefix(udid), String(port)]);
  } catch {
    // best-effort cleanup
  }
}

export interface MachineWatch {
  /**
   * Resolves once this login stops driving the machine it had when the watch
   * began: a release, a logout, another acquire. Rejects when the watch itself
   * ends another way, which says nothing about the machine.
   */
  ended: Promise<void>;
  stop(): void;
}

/**
 * Watch the machine this login drives, through the client's `watch-machine`.
 *
 * The client closes every tunnel when the login stops driving a machine, and
 * the machine's simulators are restored from their template when its lease
 * ends, so whatever was set up on one is gone by then.
 *
 * Resolves once the client says it is watching, so a change from then on is
 * seen. Rejects if the client exits first.
 */
export async function watchMachine(signal?: AbortSignal): Promise<MachineWatch> {
  const bin = await argentCloudBin();
  const child = spawn(bin, ["watch-machine"], {
    env: argentCloudEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  const failure = (reason: string, cause?: unknown) =>
    new Error(`${argentCloudCommand()} watch-machine failed: ${asArgentCloudCommand(reason)}`, {
      cause,
    });
  const ended = new Promise<void>((resolve, reject) => {
    child.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") forgetArgentCloudBin();
      reject(failure(err.message, err));
    });
    child.once("close", (code, killedBy) => {
      if (code === 0) resolve();
      else reject(failure(stderr.trim() || `exited with ${killedBy ?? code}`));
    });
  });
  const stop = () => {
    child.kill();
  };
  signal?.addEventListener("abort", stop, { once: true });
  const watching = new Promise<"watching">((resolve) => {
    child.stdout.once("data", () => resolve("watching"));
  });
  const first = await Promise.race([watching, ended]);
  if (first !== "watching") {
    throw failure("the machine changed before the watch began");
  }
  return { ended, stop };
}

// The runner may first have to spawn simulator-server (up to 30 s) before it
// starts the recording; past the default, the CLI is killed while the runner
// goes on recording.
const RECORDING_START_TIMEOUT_MS = 90_000;

/**
 * Start recording the remote simulator's screen, and return the recording's
 * id. Returns as soon as the runner has begun recording — the recording then
 * runs unattended until `screenRecordStop`, which is what lets it span other
 * tool calls.
 *
 * `showTouches` draws the touch visualizer into the capture; it stays on in
 * the live stream until the stop turns it off. How much the runner buffers is
 * its own business, so nothing here sizes it.
 */
export async function screenRecordStart(
  udid: string,
  opts: { showTouches: boolean }
): Promise<string> {
  const args = ["screen-record", "start", stripRemotePrefix(udid)];
  if (opts.showTouches) args.push("--show-touches");
  const { stdout } = await run(args, { timeoutMs: RECORDING_START_TIMEOUT_MS });
  const id = stdout.trim();
  if (!id) throw new Error(`${argentCloudCommand()} ${args.join(" ")} printed no recording id`);
  return id;
}

/** Whether `err` is the runner refusing a start because one is already recording. */
export function isAlreadyRecordingError(err: unknown): boolean {
  return /already recording/i.test(err instanceof Error ? err.message : String(err));
}

// Nothing is downloaded, but the runner still muxes the whole recording before
// it answers, which it allows up to two minutes.
const RECORDING_STOP_TIMEOUT_MS = 150_000;
// The whole video crosses the control connection, so a download gets its own
// budget rather than the default: a long capture of a high-resolution device
// is hundreds of megabytes.
const RECORDING_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/**
 * Stop the recording. The runner keeps the mp4 under the id the start printed,
 * for `screenRecordFetch`: ending and downloading are separate because only
 * the download can be retried.
 */
export async function screenRecordStop(udid: string): Promise<void> {
  await run(["screen-record", "stop", stripRemotePrefix(udid)], {
    timeoutMs: RECORDING_STOP_TIMEOUT_MS,
  });
}

/**
 * Download a recording the runner kept from a stop, overwriting `outputFile`.
 * It keeps the latest recordings of a simulator until the machine is
 * released, so a download that broke off is repeated here instead of costing
 * the recording.
 */
export async function screenRecordFetch(
  udid: string,
  recording: string,
  outputFile: string
): Promise<void> {
  await run(
    [
      "screen-record",
      "fetch",
      stripRemotePrefix(udid),
      outputFile,
      "--recording",
      recording,
      "--force",
    ],
    { timeoutMs: RECORDING_DOWNLOAD_TIMEOUT_MS }
  );
}

/** What the client's `fold --json` prints. */
const remoteFoldSchema = z.object({
  /** The angle the hinge was moved to, in degrees. */
  hinge_angle: z.number(),
  /** Screen id of the panel the device renders to; null when the runner could not tell. */
  live_screen: z.number().nullable(),
  warning: z.string().optional(),
});
export type RemoteFold = z.infer<typeof remoteFoldSchema>;

// The first sweep after a simulator-server starts can take it 30 s to begin,
// and the runner then waits for the device to hand over to the other panel.
const FOLD_TIMEOUT_MS = 60_000;

/**
 * Fold a remote foldable to `target`: a posture, or an angle in degrees.
 * `signal` stops the wait for the CLI; a fold the runner has begun is still
 * carried through there.
 */
export async function fold(
  udid: string,
  target: string,
  signal?: AbortSignal
): Promise<RemoteFold> {
  const args = ["fold", stripRemotePrefix(udid), target, "--json"];
  const { stdout } = await run(args, { timeoutMs: FOLD_TIMEOUT_MS, signal });
  try {
    return remoteFoldSchema.parse(JSON.parse(stdout));
  } catch (err) {
    throw new Error(
      `${argentCloudCommand()} fold printed something other than a fold: ${(err as Error).message}`,
      {
        cause: err,
      }
    );
  }
}

const moqInfoSchema = z.object({
  url: z.string(),
  fingerprint: z.string(),
  token: z.string(),
  websocket_url: z.string().optional(),
});
export type MoqInfo = z.infer<typeof moqInfoSchema>;

/**
 * Whether the client refused a stream command because it or the router lacks
 * it: no lease API on an older router for `stream-info`, or no `moq-info` in
 * a client that dropped it.
 */
function isUnsupportedStreamCommand(err: unknown): boolean {
  const { code, stderr } = simRemoteExecError(err) as { code?: unknown; stderr?: string };
  const text = stderr ?? "";
  return /unrecognized subcommand/i.test(text) || (code === 1 && /has no lease API/i.test(text));
}

/**
 * Where a simulator's MoQ stream answers: `stream-info`, or the older
 * `moq-info` when the router has no lease API for it.
 */
export async function moqInfo(udid: string): Promise<MoqInfo> {
  const id = stripRemotePrefix(udid);
  const commands = [
    ["stream-info", id, "--json"],
    ["moq-info", id],
  ];
  let stdout: string;
  try {
    ({ stdout } = await run(commands[0]));
  } catch (err) {
    if (!isUnsupportedStreamCommand(err)) throw err;
    try {
      ({ stdout } = await run(commands[1]));
    } catch (fallbackErr) {
      if (isUnsupportedStreamCommand(fallbackErr)) throw err;
      throw fallbackErr;
    }
  }
  try {
    return moqInfoSchema.parse(JSON.parse(stdout));
  } catch (err) {
    throw new Error(`the Argent Cloud CLI printed invalid stream JSON: ${(err as Error).message}`, {
      cause: err,
    });
  }
}
