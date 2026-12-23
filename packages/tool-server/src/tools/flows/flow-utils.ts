import * as path from "node:path";
import * as fs from "node:fs/promises";
import { constants as fsConstants, type Stats } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { MIN_SCRIPT_TIMEOUT_MS } from "@argent/configuration-core";
import {
  canonicalToolArgs,
  canonicalToolId,
  E2E_DIRS,
  FAILURE_CODES,
  FailureError,
  isUnexpandedPath,
  LEGACY_E2E_DIRS,
  e2eDirFor,
  type DeviceInfo,
  type Registry,
} from "@argent/registry";
import {
  Document as YamlDocument,
  stringify as yamlStringify,
  parse as yamlParse,
  visit as yamlVisit,
} from "yaml";
import { z } from "zod";
import {
  CLIENT_FILE_MARKER,
  FLOW_NAME_PATTERN,
  FLOW_FILE_NAME_PATTERN,
  LAUNCH_PLATFORMS,
  SCRIPT_FILE_EXTENSIONS,
  SCRIPT_FILE_NAME_PATTERN,
  completeRunExtension,
  flowYamlSource,
  type ClientFileDirective,
  type FileInputSpec,
  type OnDiskSpelling,
  type ToolContext,
  type ToolDefinition,
} from "@argent/registry";
import {
  hasVisibleText,
  selectorFieldsSchema,
  selectorSchema,
  SELECTOR_RELATIONS,
  type Selector,
  type SelectorRelation,
  type WaitCondition,
  type TextMatchMode,
} from "../../utils/ui-tree-match";
import { settingsSchema } from "../system-settings/schema";

// Re-exported so the flow layer reads the relation list from the same place the
// match engine defines it.
export { SELECTOR_RELATIONS };
import { SECRET_PLACEHOLDER_MARKER } from "../../utils/secrets";
import { writtenUrlScheme } from "../../utils/url-schemes";
import { MACOS_APPS_FLAG, isFlagOffered, isToolExposed } from "../../utils/capability";
import { MACOS_MODIFIERS, type MacosModifier } from "../../utils/macos-modifiers";
import { withKeyedLock } from "../../utils/keyed-lock";
import { claimKey, deviceClaims } from "../../utils/device-claims";
import { findWebDriverDevice } from "../../utils/webdriver/sessions";
import type { RecordingRunState } from "./flow-run";
import {
  __resetRecordingDevicesForTesting,
  ownRecordingDevice,
  recordingHolding,
  releaseRecordingDevice,
  touchRecordingDevice,
  type DeviceBinding,
} from "./recording-device";
import { MAX_ROTATE_BY_DEG } from "./flow-rotate-geometry";
import {
  holdsOutputMarker,
  OUTPUT_CHECK_TESTS,
  StepReferenceError,
  outputPathProblem,
  outputReferenceProblem,
  resolveOutputText,
  resolveOutputValue,
  type FlowOutput,
  type OutputCheck,
} from "./flow-output";
import {
  holdsVarMarker,
  missingVarReason,
  requiredVarNames,
  resolveVarText,
  resolveVarValue,
  namesOfVar,
  secretVarNames,
  VAR_NAME_RE,
  VarReferenceError,
  varIsSet,
  varReferenceProblem,
  varValueProblem,
  type FlowVars,
} from "./flow-vars";

/**
 * The refusal for a Windows client path on a macOS or Linux tool-server, which
 * reads `C:\work` as relative: the path is absolute where it was written, so
 * "must be absolute" would blame its author for a mistake they did not make.
 * Undefined for every other path.
 */
export function windowsPathRefusal(label: string, value: string): string | undefined {
  if (process.platform === "win32" || path.isAbsolute(value) || !path.win32.isAbsolute(value)) {
    return undefined;
  }
  return (
    `${label} "${value}" is a Windows path. A tool-server on macOS or Linux cannot open ` +
    `Windows paths. Use argent on the computer that runs the tool-server, or start the ` +
    `tool-server on the Windows computer.`
  );
}

/**
 * Validate a caller-supplied `project_root`. Absolute and no ".." are what keep
 * a recording's files inside the project the agent named.
 */
export function assertValidProjectRoot(root: string): void {
  const windows = windowsPathRefusal("project_root", root);
  if (windows) {
    throw new FailureError(windows, {
      error_code: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
      failure_stage: "flow_project_root_set",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
  if (!path.isAbsolute(root)) {
    throw new FailureError(
      `project_root must be an absolute path (got "${root}"). ` +
        `Pass the absolute path to the project root directory — the same cwd ` +
        `the calling agent is working in.`,
      {
        error_code: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
        failure_stage: "flow_project_root_set",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  // path.join collapses "..", so a root like "/a/../../../etc" would relocate
  // the flows dir (and the validated flow file) outside the intended project.
  if (root.split(/[\\/]+/).includes("..")) {
    throw new FailureError(`project_root must not contain ".." segments (got "${root}").`, {
      error_code: FAILURE_CODES.FLOW_PROJECT_ROOT_INVALID,
      failure_stage: "flow_project_root_dotdot",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
}

/**
 * The dir new e2e tests are recorded into under an explicit root
 * (`.argent/e2e`), as pure path math. Validates nothing, so a caller with its
 * own root rejection (see flow-add-step) raises only that message rather than
 * a second, differently-worded one from here.
 */
export function flowsDirFor(root: string): string {
  return e2eDirFor(root);
}

/**
 * The `fileInputs` path templates of a saved test addressed by `name`, one per
 * e2e test dir, in lookup order (`FileInputSpec.paths`).
 */
export const E2E_FILE_TEMPLATES: string[] = E2E_DIRS.map(
  (dir) => `\${project_root}/${dir.split(path.sep).join("/")}/\${name}.yaml`
);

/**
 * `project_root` of an e2e tool that names a test by it. The client resolves a
 * relative root, so every e2e tool names the same project.
 */
export const PROJECT_ROOT_INPUT: FileInputSpec[] = [
  { target: "project_root", path: "${project_root}", kind: "probe" },
];

/** The flows dir under a root that has not been validated yet. */
function getFlowsDir(projectRoot: string): string {
  assertValidProjectRoot(projectRoot);
  return flowsDirFor(projectRoot);
}

export function assertSafeFlowName(name: string): void {
  if (!FLOW_NAME_PATTERN.test(name)) {
    throw new FailureError(
      `Invalid e2e test name "${name}". E2E test names must match ${FLOW_NAME_PATTERN} ` +
        `(letters, digits, underscore, hyphen — no path separators, no "..", no spaces).`,
      {
        error_code: FAILURE_CODES.FLOW_NAME_INVALID,
        failure_stage: "flow_name_pattern",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
}

/**
 * The recording file `<project_root>/.argent/e2e/<name>.yaml`, as the CALLER
 * spelled it — the path reported back to the agent, not the recording-session
 * key (that is {@link resolveFlowKey}, which asks the filesystem instead).
 *
 * `path.join` folds a trailing slash, `//` and `.` segments but NOT symlinks or
 * case, so two callers can spell one real file two ways here: a root spelled
 * `/tmp/p` vs `/private/tmp/p`, a flows dir or flow file symlinked into a shared
 * vault, or a name cased two ways on a case-insensitive volume. Keying sessions
 * on this string would mint two sessions — and two independent locks — over one
 * file.
 */
export function getFlowPath(projectRoot: string, name: string): string {
  return flowPathIn(getFlowsDir(projectRoot), name);
}

/**
 * The legacy recording file `<project_root>/.argent/flows/<name>.yaml`, for a
 * client released before the rename, which writes client files only there.
 */
export function getLegacyFlowPath(projectRoot: string, name: string): string {
  assertValidProjectRoot(projectRoot);
  return flowPathIn(path.join(projectRoot, LEGACY_E2E_DIRS[0]), name);
}

function flowPathIn(flowsDir: string, name: string): string {
  assertSafeFlowName(name);
  const filePath = path.join(flowsDir, `${name}.yaml`);
  // Defense-in-depth, in case FLOW_NAME_PATTERN is ever weakened.
  const rel = path.relative(flowsDir, filePath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new FailureError(
      `Invalid e2e test name "${name}": resolves outside the e2e test directory.`,
      {
        error_code: FAILURE_CODES.FLOW_NAME_INVALID,
        failure_stage: "flow_name_traversal",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  return filePath;
}

/**
 * The flow file's identity as the FILESYSTEM sees it, which is what a recording
 * session and its lock are keyed by. Two callers who spell one real file two
 * ways — a symlink into a shared vault, a root spelled `/tmp` vs
 * `/private/tmp`, a name cased two ways on APFS — resolve to one key here, so
 * the collision reads as the restart it actually is instead of minting a second
 * session that silently truncates the first.
 *
 * The same resolution {@link writeFlowFile} performs before its swap, so the key
 * and the write agree by construction — fallbacks included: where no flows dir
 * exists yet both resolve its nearest existing ancestor, so the key stays the
 * same once the dir is created, and for a dangling vault symlink both follow the link by hand
 * ({@link followDanglingLink}), collapsing the two spellings onto the one file
 * the write produces there.
 *
 * A case-SENSITIVE volume (ext4) keeps `Login` and `login` apart on its own:
 * `realpath` there simply fails to find the variant spelling.
 *
 * "client" mode needs no special case. When the caller's root does not exist
 * on this host, the key is {@link getFlowPath} with its nearest existing
 * ancestor resolved, which no later call resolves differently. When it does (a link to 127.0.0.1, or a
 * client path this host also has), the key is this host's real path, which is
 * harmless: the key is only an identity.
 */
// `async`, so `getFlowPath`'s validation throws land as a rejection like every
// other failure here rather than synchronously out of a promise-returning call.
async function resolveFlowKey(projectRoot: string, name: string): Promise<string> {
  const spelled = getFlowPath(projectRoot, name);
  const inFlight = keyResolutions.get(spelled);
  if (inFlight) return inFlight;
  const resolving = canonicalFlowPath(spelled).finally(() => {
    if (keyResolutions.get(spelled) === resolving) keyResolutions.delete(spelled);
  });
  keyResolutions.set(spelled, resolving);
  return resolving;
}

/**
 * Canonical-key resolutions currently IN FLIGHT, keyed by the spelled path. A
 * sequencer, not a cache — the entry is dropped the moment it settles, so a
 * symlink repointed between two tool calls is seen.
 *
 * `realpath` runs on libuv's threadpool and so completes out of request order,
 * and every recording tool resolves its key before joining its flow file's lock
 * queue — so without this, threadpool scheduling would decide which of two tool
 * calls acquires the lock first, and a restart could land behind the append it
 * is supposed to discard. Callers spelling one path the same way share one
 * promise, so the queue they join stays FIFO.
 *
 * Two DIFFERENT spellings of one file resolve independently and so race.
 * Nothing depends on their order: mutual exclusion comes from the resolved key,
 * which is the same for both.
 */
const keyResolutions = new Map<string, Promise<string>>();

/**
 * Where a recording's YAML is persisted:
 * - `"host"`   — this process writes `<project_root>/.argent/e2e/<name>.yaml`
 *                directly; the caller's project root is on this machine and
 *                the recording did not start over a link.
 * - `"client"` — the recording started over a link (`argent link` or
 *                `ARGENT_TOOLS_URL`, a link to 127.0.0.1 included), or the
 *                caller's project root is NOT on this machine. The flow lives
 *                in memory here and every mutating tool returns a
 *                {@link ClientFileDirective} so the *client* writes the YAML
 *                into the agent's project.
 */
type FlowPersistMode = "host" | "client";

/**
 * The refusal of a flow passed by `name` whose file a case-insensitive
 * filesystem matched under another spelling: the name keys the report and
 * `__baselines__/`, and no directory entry carries it.
 */
export function flowNameCasingError(
  flowName: string,
  spelling: Extract<OnDiskSpelling, { state: "case_folded" }>
): FailureError {
  // Hand back a name only when one can reach the file: an on-disk .YAML is
  // addressable by no name at all (the name route always builds
  // "<name>.yaml"), it is omitted from `argent flow list`, and e2e_test_path
  // refuses it too.
  const recovery = spelling.addressable
    ? `Pass name "${path.basename(spelling.actual, ".yaml")}".`
    : `Rename "${spelling.actual}" to "${flowName}.yaml" to run it — e2e test files must be ` +
      `lowercase .yaml.`;
  return new FailureError(
    `Invalid e2e test name "${flowName}": no saved e2e test is named "${flowName}.yaml" — this ` +
      `filesystem matched it case-insensitively to "${spelling.actual}", so the e2e test name ` +
      `(which keys the report and __baselines__/) would be one no directory entry carries. ` +
      recovery,
    {
      error_code: FAILURE_CODES.FLOW_NAME_INVALID,
      failure_stage: "flow_name_casing",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/**
 * The refusal of an `e2e_test_path` whose basename is not in its directory's listing
 * as spelled. Thrown for the listing on this host (`resolveFlowSource` in flow-run.ts)
 * and for the one on the client, which a linked run that composes reads from
 * the root's wire (`clientRootCanonical` in flow-run.ts), so one call fails alike on
 * both routes.
 */
export function flowPathCasingError(
  clientPath: string,
  spelling: Exclude<OnDiskSpelling, { state: "listed" }>
): FailureError {
  const suppliedBase = path.basename(clientPath);
  // Hint the real spelling only when this same ladder would accept it (a
  // stem-case slip like Checkout.yaml); an invalid real name (Upper.YAML)
  // needs a rename.
  const recovery =
    spelling.state === "absent"
      ? `Pass the basename exactly as it appears on disk.`
      : spelling.addressable
        ? `Pass e2e_test_path with the on-disk basename "${spelling.actual}".`
        : `Rename "${spelling.actual}" to "${suppliedBase}" to run it — e2e test files must be lowercase .yaml.`;
  return new FailureError(
    `Invalid e2e_test_path "${clientPath}": the file must be named as it appears on disk — this ` +
      `filesystem matched "${suppliedBase}" case-insensitively` +
      (spelling.state === "case_folded" ? ` to "${spelling.actual}"` : "") +
      `, so the e2e test name (which keys the report and __baselines__/) would be one no ` +
      `directory entry carries. ${recovery}`,
    {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: "flow_path_casing",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/**
 * The stats of a `tool:` step's file argument `target` on this host, or why it
 * is not a readable file there.
 */
export async function hostFileArgumentStat(
  toolId: string,
  target: string,
  filePath: string
): Promise<{ stats: Stats } | { refusal: string }> {
  const where = `"${escapeInline(filePath)}" (argument ${target} of ${toolId})`;
  let st: Stats;
  try {
    st = await fs.stat(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return { refusal: `cannot read ${where}: ${escapeInline(String(code ?? err))}` };
    }
    const relative =
      path.isAbsolute(filePath) || path.win32.isAbsolute(filePath)
        ? ""
        : isUnexpandedPath(filePath)
          ? `; nothing expands "~", variables, commands or URLs in a file argument, so pass the file's absolute path`
          : `; a relative path is looked up in the tool server's working directory, not the e2e test's, so pass the file's absolute path`;
    return { refusal: `there is no file at ${where}${relative}` };
  }
  if (!st.isFile()) return { refusal: `${where} is not a file` };
  return { stats: st };
}

/**
 * Whether a recorder call is over a link, for every recorder check that asks.
 * A `client` take is (also one an older client started), and so is a call
 * that carries the link header, also into a take that started in `host` mode.
 * Over a link the recorder accepts only what a replay over the same link runs.
 */
export function isLinkedRecorderCall(
  session: RecordingSession,
  ctx: Pick<ToolContext, "linked"> | undefined
): boolean {
  return session.persist === "client" || ctx?.linked === true;
}

export interface RecordingSession {
  name: string;
  projectRoot: string;
  /**
   * The {@link resolveFlowKey} this session is registered under. Stored rather
   * than re-derived, so {@link assertSessionStillLive} asks about the key the
   * session actually holds — and needs no filesystem round trip to do it.
   */
  key: string;
  persist: FlowPersistMode;
  /**
   * Absolute path of the flow file as the CALLER knows it. A real host path in
   * "host" mode; in "client" mode it names a file on the client's machine and
   * is echoed back inside the directive. Over a link it also anchors what the
   * recorder asks the client to resolve beside the recording.
   */
  filePath: string;
  /** In-memory flow content — authoritative in "client" mode. */
  flow: FlowFile;
  /**
   * What the recorded script steps returned, in recording order: the document
   * a replay holds at the same point. `e2e-add-script` hands it to the script
   * and `e2e-add-step` resolves references against it. A hand edit to the file
   * does not change it.
   */
  output?: FlowOutput;
  /**
   * The top-level keys the recorded `shutdown:` steps set, or removed
   * ({@link REMOVED_OUTPUT_KEY}). A replay runs them after every step, so what
   * they return never reaches a step, and each one starts from {@link output},
   * as the later steps leave it, with these changes on top. A key a shutdown
   * step wrote back unchanged is not kept. Like {@link output}, it keeps what a
   * step hand-deleted from the file set.
   */
  shutdownChanges?: Map<string, unknown>;
  /**
   * The `shutdown:` of each fragment recorded as a `run:` step in `steps:`, in
   * recording order, not yet run. A replay runs them after the steps, newest
   * first, before the test's own shutdown steps, so the recording runs them
   * before its first shutdown call, or at the finish
   * ({@link runDeferredShutdown}).
   */
  deferredShutdown?: NonNullable<NonNullable<ToolContext["flowOutput"]>["deferredShutdown"]>[];
  /**
   * The run state of the recording's step lines, made at the start on the
   * device of its `udid`. `ranSeq` orders the step lines
   * of all recordings, so `e2e-tree` reads with the state of the recording
   * that ran last on its device ({@link recordingRunStateOn}).
   */
  runner?: { state: RecordingRunState; ranSeq: number };
  /**
   * The recording's hold on its device (`udid` at the start): absent once it
   * lapsed, and the next step line takes the device again.
   */
  binding?: DeviceBinding;
  /**
   * A multi-device recording (`device_map` at the start): each device by its
   * name under `devices:`, with its own run state and hold. Such a session has
   * no {@link runner} or {@link binding} of its own.
   */
  lanes?: Map<string, RecordingLane>;
  /** LRU order for the eviction backstop. See {@link touch}. */
  lastTouchedSeq: number;
}

/** One device of a multi-device recording: what a one-device session holds for its device. */
export interface RecordingLane {
  /** The device's name under `devices:`. */
  name: string;
  runner: NonNullable<RecordingSession["runner"]>;
  binding?: DeviceBinding;
}

/** What runs a recording's step lines on one device: the session itself, or one of its lanes. */
export type RecordingDevice = Pick<RecordingSession, "runner" | "binding">;

/** Every device of a recording: its lanes, or the session for a one-device recording. */
export function recordingDevices(session: RecordingSession): RecordingDevice[] {
  return session.lanes ? [...session.lanes.values()] : [session];
}

/**
 * The device of `session` that `deviceId` names, with its name for a
 * multi-device recording, or undefined when the recording does not run on it.
 */
export function recordingDeviceOf(
  session: RecordingSession,
  deviceId: string
): { device: RecordingDevice; name?: string } | undefined {
  const key = claimKey(deviceId);
  for (const [name, lane] of session.lanes ?? []) {
    if (claimKey(lane.runner.state.device.id) === key) return { device: lane, name };
  }
  if (session.lanes) return undefined;
  const run = session.runner?.state;
  return run && claimKey(run.device.id) === key ? { device: session } : undefined;
}

/** Ends the hold of every device of `session`; settles when each status bar is restored. */
function releaseRecordingDevices(session: RecordingSession): Promise<void> {
  return Promise.all(recordingDevices(session).map(releaseRecordingDevice)).then(() => {});
}

/**
 * Live recordings, keyed by {@link resolveFlowKey} — the identity of the
 * artifact being built, as the FILESYSTEM resolves it rather than as a caller
 * spelled it. Two sessions on one key mean two writers on one output file (a
 * collision, reported as a restart); two different keys are two different
 * files, so concurrent agents recording different flows never write into each
 * other's take.
 *
 * The one window the key does not close: two starts BOTH in flight before
 * either has created its file. Neither realpath can see a file that is not
 * there yet, so two spellings of one not-yet-existing file resolve apart and
 * both writes land on one file. It closes itself on the next call — the file
 * exists by then, so both spellings resolve together and the loser fails in
 * {@link requireRecordingSession} rather than silently mixing takes.
 *
 * The singleton is per install bundle, not per machine: `stateFileForBundle`
 * gives each install its own record and autospawn takes a free port. Across
 * that boundary there is nothing — two installs recording the same
 * (project_root, name) hold two of these maps and cannot see each other, so
 * each believes its own session is live while the other truncates and appends.
 * What still holds is {@link writeFlowFile}'s temp-file swap: each write stays
 * whole, but a lost update is not prevented.
 */
const recordings = new Map<string, RecordingSession>();

/**
 * Serializes every mutation of ONE flow file: an append, the reset+register a
 * `flow-start-recording` performs, and the read+clear a `flow-finish-recording`
 * performs. Each is a read/await/write straddling at least one microtask, and
 * Express dispatches tool calls concurrently, so without this two of them
 * interleave and one silently loses.
 *
 * Keyed by the flow path, NOT by the session object: a restart *replaces* the
 * session, so a lock the session owned could not exclude the very operation
 * that supersedes it — the restart would truncate the file while an append from
 * the discarded take was mid-flight, and that step would land in the new take.
 *
 * Per file, not global: two recordings write two different files and must not
 * queue behind each other.
 */
const flowFileLocks = new Map<string, Promise<unknown>>();

async function withFlowLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(flowFileLocks, key, fn);
}

/**
 * Run `fn` with exclusive access to one flow file. Exported so the tools whose
 * critical section spans more than an append — `flow-start-recording`'s
 * truncate-then-register, `flow-finish-recording`'s read-then-clear — hold the
 * same lock that {@link appendStepToFlow} takes.
 */
export async function withFlowFileLock<T>(
  projectRoot: string,
  name: string,
  fn: () => Promise<T>
): Promise<T> {
  return withFlowLock(await resolveFlowKey(projectRoot, name), fn);
}

/**
 * Leak backstop only. Sessions are small and auto-spawned servers idle out
 * after 30 min, but a long-lived server could accumulate recordings an agent
 * started and never finished. Well past any realistic concurrent-agent count,
 * so an eviction should never be something an agent observes — and if it is,
 * the next append fails loudly ({@link requireRecordingSession}, or
 * {@link assertSessionStillLive} for one already in flight) rather than writing
 * into a recording the server has forgotten.
 */
export const MAX_RECORDINGS = 32;

/**
 * Stamp a session as most-recently-used. A counter rather than `Date.now()`:
 * sessions touched inside one millisecond would tie, and the eviction scan's
 * tie-break is map insertion order — which can drop the session touched most
 * recently while keeping one never touched at all.
 */
let touchSeq = 0;
function touch(): number {
  return ++touchSeq;
}

function evictIfOverCapacity(): void {
  while (recordings.size > MAX_RECORDINGS) {
    let oldestKey: string | undefined;
    let oldestSeq = Infinity;
    for (const [key, session] of recordings) {
      if (session.lastTouchedSeq < oldestSeq) {
        oldestSeq = session.lastTouchedSeq;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) return;
    // The device is free at once; its status bar is restored in the background.
    void releaseRecordingDevices(recordings.get(oldestKey)!);
    recordings.delete(oldestKey);
  }
}

interface RecordingSessionInit {
  name: string;
  projectRoot: string;
  persist: FlowPersistMode;
  filePath: string;
  flow: FlowFile;
  runner?: RecordingSession["runner"];
  binding?: DeviceBinding;
  lanes?: RecordingSession["lanes"];
}

/**
 * Begin a recording, replacing the session live on the same key (a re-record
 * of the same flow, which discards the earlier take). Returns the new session.
 */
export async function startRecordingSession(init: RecordingSessionInit): Promise<RecordingSession> {
  const key = await resolveFlowKey(init.projectRoot, init.name);
  const session: RecordingSession = { ...init, key, lastTouchedSeq: touch() };
  recordings.set(key, session);
  // Before the eviction below can drop it: from here on, the session releases its devices.
  for (const device of recordingDevices(session)) ownRecordingDevice(device);
  evictIfOverCapacity();
  return session;
}

export async function getRecordingSession(
  projectRoot: string,
  name: string
): Promise<RecordingSession | undefined> {
  return recordings.get(await resolveFlowKey(projectRoot, name));
}

/**
 * Every live recording. Feeds the not-found error message, which names only
 * the caller's own project; `steps` is carried for tests and diagnostics.
 */
export function listActiveRecordings(): { name: string; projectRoot: string; steps: number }[] {
  return [...recordings.values()].map((s) => ({
    name: s.name,
    projectRoot: s.projectRoot,
    steps: s.flow.steps.length,
  }));
}

/**
 * The live recording that writes one of `files`, which name one e2e test file:
 * its canonical path on this host, and over a link the client's paths. A
 * session matches by its key ({@link resolveFlowKey}) and by
 * {@link RecordingSession.filePath}, the path its caller spelled.
 */
export function recordingOfFile(files: readonly string[]): RecordingSession | undefined {
  for (const session of recordings.values()) {
    if (files.includes(session.key) || files.includes(session.filePath)) return session;
  }
  return undefined;
}

export async function requireRecordingSession(
  projectRoot: string,
  name: string
): Promise<RecordingSession> {
  const session = await getRecordingSession(projectRoot, name);
  if (!session) {
    // Name what is live so the agent can self-correct: with concurrent
    // recordings the usual cause is a typo in `name` or the wrong
    // `project_root`. Only this project's recordings are named; the others are
    // counted, because a tool-server bound beyond loopback is shared by
    // unrelated callers whose flow names and absolute project paths are not
    // this caller's to see.
    const active = listActiveRecordings();
    // Normalize both roots (path.join), or a caller spelling its own root with
    // a trailing slash is told its live recording is in "another project" —
    // degrading the message in exactly the case it exists to diagnose.
    const hereDir = getFlowsDir(projectRoot);
    const here = active.filter((r) => getFlowsDir(r.projectRoot) === hereDir);
    const elsewhere = active.length - here.length;
    const others = elsewhere > 0 ? ` (plus ${elsewhere} in other projects)` : "";
    const activeList = here.length
      ? `${here.map((r) => `"${r.name}"`).join(", ")}${others}`
      : `none in this project${others}`;
    // Do NOT tell the agent to just call flow-start-recording. This message is
    // reached when the key was never started, but equally when a take was
    // finished or dropped by the MAX_RECORDINGS backstop — where the flow file
    // on disk is fully populated while no session owns it. flow-start-recording
    // truncates unconditionally, so the advice that recovers the never-started
    // case destroys the others. Same doctrine as
    // {@link assertSessionStillLive}, which faces the identical ambiguity.
    throw new FailureError(
      `No active recording for e2e test "${name}" in ${projectRoot}. ` +
        `If you have not started it yet, call e2e-start-recording — but note it ` +
        `truncates, so if ${getFlowPath(projectRoot, name)} already holds a take you ` +
        `want (finished, or interrupted by a restart), copy it aside or record under ` +
        `a fresh name instead. Active recordings: ${activeList}.`,
      {
        error_code: FAILURE_CODES.FLOW_NO_ACTIVE_RECORDING,
        failure_stage: "flow_require_recording",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  // The key is the file's identity, so a session found under it may have been
  // registered under a DIFFERENT spelling of that one file. Handing it over
  // would risk silently enrolling this caller in someone else's take: its steps
  // would land in a file it never addressed, under a prerequisite it never
  // declared, and its finish would report the other agent's steps as its own.
  // (A root spelled with a trailing slash is not one of these — `getFlowPath`
  // normalizes both sides before they are compared.)
  //
  // Which of two situations this is cannot be told from here, so the message
  // asserts neither: EITHER the same caller respelling its own root or name —
  // nothing truncated, the take live and intact — OR another caller's restart,
  // which did truncate. Naming the second as fact sent a caller in the first
  // situation to abandon a healthy recording. Both recover the same way: use
  // the spelling the session is registered under.
  const asked = getFlowPath(projectRoot, name);
  const held = getFlowPath(session.projectRoot, session.name);
  if (asked !== held) {
    throw new FailureError(
      `Recording of "${name}" in ${projectRoot} is not registered under that spelling — ${held} ` +
        `and ${asked} are the same file on this filesystem (a symlink, or a case-insensitive ` +
        `volume), and the live take on it is registered as "${session.name}" in ` +
        `${session.projectRoot}. If that is your own recording spelled another way, re-address ` +
        `it exactly as you passed it to e2e-start-recording — the take is intact and still ` +
        `recording. If it is another caller's, their e2e-start-recording truncated yours; ` +
        `record under a name that resolves to its own file rather than restarting here, which ` +
        `would destroy their take in turn.`,
      {
        error_code: FAILURE_CODES.FLOW_NO_ACTIVE_RECORDING,
        failure_stage: "flow_recording_key_aliased",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  session.lastTouchedSeq = touch();
  for (const device of recordingDevices(session)) touchRecordingDevice(device);
  return session;
}

/**
 * Retire a finished recording, by the key the session actually HOLDS rather
 * than a fresh resolution of its spelling — the same choice
 * {@link appendStepToFlow} makes. A key that moved under the session (a
 * symlinked flow file whose target went away mid-recording) re-resolves to
 * something this map does not hold, so the delete would miss silently: the
 * finish reports success while the session stays live, unfinishable, and
 * holding the key against its own restart.
 */
export function clearRecordingSession(session: RecordingSession): Promise<void> {
  recordings.delete(session.key);
  return releaseRecordingDevices(session);
}

/** Mark a step line on `device` of a recording as the last one run, by any recording. */
export function stepLineRan(device: RecordingDevice): void {
  if (device.runner) device.runner.ranSeq = touch();
}

/**
 * The run state of the live recording whose last step line ran on `deviceId`,
 * the recording that ran a step line last when several are bound to it.
 */
export function recordingRunStateOn(deviceId: string): RecordingRunState | undefined {
  const key = claimKey(deviceId);
  let latest: RecordingSession["runner"];
  const runners = [...recordings.values()].flatMap((s) => recordingDevices(s).map((d) => d.runner));
  for (const runner of runners) {
    if (
      runner &&
      claimKey(runner.state.device.id) === key &&
      runner.ranSeq > (latest?.ranSeq ?? -1)
    ) {
      latest = runner;
    }
  }
  return latest?.state;
}

export function __resetRecordingsForTesting(): void {
  recordings.clear();
  flowFileLocks.clear();
  keyResolutions.clear();
  __resetRecordingDevicesForTesting();
}

/**
 * How many flow files currently have a lock entry. Test-only: the map's
 * self-cleanup has no other observable effect, so nothing else can tell a
 * released lock from a retained one.
 */
export function __flowFileLockCountForTesting(): number {
  return flowFileLocks.size;
}

/**
 * A chromium `launch` target: a filesystem path to the Electron app (bare
 * string) or a path plus extra CLI args. Unlike iOS/Android/Vega (an
 * OS-installed app id relaunched in place), chromium is booted from this path,
 * so it must exist on the tool-server host; a relative path resolves against
 * the ROOT flow file's canonical (symlink-resolved) directory.
 */
type ChromiumLaunch = string | { path: string; args?: string[] };

/**
 * An installed-app `launch` target: an app id (bare string) or the app id in
 * `app` with what it starts with. `args` are the arguments passed to the app
 * process at launch (`ios` and `macos`). `url` is the deep link the app starts
 * with, as its launch URL (`ios`, `android` and `native`). The parser allows
 * each field only under those keys ({@link APP_LAUNCH_FIELDS}).
 */
type AppLaunch = string | { app: string; args?: string[]; url?: string };

/**
 * The app a `launch` step starts from scratch. A bare string applies to every
 * platform; the map targets a specific id per platform (chromium takes a path —
 * see {@link ChromiumLaunch}), and `ios`, `android`, `native` and `macos` may
 * carry launch args or a URL ({@link AppLaunch}).
 * `native` is a shared id for the installed-app platforms (ios/android/vega/macos),
 * overridden by a specific `ios`/`android`/`vega`/`macos` key as a whole entry:
 * nothing of the `native` entry carries over. A flow that BEGINS with a `launch`
 * step is standalone; one that doesn't is a fragment.
 */
export type Launch =
  | string
  | {
      native?: AppLaunch;
      ios?: AppLaunch;
      android?: AppLaunch;
      vega?: string;
      macos?: AppLaunch;
      chromium?: ChromiumLaunch;
    };

/** Axis + sense a `scroll-to` step scrolls in to reveal its target. */
export type ScrollDirection = "up" | "down" | "left" | "right";

/**
 * Direction of a `swipe` — the FINGER's travel, the opposite sense of
 * `scroll-to`'s content direction: `swipe: left` reveals what is to the right.
 */
export type SwipeDirection = "up" | "down" | "left" | "right";

/**
 * A resolved gesture target as a step stores it: an element selector or a raw
 * normalized point. The point form is act-only, so only the gesture directives
 * carry targets; the observation directives store bare selectors.
 */
export type GestureTarget = { selector: FlowSelector } | { x: number; y: number };

/**
 * A selector as a flow step carries it: the shared {@link Selector} plus an
 * internal `loose` flag, set when the selector came from bare-string sugar
 * (`tap: foo`). A loose selector resolves identifier-first, then falls back to
 * text (label/value), so a hand-written `foo` matches `testID="foo"` as well as
 * visible text. The flag is honored only by the flow runner (`flow-actions.ts`)
 * and never serialized as a field — the YAML spelling carries it exactly (bare
 * string ⇔ loose, map ⇔ strict; `selectorToYaml`/`parseSelector` are inverses)
 * — and it is never forwarded into a tool's input.
 *
 * The relational slots re-narrow to FlowSelector so the flag survives at every
 * nesting level: a map selector is itself always strict, but its scope may be a
 * bare string (`within: profile-card`), and that level keeps the fallback. Only
 * a bare string can be loose and it carries no relation of its own, so a loose
 * level is always a LEAF of the relation tree — the runner's alternative
 * expansion relies on this shape.
 *
 * `any` is the universal selector (CSS `*`): no own constraint, so the parser
 * accepts it only paired with a relation. The match engine needs no field for
 * it — a selector with no own fields already matches every node — so it stays
 * on this flow-side type and is dropped before the engine sees the selector
 * (see `selectorAlternatives`).
 */
export type FlowSelector = Omit<Selector, "has" | "within" | "after" | "next"> & {
  loose?: boolean;
  any?: boolean;
  /**
   * Which of several matches the selector names: the position, from 0, in the
   * list of matches it names equally well, in reading order (the list a
   * recording prints when it refuses a step for several matches). Applied
   * last, after the own fields, the scopes, and the states. A map selector's
   * own key only, never inside a scope. Version 3 files only.
   */
  index?: number;
  has?: FlowSelector;
  within?: FlowSelector;
  after?: FlowSelector;
  next?: FlowSelector;
};

/**
 * The state fields of a selector map, in the order a selector prints them. A
 * state narrows which matches count; it does not name an element.
 */
export const SELECTOR_STATES = ["selected", "checked", "disabled"] as const;
type SelectorState = (typeof SELECTOR_STATES)[number];

/**
 * The selector keys that came with version 3. The iOS simulator runner of an
 * older file (`version-2/`) would drop them and match another element.
 */
const VERSION_3_SELECTOR_KEYS = [...SELECTOR_STATES, "has", "text.equals", "index"] as const;
type Version3SelectorKey = (typeof VERSION_3_SELECTOR_KEYS)[number];

/**
 * Filled by {@link parseSelector} with the version 3 keys its selectors carry:
 * parseFlow clears it, parses, and reads it, all synchronously, to refuse them
 * in an older file.
 */
let parsedVersion3Keys = new Set<Version3SelectorKey>();

/**
 * The selector itself plus every selector nested in its relation tree. Used by
 * whole-chain checks (the `when` guard's secret-placeholder scan) so a
 * constraint buried in a scope is treated exactly like one in the target's own
 * fields.
 */
function selectorTree(sel: FlowSelector): FlowSelector[] {
  const out: FlowSelector[] = [];
  const walk = (s: FlowSelector): void => {
    out.push(s);
    for (const relation of SELECTOR_RELATIONS) {
      const nested = s[relation];
      if (nested !== undefined) walk(nested);
    }
  };
  walk(sel);
  return out;
}

/**
 * The platforms a `when: { platform: … }` condition can name — derived from
 * {@link LAUNCH_PLATFORMS} so the parser's runtime check and this type cannot
 * drift. Narrower than `SelectablePlatform`, which a RUN is selected
 * with: a guard is authored text, and `ios-remote` is not writable.
 */
type WhenPlatform = (typeof LAUNCH_PLATFORMS)[number];

/**
 * The guard of a `when:` block: either a UI condition — the await/assert
 * condition-as-key shapes, evaluated with the short assert grace so a skipped
 * block adds no await-sized dead wait to a clean run — or `platform`, a static
 * per-run test against the resolved device.
 */
export type WhenCondition =
  | {
      kind: "ui";
      condition: WaitCondition;
      selector: FlowSelector;
      expectedText?: string;
      textMatch?: TextMatchMode;
    }
  | { kind: "platform"; platform: WhenPlatform }
  | { kind: "output"; check: OutputCheck };

export type FlowStep =
  | { kind: "tool"; name: string; args: Record<string, unknown>; delayMs?: number }
  | { kind: "echo"; message: string }
  | { kind: "launch"; app: Launch }
  // `flow` is the as-written YAML path, resolved against the containing file's directory.
  | { kind: "run"; flow: string }
  | { kind: "when"; condition: WhenCondition; steps: FlowStep[] }
  // The steps run on the device the test's `devices:` declares under the name `device`.
  | { kind: "device"; device: string; steps: FlowStep[] }
  | {
      kind: "tap";
      selector?: FlowSelector;
      x?: number;
      y?: number;
      times?: number;
      // Only the non-default right button is ever stored: absent is the left
      // one, so parse/serialize stay exact inverses (as `times: 1` is absent).
      button?: "right";
      // Nonempty, unique modifier keys in MACOS_MODIFIERS order.
      modifiers?: MacosModifier[];
    }
  | { kind: "long-press"; selector?: FlowSelector; x?: number; y?: number; duration?: number }
  | {
      kind: "swipe";
      from?: GestureTarget;
      direction?: SwipeDirection;
      to?: GestureTarget;
      by?: { x?: number; y?: number };
      // Only the non-default `false` (momentum-free) is ever stored: absent is
      // the natural flinging swipe, so parse/serialize stay exact inverses.
      momentum?: boolean;
      duration?: number;
    }
  | { kind: "type"; into: FlowSelector; text: string; clear?: boolean; submit?: boolean }
  | {
      kind: "await";
      condition: WaitCondition;
      selector: FlowSelector;
      expectedText?: string;
      textMatch?: TextMatchMode;
      timeout?: number;
    }
  | {
      kind: "assert";
      condition: WaitCondition;
      selector: FlowSelector;
      expectedText?: string;
      textMatch?: TextMatchMode;
    }
  /**
   * Screen READINESS: the UI tree has content, and neither it nor the rendered
   * pixels are still changing. Spelled `await: { idle: true }` — the only
   * condition that takes no selector, because stillness is a property of the
   * whole screen. There is no `assert` form: stillness is inherently a wait.
   */
  | { kind: "idle"; timeout?: number; stableFor?: number }
  | { kind: "wait"; ms: number }
  | {
      kind: "scroll-to";
      target: FlowSelector;
      direction: ScrollDirection;
      within?: FlowSelector;
      /** Where each increment goes down, instead of the point the runner picks. */
      from?: GestureTarget;
    }
  | { kind: "pinch"; selector?: FlowSelector; scale: number }
  | { kind: "rotate"; selector?: FlowSelector; by: number }
  /**
   * Fold or unfold a foldable simulator: exactly one of `posture` and `angle`.
   * The `fold` tool's own contract; the runner dispatches it to that tool.
   */
  | { kind: "fold"; posture?: FoldPosture; angle?: number }
  /**
   * Change device-wide settings with the `system-settings` tool: at least one
   * setting, each value valid for its key (`settingsSchema`), in the order
   * written.
   */
  | { kind: "system-settings"; settings: Record<string, unknown> }
  | { kind: "snapshot"; name: string; maxMismatch?: number; cropOn?: FlowSelector }
  | { kind: "script"; path: string; timeout?: number; env?: FlowEnv }
  /** `assert: { output: PATH, … }`: a check on a script's output, with no device. */
  | { kind: "output-check"; check: OutputCheck };

/** Environment values a `script` step's process receives, by variable name. */
export type FlowEnv = Record<string, string>;

const FOLD_POSTURES = ["closed", "half-open", "open"] as const;
type FoldPosture = (typeof FOLD_POSTURES)[number];

function isFoldPosture(value: unknown): value is FoldPosture {
  return typeof value === "string" && (FOLD_POSTURES as readonly string[]).includes(value);
}

export const RUNTIME_KINDS = ["mobile", "tv"] as const;
export type FlowRuntimeKind = (typeof RUNTIME_KINDS)[number];

/** The targets a flow supports. The keys are ANDed; `ios` covers a remote simulator. */
export type FlowRequires = {
  platform?: WhenPlatform[];
  runtimeKind?: FlowRuntimeKind;
};

export type FlowFile = {
  /** Fragments only: documented entry-state contract. "" when unset. */
  executionPrerequisite: string;
  /** Absent when the flow runs on any target. */
  requires?: FlowRequires;
  /** Default values of the test's vars. Absent when the file sets none. */
  vars?: FlowVars;
  /**
   * The devices a multi-device test drives, by name, each with the targets it
   * accepts. A `device:` block runs its steps on one of them. Absent for a test
   * on one device, which uses {@link requires} instead.
   */
  devices?: Record<string, FlowRequires>;
  steps: FlowStep[];
  /**
   * Steps that run after {@link steps} whatever their outcome, unless the run
   * was cancelled. Absent when the file sets none.
   */
  shutdown?: FlowStep[];
};

/**
 * The literal child steps of a block directive, or undefined for a leaf step.
 *
 * The single predicate for "this step has authored children". Four readers
 * expand a block that will NOT execute into skip lines, so a report keeps one
 * line per authored step no matter where the run ended: `execSteps`' hard-stop,
 * device-free and cancellation gates, plus `reportBlockSkipped` recursing into a
 * nested block. The fifth is the upload preflight's walk, where a block it
 * cannot see hides a nested `run:`, `script:` or `snapshot` from validation. The last two,
 * `flowRequiresDevice` and `flowScopesDevice` (flow-device.ts), read children to
 * resolve the flow's device decisions from a block's body — dead while `when`
 * is the only block kind, and the guard against a later one.
 *
 * Those sites used to ask `kind === "when"` directly, so a second block
 * directive would have had to remember every one of them and a forgotten site
 * would drop a whole block from the report or preflight silently. Now the kinds
 * come from {@link BLOCK_DIRECTIVE_KEYS} — the same list the PARSER exempts
 * from the single-key sibling check.
 */
export function blockSteps(step: FlowStep): FlowStep[] | undefined {
  return isBlockStep(step) ? (step.steps satisfies FlowStep[]) : undefined;
}

/**
 * Narrow a step to the kinds {@link BLOCK_DIRECTIVE_KEYS} lists. `Extract` is
 * what makes the list load-bearing: {@link blockSteps}' `.steps` typechecks only
 * while EVERY listed kind's step type carries children, and the `satisfies`
 * there pins them to a REQUIRED `steps` — an optional one types as
 * `FlowStep[] | undefined`, which the return type alone would accept while every
 * reader sees a childless leaf.
 */
export function isBlockStep(step: FlowStep): step is BlockStep {
  return isBlockDirectiveKey(step.kind);
}

export function precedesLeadingLaunch(step: FlowStep): boolean {
  switch (step.kind) {
    // Settings such as `language` reach an app only when it starts, so
    // `system-settings` belongs before the launch.
    case "echo":
    case "script":
    case "output-check":
    case "system-settings":
      return true;
    // A guard that does not read the screen, around steps that all precede the
    // launch, so a cross-platform test can set a platform-only setting first.
    case "when":
      return step.condition.kind !== "ui" && step.steps.every(precedesLeadingLaunch);
    case "device":
      return step.steps.every(precedesLeadingLaunch);
    case "launch":
    case "run":
    case "tool":
    case "tap":
    case "long-press":
    case "swipe":
    case "type":
    case "await":
    case "assert":
    case "idle":
    case "wait":
    case "scroll-to":
    case "pinch":
    case "rotate":
    case "fold":
    case "snapshot":
      return false;
    default: {
      const unclassified: never = step;
      void unclassified;
      return false;
    }
  }
}

/**
 * A flow is standalone iff it BEGINS by launching an app — the first step a
 * launch cannot sit behind ({@link precedesLeadingLaunch}) is a `launch`, also
 * the first such step of a leading `device:` block. Such a flow controls its
 * own start state, so it must not declare an `executionPrerequisite`.
 * Everything else is a fragment.
 */
function isE2eFlow(flow: FlowFile): boolean {
  return leadsWithLaunch(flow.steps);
}

function leadsWithLaunch(steps: FlowStep[]): boolean {
  const first = steps.find((s) => !precedesLeadingLaunch(s));
  return first?.kind === "device" ? leadsWithLaunch(first.steps) : first?.kind === "launch";
}

/**
 * Resolve the launch app id for a platform, or null when none is declared. For
 * ios/android/vega/macos a specific key wins, else the shared `native` id. For
 * chromium this returns the app *path* (never `native`) — chromium booters want
 * {@link chromiumLaunchSpec}, which also carries the CLI args.
 *
 * The platform is read as an authoring key ({@link authoringPlatform}), so a
 * remote simulator uses the flow's `ios` entry.
 */
export function appIdForPlatform(launch: Launch | undefined, platform: string): string | null {
  if (launch === undefined) return null;
  if (typeof launch === "string") return launch;
  if (platform === "chromium") {
    const c = launch.chromium;
    if (c === undefined) return null;
    return typeof c === "string" ? c : c.path;
  }
  const entry = appLaunchEntry(launch, platform);
  if (entry === undefined) return null;
  return typeof entry === "string" ? entry : entry.app;
}

/**
 * The installed-app entry a launch map holds for a device platform: its own
 * key, else `native`, as a whole.
 */
function appLaunchEntry(launch: Exclude<Launch, string>, platform: string): AppLaunch | undefined {
  const key = launchEntryKey(launch, platform);
  return key === undefined ? undefined : (launch as Record<string, AppLaunch | undefined>)[key];
}

/** The key of the entry {@link appLaunchEntry} picks, or undefined for Chromium. */
function launchEntryKey(launch: Exclude<Launch, string>, platform: string): string | undefined {
  const key = authoringPlatform(platform);
  if (key === "chromium") return undefined;
  const own = Object.hasOwn(launch, key)
    ? (launch as Record<string, AppLaunch | undefined>)[key]
    : undefined;
  return own !== undefined ? key : "native";
}

/**
 * The deep link the entry {@link appIdForPlatform} picks for `platform` starts
 * the app with, or undefined when it declares none.
 */
export function appLaunchUrl(launch: Launch | undefined, platform: string): string | undefined {
  if (launch === undefined || typeof launch === "string") return undefined;
  const entry = appLaunchEntry(launch, platform);
  return entry !== undefined && typeof entry !== "string" ? entry.url : undefined;
}

/**
 * The launch args an ios or macos `{ app, args }` entry declares, or undefined
 * when it declares none (a bare-string launch, a bare id, or no such key).
 */
export function appLaunchArgs(
  launch: Launch | undefined,
  key: "ios" | "macos"
): string[] | undefined {
  if (launch === undefined || typeof launch === "string") return undefined;
  const entry = launch[key];
  return entry !== undefined && typeof entry !== "string" ? entry.args : undefined;
}

/**
 * Resolve the chromium launch spec (app path + optional CLI args) a `launch`
 * step declares, or null when it declares no chromium target. A bare-string
 * launch (applies to every platform) is treated as the app path.
 */
export function chromiumLaunchSpec(
  launch: Launch | undefined
): { path: string; args?: string[] } | null {
  if (launch === undefined) return null;
  if (typeof launch === "string") return { path: launch };
  const c = launch.chromium;
  if (c === undefined) return null;
  return typeof c === "string" ? { path: c } : { path: c.path, args: c.args };
}

/**
 * A selector in YAML is sugared: a bare string is shorthand for
 * `{ text: <string> }`, and the full `{ text?, id?, role? }` map is still
 * accepted for identifier/role locators. The map form spells the internal
 * `identifier` field `id`; `identifier` is accepted on parse as an alias (so
 * existing flow files keep working) but serialization always emits `id`.
 *
 * In any selector slot, `text` may also be a regex matcher map —
 * `{ text: { matches: '<pattern>' } }` — matched against each node's own
 * label/value (internal `textMatches`): unanchored, case-sensitive, validated
 * at parse. In action ranking a pattern that consumes a node's whole
 * label/value counts as an exact match. Or an exact matcher map —
 * `{ text: { equals: '<text>' } }` (internal `textEquals`, version 3 files
 * only) — that the node's own label or value equals as a text check's `equals`
 * compares.
 *
 * A map selector may also carry relational scopes, the geometric readings of
 * the CSS combinators (flow trees are flat — see the `Selector` type), each
 * taking a full nested selector (bare-string sugar included) that may nest
 * further:
 *   - `has: <selector>` — CSS `:has()`: the element's frame holds the frame of
 *     a distinct element matching the scope, e.g.
 *     `{ id: task-row, has: { text: "Buy milk" } }`. Version 3 files only.
 *   - `within: <selector>` — CSS descendant: the element's frame sits inside
 *     the frame of a distinct element matching the scope,
 *     e.g. `{ text: "Delete", within: { id: "settings-card" } }`.
 *   - `after: <selector>` — CSS `~`: the element follows a distinct match in
 *     reading order, e.g. `{ role: Button, after: { text: "Danger zone" } }`.
 *   - `next: <selector>` — CSS `+`: as `after`, narrowed to the NEAREST
 *     follower, e.g. `{ role: Switch, next: { text: "Wi-Fi" } }`.
 *
 * `any: true` is the CSS `*` universal selector — no own constraint, so it is
 * accepted only alongside a relation, and never alongside `text`/`id`/`role`.
 */
type YamlSelector =
  | string
  | (Omit<
      Selector,
      "identifier" | "text" | "textMatches" | "textEquals" | "has" | "within" | "after" | "next"
    > & {
      id?: string;
      any?: boolean;
      index?: number;
      text?: string | { matches: string } | { equals: string };
      has?: YamlSelector;
      within?: YamlSelector;
      after?: YamlSelector;
      next?: YamlSelector;
    });

/**
 * A gesture target: an element (selector, possibly a bare string) or a raw
 * normalized point `{ x, y }`. Only the point-acting directives (`tap`,
 * `long-press`, `swipe`) accept the point form — a point can be acted on but
 * not observed — so the observing directives keep taking {@link YamlSelector}.
 */
type YamlTarget = YamlSelector | { x: number; y: number };

/**
 * A tap targets an element or a raw point. The options form nests the target
 * under `on` so option keys never mix with target fields:
 * `{ on: <target>, times: 2 }` is a double-tap, `{ on: <target>, button: right }`
 * a right-click, `{ on: <target>, modifiers: [command] }` a Command-click.
 */
type TapBody =
  YamlTarget | { on: YamlTarget; times?: number; button?: "right"; modifiers?: MacosModifier[] };

/**
 * A `swipe` body: a bare direction (`swipe: left`) or the options form. The
 * travel is exactly one of `direction` (semantic preset), `to` (endpoint
 * target), or `by` (signed relative delta); `from` anchors the start and
 * defaults to the direction's standard start point, or screen centre. An
 * unanchored `by` too large to fit from the centre slides its whole start→end
 * segment on-screen rather than truncating the delta (see runSwipe).
 * `momentum` defaults to true; `duration` is the travel time in milliseconds,
 * bounded by {@link SWIPE_MIN_DURATION_MS} and {@link SWIPE_MAX_DURATION_MS}.
 */
type SwipeBody =
  | SwipeDirection
  | {
      from?: YamlTarget;
      direction?: SwipeDirection;
      to?: YamlTarget;
      by?: { x?: number; y?: number };
      momentum?: boolean;
      duration?: number;
    };

/**
 * The condition of an `await`/`assert` step — the condition is the key, not a
 * separate `condition:` field:
 *   - `{ visible: "Account" }`            ← exists/visible/hidden take a selector
 *   - `{ visible: { text: { matches: '^x: \d+$' } } }`  ← regex text selector
 *   - `{ text: { in: "Taps:", contains: "Taps: 0" } }`  ← substring check
 *   - `{ text: { in: "Taps:", equals: "Taps: 0" } }`    ← exact-text check
 *   - `{ text: { in: "total", matches: 'Total: \$\d+' } }` ← regex check
 * Only `await` takes an optional `timeout` sibling key (milliseconds):
 *   - `{ visible: "Account", timeout: 10000 }`
 * An `assert` carrying one is rejected at parse: a check that needs time to
 * become true is a wait, spelled `await`.
 */
type YamlWaitCondition =
  | { exists: YamlSelector }
  | { visible: YamlSelector }
  | { hidden: YamlSelector }
  | { text: { in: YamlSelector; contains: string } }
  | { text: { in: YamlSelector; equals: string } }
  | { text: { in: YamlSelector; matches: string } };

type YamlTextWaitCondition = Extract<YamlWaitCondition, { text: unknown }>;

/**
 * The one condition that takes no selector. It shares the `await:` key with
 * {@link YamlWaitCondition} but is deliberately NOT part of that union — a step
 * body carries either a selector condition or this one, never a mix — so it is
 * parsed by {@link parseIdleFields}.
 */
type YamlIdleCondition = { idle: true; stableFor?: number; timeout?: number };

/** `scroll-to` body: a bare target (scrolls down), or a map with options. */
type YamlScrollBody =
  | YamlSelector
  | { target: YamlSelector; direction?: ScrollDirection; within?: YamlSelector; from?: YamlTarget };

/**
 * A `when:` guard body: exactly one UI condition key (the await/assert shapes,
 * no `timeout` — evaluation always uses the assert grace) or `{ platform }`.
 * Deriving the UI arm from {@link YamlWaitCondition} keeps the two in lockstep,
 * since the guard is parsed by the same parseWaitFields as await/assert.
 * `timeout` stays out by construction — the await step type adds it as a
 * sibling key, not here.
 */
type YamlWhenBody = YamlWaitCondition | { platform: WhenPlatform } | YamlOutputCheck;

/** `{ output: PATH, <test>: <expected> }`. */
type YamlOutputCheck = { output: string } & Record<string, unknown>;

type YamlStep =
  | { echo: string }
  | { launch: Launch }
  | { run: string }
  | { when: YamlWhenBody; steps: YamlStep[] }
  | { device: string; steps: YamlStep[] }
  | { tool: string; args?: Record<string, unknown>; delayMs?: number }
  | { tap: TapBody }
  | { "long-press": YamlTarget | { on: YamlTarget; duration?: number } }
  | { swipe: SwipeBody }
  | { type: { into: YamlSelector; text: string; clear?: boolean; submit?: boolean } }
  | { await: (YamlWaitCondition & { timeout?: number }) | YamlIdleCondition }
  | { assert: YamlWaitCondition | YamlOutputCheck }
  | { wait: number }
  | { "scroll-to": YamlScrollBody }
  | { pinch: { on?: YamlSelector; scale: number } }
  | { rotate: { on?: YamlSelector; by: number } }
  | { fold: YamlFoldBody }
  | { "system-settings": Record<string, unknown> }
  | { snapshot: string | { name: string; maxMismatch?: number; cropOn?: YamlSelector } }
  | { script: { path: string; timeout?: number; env?: FlowEnv } };

type YamlFoldBody = FoldPosture | number | { posture?: FoldPosture; angle?: number };

type YamlFlowFile = {
  version?: number;
  devices?: Record<
    string,
    { platform?: WhenPlatform | WhenPlatform[]; runtimeKind?: FlowRuntimeKind } | null
  >;
  requires?: { platform?: WhenPlatform | WhenPlatform[]; runtimeKind?: FlowRuntimeKind };
  executionPrerequisite?: string;
  vars?: FlowVars;
  steps: YamlStep[];
  shutdown?: YamlStep[];
};

/**
 * Sugar a selector for YAML output: a LOOSE text-only selector collapses to a
 * bare string (`{ text: "Login", loose: true }` → `"Login"`); everything else —
 * including a strict `{ text }` — keeps the map form. `parseSelector` is the
 * exact inverse (bare string ⇒ loose, map ⇒ strict). Collapsing a strict text
 * selector too would promote it to loose on re-parse, sending it through the
 * identifier-first fallback it was never verified against — e.g. a
 * recorded `{ text: "Save" }` hijacked by a `testID="save"` elsewhere on
 * screen.
 */
export function selectorToYaml(sel: FlowSelector): YamlSelector {
  // `parseSelector` accepts a closed key set, so anything else serializes into a
  // flow the parser refuses - or, on the bare-string path below, is lost silently.
  const unknown = Object.keys(sel).filter((key) => !WRITABLE_SELECTOR_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new Error(
      `Cannot serialize e2e test selector: ${describeUnknownKeys(unknown, WRITABLE_SELECTOR_KEYS)} - ` +
        `allowed keys: ${WRITABLE_SELECTOR_KEYS.join(", ")}.`
    );
  }

  // YAML has a single `text` slot — a literal string, a `{ matches }` map, or
  // an `{ equals }` map — so emitting one would drop the others and change the
  // selector's AND semantics. Reject this internal-only combination at the
  // boundary instead of quietly weakening the selector.
  const textFields = (["text", "textMatches", "textEquals"] as const).filter(
    (field) => sel[field] !== undefined
  );
  if (textFields.length > 1) {
    throw new Error(
      "Cannot serialize e2e test selector without losing constraints: " +
        `${textFields.map((f) => `\`${f}\``).join(" and ")} are set, but e2e test YAML can ` +
        'represent only one `text` constraint (a literal string, `{ matches: "<regex>" }`, or ' +
        '`{ equals: "<text>" }`). Use one form of text matching.'
    );
  }
  if (
    sel.textEquals !== undefined &&
    (typeof sel.textEquals !== "string" || !hasVisibleText(sel.textEquals))
  ) {
    throw new Error(
      "Cannot serialize e2e test selector: `textEquals` must contain at least one visible character."
    );
  }

  // Both spellings parse back through selectorSchema's visible-text
  // constraint, so guard the serialization boundary too: an empty or
  // invisible-only text value (icon-font Private Use Area glyphs, zero-width
  // characters) would produce YAML that DISPLAYS as an empty selector and that
  // this function's inverse rejects. A parsed selector never holds one; a
  // hand-built selector fails loudly instead of writing a flow no one can read
  // or replay.
  if (sel.text !== undefined && (typeof sel.text !== "string" || !hasVisibleText(sel.text))) {
    throw new Error(
      "Cannot serialize e2e test selector: `text` must contain at least one visible character " +
        "(icon-font/private-use and zero-width characters render as nothing). Select by " +
        "identifier or role, or use a coordinate tap."
    );
  }

  // The parser's two `any` rules are invariants of the YAML spelling, not of
  // this type, so a hand-built selector can violate them — and would serialize
  // to a flow file that `parseFlow` then refuses, which for a recorder means
  // the failure lands on a LATER step (every append re-parses the whole file).
  // Fail where the bad selector was built.
  const scopeCount = SELECTOR_RELATIONS.filter((relation) => sel[relation] !== undefined).length;
  if (sel.any !== undefined) {
    if (sel.any !== true) {
      throw new Error(
        "Cannot serialize e2e test selector: `any` is the universal selector and takes only `true` — " +
          "omit it to select by text/id/role."
      );
    }
    if (textFields.length > 0 || sel.identifier || sel.role) {
      throw new Error(
        "Cannot serialize e2e test selector: `any` already matches every element, so it cannot be " +
          "combined with text/id/role — keep one or the other."
      );
    }
    if (scopeCount === 0) {
      throw new Error(
        "Cannot serialize e2e test selector: `any` matches every element on screen, so it needs a " +
          `scope (${ANY_SCOPES}) to narrow what it selects.`
      );
    }
    if (sel.has !== undefined) {
      throw new Error(`Cannot serialize e2e test selector: ${ANY_HAS_REFUSAL}.`);
    }
  } else if (scopeCount > 0 && textFields.length === 0 && !sel.identifier && !sel.role) {
    throw new Error(
      `Cannot serialize e2e test selector: a scope (${SELECTOR_RELATIONS.join("/")}) only narrows ` +
        "where to look — the selector still needs its own text/id/role naming what to find " +
        (sel.has === undefined ? "there, or `any: true` for any element." : "there.")
    );
  }

  // The parser takes a whole number from 0, on the outer selector only.
  if (sel.index !== undefined && !isSelectorIndex(sel.index)) {
    throw new Error("Cannot serialize e2e test selector: `index` must be a whole number from 0.");
  }
  if (SELECTOR_RELATIONS.some((relation) => sel[relation]?.index !== undefined)) {
    throw new Error(
      "Cannot serialize e2e test selector: `index` goes on the outer selector, not inside a scope."
    );
  }

  // Bare-string YAML is the only spelling that carries `loose`. A map is
  // necessarily strict, so a loose selector with any additional/alternative
  // field cannot round-trip.
  if (
    sel.loose &&
    (sel.text === undefined ||
      sel.textMatches !== undefined ||
      sel.textEquals !== undefined ||
      sel.identifier !== undefined ||
      sel.role !== undefined ||
      sel.any !== undefined ||
      sel.index !== undefined ||
      SELECTOR_STATES.some((state) => sel[state] !== undefined) ||
      SELECTOR_RELATIONS.some((relation) => sel[relation] !== undefined))
  ) {
    const incompatible = [
      sel.textMatches !== undefined ? "textMatches" : undefined,
      sel.textEquals !== undefined ? "textEquals" : undefined,
      sel.identifier !== undefined ? "identifier" : undefined,
      sel.role !== undefined ? "role" : undefined,
      sel.any !== undefined ? "any" : undefined,
      sel.index !== undefined ? "index" : undefined,
      ...SELECTOR_STATES.map((state) => (sel[state] !== undefined ? state : undefined)),
      ...SELECTOR_RELATIONS.map((relation) => (sel[relation] !== undefined ? relation : undefined)),
    ].filter((field): field is string => field !== undefined);
    throw new Error(
      "Cannot serialize loose e2e test selector without changing its meaning: bare-string YAML " +
        "can represent only a loose text-only selector" +
        (incompatible.length > 0 ? `; incompatible fields: ${incompatible.join(", ")}` : "") +
        "."
    );
  }

  if (
    sel.loose &&
    sel.text !== undefined &&
    sel.identifier === undefined &&
    sel.role === undefined
  ) {
    return sel.text;
  }
  // YAML spells the identifier field `id` (parseSelector maps it back), and the
  // internal `textMatches` and `textEquals` fields spell `text: { matches }`
  // and `text: { equals }`. A relational scope recurses — each level keeps its
  // own bare-string/map spelling.
  const {
    loose: _loose,
    any,
    identifier,
    textMatches,
    textEquals,
    selected,
    checked,
    disabled,
    index,
    has,
    within,
    after,
    next,
    ...rest
  } = sel;
  const states = { selected, checked, disabled };
  const scopes = { has, within, after, next };
  const out: Exclude<YamlSelector, string> = { ...rest };
  if (any) out.any = true;
  if (textMatches !== undefined) out.text = { matches: textMatches };
  if (textEquals !== undefined) out.text = { equals: textEquals };
  if (identifier !== undefined) out.id = identifier;
  for (const state of SELECTOR_STATES) {
    if (states[state] !== undefined) out[state] = states[state];
  }
  if (index !== undefined) out.index = index;
  for (const relation of SELECTOR_RELATIONS) {
    const scope = scopes[relation];
    if (scope !== undefined) out[relation] = selectorToYaml(scope);
  }
  return out;
}

// C0, DEL and C1.
// eslint-disable-next-line no-control-regex
const INLINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f]/g;
const INLINE_SHORT: Record<string, string> = {
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\f": "\\f",
  "\r": "\\r",
};

/**
 * A value going inline into a one-line label, with its control characters
 * spelled the way JSON spells them: a raw newline in a selector field splits a
 * report step across two lines, and a raw escape byte repaints the reader's
 * terminal. ONLY the control characters — a backslash in a regex source or an
 * identifier is content, and doubling it would print a pattern nobody could
 * copy back into the .yaml.
 */
export function escapeInline(value: string): string {
  return value.replace(
    INLINE_UNSAFE,
    (c) => INLINE_SHORT[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/**
 * Render a selector for a human-readable message (failure reasons, recording
 * warnings). The internal `loose` flag is dropped.
 */
export function describeSelector(s: FlowSelector): string {
  // Split off the non-string members before Object.entries so the remaining
  // values are all strings; the scopes render separately below.
  const {
    loose: _loose,
    any,
    selected,
    checked,
    disabled,
    index,
    has,
    within,
    after,
    next,
    ...rest
  } = s;
  const states = { selected, checked, disabled };
  const scopes = { has, within, after, next };
  const fields = Object.entries(rest)
    // `identifier` is spelled `id` in flow YAML — print the spelling the flow
    // file uses. A regex matcher prints in /slashes/ so it can't be misread as
    // a literal, and an exact matcher as `text==` so it can't be misread as a
    // substring.
    .map(([k, v]) =>
      k === "textMatches"
        ? `text=/${escapeInline(String(v))}/`
        : k === "textEquals"
          ? `text==${escapeInline(JSON.stringify(String(v)))}`
          : `${k === "identifier" ? "id" : k}=${escapeInline(JSON.stringify(String(v)))}`
    )
    .join(" ");
  // The universal selector prints as CSS spells it, so a relation-only target
  // never renders as an empty string.
  const parts = [any ? "*" : undefined, fields || undefined].filter((p) => p !== undefined);
  // A state is a boolean, which prints bare: `checked=true`.
  for (const state of SELECTOR_STATES) {
    if (states[state] !== undefined) parts.push(`${state}=${states[state]}`);
  }
  if (index !== undefined) parts.push(`index=${index}`);
  // Each scope renders after the fields, parenthesized so a nested scope's own
  // fields can't be misread as the target's, and labelled with the YAML key.
  for (const relation of SELECTOR_RELATIONS) {
    const scope = scopes[relation];
    if (scope !== undefined) parts.push(`${relation} (${describeSelector(scope)})`);
  }
  return parts.join(" ");
}

/**
 * Render a text condition's comparator and expectation for reports. Literal
 * expectations use JSON quoting plus `escapeInline` so embedded quotes,
 * backslashes and control characters stay unambiguous; regex patterns use
 * slash delimiters so they cannot be mistaken for literals. Failure prose asks
 * for the infinitive verb form (`wanted to contain/equal/match`), step targets
 * for the YAML mode names (`contains/equals/matches`).
 */
export function describeTextExpectation(
  expectedText: string | undefined,
  textMatch: TextMatchMode | undefined,
  verbForm: "mode" | "infinitive" = "mode"
): string {
  const expected = expectedText ?? "";
  const mode = textMatch ?? "contains";
  switch (mode) {
    case "contains":
      return `${verbForm === "infinitive" ? "contain" : mode} ${escapeInline(JSON.stringify(expected))}`;
    case "equals":
      return `${verbForm === "infinitive" ? "equal" : mode} ${escapeInline(JSON.stringify(expected))}`;
    case "matches":
      return `${verbForm === "infinitive" ? "match" : mode} /${escapeInline(expected)}/`;
  }
}

/**
 * Preserve the selected text comparator when converting to YAML. The explicit
 * switch makes a new TextMatchMode a compile error here instead of silently
 * serializing it as `contains`.
 */
function textWaitToYaml(
  selector: YamlSelector,
  expectedText: string | undefined,
  textMatch: TextMatchMode | undefined
): YamlTextWaitCondition {
  const expected = expectedText ?? "";
  const mode = textMatch ?? "contains";
  switch (mode) {
    case "contains":
      return { text: { in: selector, contains: expected } };
    case "equals":
      return { text: { in: selector, equals: expected } };
    case "matches":
      return { text: { in: selector, matches: expected } };
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unsupported text match mode: ${exhaustive}`);
    }
  }
}

/** Sugar a gesture target (`tap`/`long-press`/`swipe`) for YAML output, rejecting
 * internal states that would serialize to a flow the parser cannot read back. */
function targetToYaml(step: { selector?: FlowSelector; x?: number; y?: number }): YamlTarget {
  const hasPointField = step.x !== undefined || step.y !== undefined;
  if (step.selector !== undefined) {
    if (hasPointField) {
      throw new Error(
        "Cannot serialize e2e test gesture target: use a selector or x/y coordinates, not both"
      );
    }
    return selectorToYaml(step.selector);
  }
  if (typeof step.x !== "number" || typeof step.y !== "number") {
    throw new Error(
      "Cannot serialize e2e test gesture target: a coordinate target needs numeric x and y"
    );
  }
  if (!(step.x >= 0 && step.x <= 1) || !(step.y >= 0 && step.y <= 1)) {
    throw new Error(
      "Cannot serialize e2e test gesture target: coordinates are normalized 0–1 fractions of the screen, not pixels"
    );
  }
  return { x: step.x, y: step.y };
}

/** Serialize a swipe's `from`/`to`, adding the unknown-key check parseTarget
 * applies to a coordinate target. It cannot live in targetToYaml: `tap` and
 * `long-press` hand that the whole FlowStep, whose own keys are legitimate
 * there. */
function swipeTargetToYaml(target: GestureTarget, label: string): YamlTarget {
  const yaml = targetToYaml(target);
  // Read the coordinate/selector split off targetToYaml's verdict, so the two
  // cannot drift on which shape a target is.
  if (
    typeof yaml !== "string" &&
    "x" in yaml &&
    !Object.keys(target).every((key) => key === "x" || key === "y")
  ) {
    throw new Error(`Cannot serialize e2e test ${label}: a coordinate target takes only { x, y }`);
  }
  return yaml;
}

/**
 * The tap/swipe boundary, not a magnitude policy: a travel-vector magnitude
 * under the platform recognizers' slop (~8dp Android, ~10pt iOS) is read as a
 * tap. One conservative NORMALIZED floor, because the flow layer has no point
 * dimensions to convert the physical slop with: 0.03 sits at or just above the
 * slop on the narrowest axis of any phone, at the cost of over-rejecting a thin
 * band of deliverable travel on longer axes.
 */
export const SWIPE_MIN_TRAVEL = 0.03;

/**
 * The same boundary on the TIME axis: gesture-swipe interpolates one move per
 * ~16ms frame, so a sub-floor duration leaves the content too few of them to
 * track the travel and it overshoots by multiples (0.6 of the screen at 16ms
 * moves iOS 14343px, against 1247px at the default 300ms). The overshoot decays
 * with the frame count rather than switching off, so this is an envelope, not a
 * cliff. 150ms is also the wall clock `momentum: false`'s ease-out needs to read
 * as a stop rather than a flick; a genuinely sub-floor flick belongs in a raw
 * `tool: gesture-swipe` step.
 */
const SWIPE_MIN_DURATION_MS = 150;

/**
 * The other end of the same axis, about cost rather than fidelity: the dispatch
 * is one real 16ms sleep per frame with the finger held down, so `duration` is
 * wall clock the run spends and wall clock the device spends under a touch
 * nothing can cancel from outside. `duration: 1e21` cleared every other check
 * and never returned. 10s is the envelope MAX_DERIVED_ROTATE_MS already sets for
 * one continuous gesture, an order of magnitude above the 300ms default.
 */
const SWIPE_MAX_DURATION_MS = 10_000;

/**
 * The same ceiling on `long-press.duration`: a held finger costs wall clock
 * whether it travels or not. Written as the swipe bound because on Chromium it
 * IS that bound - a long-press dispatches `gesture-drag` with from == to - so
 * the two cannot drift without the flow parsing clean and then dying inside the
 * registry on one platform. Bounded at parse so the author hears about it at
 * authoring time, on every platform.
 */
const LONG_PRESS_MAX_DURATION_MS = SWIPE_MAX_DURATION_MS;

/** Serialize a relative swipe delta without producing a body parseSwipeBy would
 * reject - FlowStep is also constructed programmatically, where the optional-axis
 * type is not enough. */
function swipeByToYaml(by: { x?: number; y?: number }): { x?: number; y?: number } {
  const keys = Object.keys(by);
  if (keys.some((key) => key !== "x" && key !== "y")) {
    throw new Error("Cannot serialize e2e test swipe.by: accepts only x and y");
  }

  const axes = (["x", "y"] as const).filter((axis) => by[axis] !== undefined);
  if (axes.length === 0) {
    throw new Error("Cannot serialize e2e test swipe.by: needs at least one of x or y");
  }

  const result: { x?: number; y?: number } = {};
  for (const axis of axes) {
    const value = by[axis]!;
    if (!Number.isFinite(value) || value === 0 || value < -1 || value > 1) {
      throw new Error(
        `Cannot serialize e2e test swipe.by.${axis}: must be a non-zero fraction of the screen between -1 and 1`
      );
    }
    result[axis] = value;
  }
  // Match parseSwipeBy and gate the COMBINED travel on its vector magnitude, so
  // serialize accepts exactly what parse accepts.
  const magnitude = Math.hypot(result.x ?? 0, result.y ?? 0);
  if (magnitude < SWIPE_MIN_TRAVEL) {
    throw new Error(
      `Cannot serialize e2e test swipe.by: travels only ${magnitude} — below the minimum swipe travel of ${SWIPE_MIN_TRAVEL} — a travel that small is a tap, not a swipe`
    );
  }
  return result;
}

/** Display spelling of a relative swipe delta (`x=-0.31, y=0.2`), shared by the
 * run report's stepTarget and the recording summary so the two never disagree on
 * it. The summary appends an options tail the report's target does not carry. */
export function swipeByLabel(by: { x?: number; y?: number }): string {
  return (["x", "y"] as const)
    .filter((axis) => by[axis] !== undefined)
    .map((axis) => `${axis}=${by[axis]}`)
    .join(", ");
}

function isPositiveMs(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0;
}

/** Serialize a positive millisecond option without producing YAML that the
 * corresponding parser rejects when a FlowStep is constructed in code. */
function positiveMsToYaml(value: number, label: string): number {
  if (!isPositiveMs(value)) {
    throw new Error(`Cannot serialize e2e test ${label}: needs a positive number of milliseconds`);
  }
  return value;
}

/** Serialize a swipe's travel time against both duration bounds, so serialize
 * accepts exactly what parseSwipe accepts. */
function swipeDurationToYaml(value: number): number {
  const duration = positiveMsToYaml(value, "swipe.duration");
  if (duration < SWIPE_MIN_DURATION_MS) {
    throw new Error(
      `Cannot serialize e2e test swipe.duration: only ${duration}ms — below the minimum swipe duration of ${SWIPE_MIN_DURATION_MS}ms — that leaves too few 16ms frames for the content to track the travel it was given, so it overshoots instead of landing on it`
    );
  }
  if (duration > SWIPE_MAX_DURATION_MS) {
    throw new Error(
      `Cannot serialize e2e test swipe.duration: ${duration}ms - above the maximum swipe duration of ${SWIPE_MAX_DURATION_MS}ms - the step would hold a finger on the screen for exactly that long, one dispatched frame per 16ms`
    );
  }
  return duration;
}

/** Serialize a long-press hold time against its ceiling, so serialize accepts
 * exactly what parseLongPress accepts. */
function longPressDurationToYaml(value: number): number {
  const duration = positiveMsToYaml(value, "long-press.duration");
  if (duration > LONG_PRESS_MAX_DURATION_MS) {
    throw new Error(
      `Cannot serialize e2e test long-press.duration: ${duration}ms - above the maximum long-press duration of ${LONG_PRESS_MAX_DURATION_MS}ms - the step would hold a finger down for exactly that long`
    );
  }
  return duration;
}

/** Sugar an await/assert step into the condition-as-key YAML body. */
function waitToYaml(
  condition: WaitCondition,
  selector: FlowSelector,
  expectedText: string | undefined,
  textMatch: TextMatchMode | undefined,
  timeoutMs: number | undefined
): YamlWaitCondition & { timeout?: number } {
  const sel = selectorToYaml(selector);
  let body: YamlWaitCondition & { timeout?: number };
  switch (condition) {
    case "exists":
      body = { exists: sel };
      break;
    case "visible":
      body = { visible: sel };
      break;
    case "hidden":
      body = { hidden: sel };
      break;
    case "text":
      body = textWaitToYaml(sel, expectedText, textMatch);
      break;
  }
  if (timeoutMs !== undefined) body.timeout = positiveMsToYaml(timeoutMs, "await.timeout");
  return body;
}

/**
 * Sugar an `idle` step back under its `await:` key. Optional fields are emitted
 * only when set, so `await: { idle: true }` round-trips unchanged.
 */
function idleToYaml(step: Extract<FlowStep, { kind: "idle" }>): YamlStep {
  const body: YamlIdleCondition = { idle: true };
  if (step.stableFor !== undefined) body.stableFor = step.stableFor;
  if (step.timeout !== undefined) body.timeout = step.timeout;
  return { await: body };
}

function toYamlStep(step: FlowStep): YamlStep {
  switch (step.kind) {
    case "echo":
      return { echo: step.message };
    case "idle":
      return idleToYaml(step);
    case "launch":
      return { launch: step.app };
    case "run":
      return { run: step.flow };
    case "when": {
      const when: YamlWhenBody =
        step.condition.kind === "platform"
          ? { platform: step.condition.platform }
          : step.condition.kind === "output"
            ? outputCheckToYaml(step.condition.check)
            : waitToYaml(
                step.condition.condition,
                step.condition.selector,
                step.condition.expectedText,
                step.condition.textMatch,
                undefined
              );
      return { when, steps: step.steps.map(toYamlStep) };
    }
    case "device":
      return { device: step.device, steps: step.steps.map(toYamlStep) };
    case "tap": {
      // Parsing strips default options, so a plain tap serializes as just its target.
      const target = targetToYaml(step);
      if (step.times === undefined && step.button === undefined && step.modifiers === undefined) {
        return { tap: target };
      }
      return {
        tap: {
          on: target,
          ...(step.times !== undefined ? { times: step.times } : {}),
          ...(step.button !== undefined ? { button: step.button } : {}),
          ...(step.modifiers !== undefined ? { modifiers: [...step.modifiers] } : {}),
        },
      };
    }
    case "long-press": {
      const target = targetToYaml(step);
      return {
        "long-press":
          step.duration !== undefined
            ? { on: target, duration: longPressDurationToYaml(step.duration) }
            : target,
      };
    }
    case "swipe": {
      // FlowStep can be built outside the parser, so enforce the exactly-one
      // travel invariant before the direction sugar below drops the other fields.
      const travels = (["direction", "to", "by"] as const).filter((key) => step[key] !== undefined);
      if (travels.length !== 1) {
        throw new Error(
          "Cannot serialize e2e test swipe: needs exactly one of direction, to, or by"
        );
      }

      // Same reason, and before the sugar below: that sugar and the body builder
      // both test against `false` only, so `momentum: 0` would serialize to the
      // momentum the author asked to turn off.
      if (step.momentum !== undefined && typeof step.momentum !== "boolean") {
        throw new Error("Cannot serialize e2e test swipe.momentum: must be true or false");
      }

      // A direction with no other field round-trips to the bare sugar
      // (`swipe: left`). Any `momentum` but the explicit `false` counts as no
      // field, matching parseSwipe's normalization of `momentum: true` to absent.
      if (
        step.direction !== undefined &&
        step.from === undefined &&
        step.to === undefined &&
        step.by === undefined &&
        step.momentum !== false &&
        step.duration === undefined
      ) {
        return { swipe: step.direction };
      }
      const body: Exclude<SwipeBody, SwipeDirection> = {};
      if (step.from !== undefined) body.from = swipeTargetToYaml(step.from, "swipe.from");
      if (step.direction !== undefined) body.direction = step.direction;
      if (step.to !== undefined) body.to = swipeTargetToYaml(step.to, "swipe.to");
      if (step.by !== undefined) body.by = swipeByToYaml(step.by);
      if (step.momentum === false) body.momentum = false;
      if (step.duration !== undefined) body.duration = swipeDurationToYaml(step.duration);
      return { swipe: body };
    }
    case "type": {
      const body: { into: YamlSelector; text: string; clear?: boolean; submit?: boolean } = {
        into: selectorToYaml(step.into),
        text: step.text,
      };
      if (step.clear === true) body.clear = true;
      // `submit` defaults to true; only serialize the explicit opt-out.
      if (step.submit === false) body.submit = false;
      return { type: body };
    }
    case "await":
      return {
        await: waitToYaml(
          step.condition,
          step.selector,
          step.expectedText,
          step.textMatch,
          step.timeout
        ),
      };
    case "assert":
      return {
        assert: waitToYaml(
          step.condition,
          step.selector,
          step.expectedText,
          step.textMatch,
          undefined
        ),
      };
    case "output-check":
      return { assert: outputCheckToYaml(step.check) };
    case "wait":
      return { wait: step.ms };
    case "scroll-to": {
      // The parser refuses it: each swipe changes which match a number names.
      if (step.target.index !== undefined) {
        throw new Error("Cannot serialize e2e test step: scroll-to.target takes no `index`.");
      }
      const target = selectorToYaml(step.target);
      // Sugar the common case back to a bare target: default direction, no container.
      if (typeof target === "string" && step.direction === "down" && !step.within && !step.from) {
        return { "scroll-to": target };
      }
      return {
        "scroll-to": {
          target,
          direction: step.direction,
          ...(step.within ? { within: selectorToYaml(step.within) } : {}),
          ...(step.from ? { from: swipeTargetToYaml(step.from, "scroll-to.from") } : {}),
        },
      };
    }
    case "pinch":
      // Canonical spelling puts `on` before `scale` (key order is preserved).
      return {
        pinch: step.selector
          ? { on: selectorToYaml(step.selector), scale: step.scale }
          : { scale: step.scale },
      };
    case "rotate":
      // Canonical key order puts `on` before `by` (key order is preserved).
      return {
        rotate: step.selector
          ? { on: selectorToYaml(step.selector), by: step.by }
          : { by: step.by },
      };
    case "fold": {
      // The bare form: parseFold takes exactly one of posture and angle (and
      // accepts the map spelling), so every parsed step comes back bare; the
      // map is only for a step that breaks that invariant.
      if (step.posture !== undefined && step.angle === undefined) return { fold: step.posture };
      if (step.angle !== undefined && step.posture === undefined) return { fold: step.angle };
      const body: Exclude<YamlFoldBody, FoldPosture | number> = {};
      if (step.posture !== undefined) body.posture = step.posture;
      if (step.angle !== undefined) body.angle = step.angle;
      return { fold: body };
    }
    case "system-settings":
      return { "system-settings": { ...step.settings } };
    case "snapshot": {
      // A name-only snapshot sugars to a bare string.
      if (step.maxMismatch === undefined && step.cropOn === undefined) {
        return { snapshot: step.name };
      }
      const body: { name: string; maxMismatch?: number; cropOn?: YamlSelector } = {
        name: step.name,
      };
      if (step.maxMismatch !== undefined) body.maxMismatch = step.maxMismatch;
      if (step.cropOn !== undefined) body.cropOn = selectorToYaml(step.cropOn);
      return { snapshot: body };
    }
    case "script": {
      const body: { path: string; timeout?: number; env?: FlowEnv } = { path: step.path };
      if (step.timeout !== undefined) body.timeout = step.timeout;
      if (step.env) body.env = step.env;
      return { script: body };
    }
    case "tool": {
      const y: { tool: string; args?: Record<string, unknown>; delayMs?: number } = {
        tool: step.name,
      };
      if (Object.keys(step.args).length > 0) y.args = step.args;
      if (step.delayMs !== undefined) y.delayMs = step.delayMs;
      return y;
    }
    default: {
      const unserialized: never = step;
      void unserialized;
      throw new Error(
        `internal: no YAML spelling for step kind "${(unserialized as FlowStep).kind}"`
      );
    }
  }
}

// Ceiling on how much of the offending entry a diagnostic echoes. The entry is
// not always a hand-authored flow step: a mistyped `run:` path can select any
// in-project YAML file, and this message travels verbatim into
// StepReport.reason — which `argent flow run` prints to stdout and
// flowRunToMcpContent emits into the agent's context — so an unbounded render
// would ship that file's values (multi-KB payloads, secrets) to both surfaces.
// 200 chars still shows a genuine flow entry in full.
const MAX_ENTRY_RENDER_CHARS = 200;

// One character of an escaped render: an escape sequence or a code point. The
// cap counts these, so a cut halves neither.
const RENDERED_CHAR = /\\u[0-9a-f]{4}|\\?[\s\S]/gu;

function renderEntry(raw: unknown): string {
  // A cyclic YAML alias materializes as a cyclic object — JSON.stringify would
  // throw and mask the validation message. It also returns the *value*
  // `undefined` for an omitted key (an absent `in:`/`into:`), a case its
  // declared `string` return type hides, and renders `.inf`/`.nan` as `null`.
  let rendered: string;
  try {
    rendered = typeof raw === "number" ? String(raw) : (JSON.stringify(raw) ?? String(raw));
  } catch {
    rendered = "[cyclic entry]";
  }
  const chars = escapeInline(rendered).match(RENDERED_CHAR) ?? [];
  if (chars.length <= MAX_ENTRY_RENDER_CHARS) return chars.join("");
  const elided = chars.length - MAX_ENTRY_RENDER_CHARS;
  return `${chars.slice(0, MAX_ENTRY_RENDER_CHARS).join("")}…(+${elided} chars)`;
}

function entryError(raw: unknown, detail: string): FailureError {
  return new FailureError(`Unrecognized e2e test entry (${detail}): ${renderEntry(raw)}`, {
    error_code: FAILURE_CODES.FLOW_ENTRY_UNRECOGNIZED,
    failure_stage: "flow_file_parse_step",
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

function badEntry(raw: unknown, detail: string): never {
  throw entryError(raw, detail);
}

/**
 * Parse a positive millisecond value at the YAML boundary. The finite check
 * matters: YAML `.inf` parses to a number, which would leave the gesture or
 * wait unbounded.
 */
function parsePositiveMs(raw: unknown, entry: unknown, label: string, example: string): number {
  if (!isPositiveMs(raw)) {
    badEntry(entry, `${label} needs a positive number of milliseconds (e.g. \`${example}\`)`);
  }
  return raw;
}

/** Validate a regex pattern at the YAML boundary and report its flow context. */
function validatePattern(raw: unknown, pattern: string, where: string): void {
  try {
    new RegExp(pattern);
  } catch (err) {
    badEntry(
      raw,
      `${where} \`matches\` is not a valid regular expression: ${escapeInline(err instanceof Error ? err.message : String(err))}`
    );
  }
}

// Optimal-string-alignment distance: Levenshtein plus adjacent transposition
// (`roel` → `role` counts 1, not 2 — the dominant typo class). Inputs are
// option keys, so the simple row-based table is fine.
function editDistance(a: string, b: string): number {
  let prevPrev = new Array<number>(b.length + 1);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d = Math.min(d, prevPrev[j - 2]! + 1);
      }
      curr[j] = d;
    }
    [prevPrev, prev, curr] = [prev, curr, prevPrev];
  }
  return prev[b.length]!;
}

/** The allowed key an unknown key most plausibly misspells, or null. */
function closestKey(key: string, allowed: readonly string[]): string | null {
  const threshold = (candidate: string) => Math.max(1, Math.floor(candidate.length / 3));
  // A candidate whose length is further off than the widest threshold cannot
  // be suggested, so skip it: a long pasted key would otherwise cost a full
  // edit distance per candidate.
  const widest = Math.max(0, ...allowed.map(threshold));
  const lower = key.toLowerCase();
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    if (Math.abs(key.length - candidate.length) > widest) continue;
    const d = editDistance(lower, candidate.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  // Only suggest a typo-sized distance — `z` is not a misspelling of `id`.
  return best !== null && bestDistance <= threshold(best) ? best : null;
}

function describeUnknownKeys(unknown: string[], allowed: readonly string[]): string {
  const listed = unknown.map((k) => {
    const hint = closestKey(k, allowed);
    return hint ? `\`${k}\` (did you mean \`${hint}\`?)` : `\`${k}\``;
  });
  return `unknown key${unknown.length > 1 ? "s" : ""} ${listed.join(", ")}`;
}

/** The accepted shape of a `tool:` step, for messages that cannot name the tool. */
const TOOL_STEP_TEMPLATE = "{ tool: <tool name>, args: { ... } } (args is optional)";

function isPlainMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** "a mapping", "a list", ...: what a YAML value is, for a message that refuses it. */
function valueKind(value: unknown): string {
  if (value === null || value === undefined) return "no value";
  if (value === "") return "an empty string";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a mapping";
  if (typeof value === "boolean") return "true or false";
  return `a ${typeof value}`;
}

/** Whether `delayMs` is absent, a number, or a string that holds one. */
function isDelayValue(value: unknown): boolean {
  if (value === undefined || value === null || typeof value === "number") return true;
  return typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value));
}

/**
 * `value` as one line of flow-style YAML, or null when it does not fit in
 * `MAX_ENTRY_RENDER_CHARS`. A string with a tab or a line break is double
 * quoted: plain style would keep the raw character, which then reads back as
 * a different value or breaks the line.
 */
function flowYaml(value: unknown): string | null {
  let rendered: string;
  try {
    const doc = new YamlDocument(value);
    yamlVisit(doc, {
      Scalar(_, node) {
        // eslint-disable-next-line no-control-regex
        if (typeof node.value === "string" && /[\u0000-\u001f\u007f]/.test(node.value)) {
          node.type = "QUOTE_DOUBLE";
        }
      },
    });
    rendered = escapeInline(doc.toString({ collectionStyle: "flow", lineWidth: 0 }).trim());
  } catch {
    return null;
  }
  return rendered.length <= MAX_ENTRY_RENDER_CHARS ? rendered : null;
}

/**
 * The `tool:` step its sender most likely meant, in flow style: rebuilt from
 * their own values when `tool:` is a mapping that names the tool under `tool`
 * or `name` (the nesting every other directive uses), else the template.
 */
function toolStepShape(r: { tool: unknown; args?: unknown; delayMs?: unknown }): string {
  const inner = r.tool;
  if (!isPlainMapping(inner)) return TOOL_STEP_TEMPLATE;
  const nameKey = ["tool", "name"].find((k) => typeof inner[k] === "string" && inner[k] !== "");
  if (nameKey === undefined) return TOOL_STEP_TEMPLATE;
  const { [nameKey]: name, args: innerArgs, delayMs: innerDelay, ...rest } = inner;
  // Arguments that are there but not a mapping cannot be rebuilt; say where
  // they go rather than print a step without them.
  const argsGiven = [r.args, innerArgs].some((a) => a !== undefined && a !== null);
  if (argsGiven && !isPlainMapping(r.args) && !isPlainMapping(innerArgs)) {
    const shown = flowYaml(name);
    return shown === null ? TOOL_STEP_TEMPLATE : `{ tool: ${shown}, args: { ... } }`;
  }
  const args = isPlainMapping(r.args)
    ? r.args
    : isPlainMapping(innerArgs)
      ? innerArgs
      : Object.keys(rest).length > 0
        ? rest
        : undefined;
  const delayMs = r.delayMs ?? innerDelay;
  const step = {
    tool: name,
    ...(args !== undefined && { args }),
    ...(delayMs !== undefined && delayMs !== null && isDelayValue(delayMs) && { delayMs }),
  };
  return flowYaml(step) ?? TOOL_STEP_TEMPLATE;
}

/**
 * The tools a `tool:` step can name here, as `/tools` lists them: a tool behind
 * a flag that is off, or hidden by `hideWhen`, reads as not found, so no
 * suggestion may reveal it.
 */
export function callableToolIds(registry: Pick<Registry, "getSnapshot" | "getTool">): string[] {
  return registry.getSnapshot().tools.filter((id) => isToolExposed(registry.getTool(id)));
}

/**
 * Why a `tool:` step names no tool, with the tool its sender most likely meant
 * among `callable`: the name without an MCP client's `mcp__<server>__` prefix,
 * in another case, misspelled, or followed by the arguments. e2e-check and the
 * current runner give this same text (the frozen version 1 and 2 runner does not).
 */
export function unknownToolMessage(name: string, callable: readonly string[]): string {
  const notFound = `Tool "${escapeInline(name)}" not found`;
  const guess = (candidate: string): string | null => {
    const bare = candidate.replace(/^mcp__.+?__/, "");
    const hit = closestKey(bare, callable);
    if (hit === null || bare.length >= 5) return hit;
    // One changed letter turns a short name into another word: `hold` is not
    // a misspelling of `fold`. A short name keeps a hint for another case, a
    // dropped letter (`shak`) or two swapped ones (`fodl`).
    const [a, b] = [bare.toLowerCase(), hit.toLowerCase()];
    if (a === b) return hit;
    if (a.length !== b.length)
      return a.length >= 4 && Math.abs(a.length - b.length) === 1 ? hit : null;
    const diff = [...a].flatMap((c, i) => (c === b[i] ? [] : [i]));
    return diff.length === 2 && diff[1] === diff[0]! + 1 && a[diff[0]!] === b[diff[1]!]
      ? hit
      : null;
  };
  const whole = guess(name.trim());
  if (whole !== null) return `${notFound} (did you mean "${whole}"?)`;
  // `keyboard {"text":"hi"}`: the recorder's own `recorded` line spells a
  // tool step this way, so it gets copied back as the name.
  const lead = /^(\S+?)(?:\s|[{(])/.exec(name.trim());
  const leadTool = lead ? guess(lead[1]!) : null;
  if (leadTool === null) return notFound;
  let shape = `{ tool: ${leadTool}, args: { ... } }`;
  try {
    const parsed: unknown = yamlParse(name.trim().slice(lead![1]!.length));
    if (isPlainMapping(parsed)) shape = toolStepShape({ tool: { tool: leadTool, args: parsed } });
  } catch {
    // Not YAML: the template stands.
  }
  return `${notFound}. \`tool\` takes only the tool name "${leadTool}"; its arguments go in \`args\`: ${shape}`;
}

/**
 * Reject keys outside `allowed` in a directive body / selector map. Flows are
 * hand-authored YAML with no extensible bodies, so an unrecognized key is a
 * typo — dropping it silently would apply the default instead (`directon: up`
 * scrolling down) and surface later as a misleading runtime failure.
 */
function rejectUnknownKeys(
  raw: unknown,
  body: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  {
    named = allowed,
    hint,
  }: {
    /** The keys the message lists, when not `allowed`. */
    named?: readonly string[];
    /** Said after the list: always, or when an unknown key is one of `keys`. */
    hint?: KeyHint | readonly KeyHint[];
  } = {}
): void {
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length === 0) return;
  const hints = (hint === undefined ? [] : "text" in hint ? [hint] : hint).filter(
    (h) => h.keys === undefined || unknown.some((k) => h.keys!.includes(k))
  );
  badEntry(
    raw,
    `${where} has ${describeUnknownKeys(unknown, named)} — allowed keys: ${named.join(", ")}` +
      hints.map((h) => `. ${h.text}`).join("")
  );
}

/** A sentence {@link rejectUnknownKeys} adds: always, or when an unknown key is one of `keys`. */
interface KeyHint {
  keys?: readonly string[];
  text: string;
}

// Keys a selector map accepts: the schema fields plus the YAML `id` spelling
// (`identifier` stays accepted as its parse-only alias), the `any` universal
// marker, and the relational scopes.
const SELECTOR_KEYS: readonly string[] = [
  "text",
  "id",
  "identifier",
  "role",
  "any",
  ...SELECTOR_STATES,
  "index",
  ...SELECTOR_RELATIONS,
];

// Every field of {@link FlowSelector}, kept exact by `Record`. Deliberately not
// SELECTOR_KEYS: `id` is the YAML-only spelling of `identifier`, so an in-memory
// selector carrying it is junk the match engine ignores.
const WRITABLE_SELECTOR_KEYS = Object.keys({
  text: true,
  textMatches: true,
  textEquals: true,
  identifier: true,
  role: true,
  any: true,
  loose: true,
  selected: true,
  checked: true,
  disabled: true,
  index: true,
  has: true,
  within: true,
  after: true,
  next: true,
} satisfies Record<keyof FlowSelector, true>);

/**
 * Total scopes one selector may carry, counted across its whole relation TREE
 * rather than down a single branch. A size bound, not a depth bound, because
 * each level can open four branches: capping depth alone still admits 4^depth
 * scopes, and the runner's loose-alternative expansion is exponential in the
 * number of bare-string scopes (`selectorAlternatives`), so a few hundred bytes
 * of YAML could exhaust the heap before a single tree read. Bounding the count
 * bounds the depth too, so this also defuses the cyclic YAML alias
 * (`&s { text: x, within: *s }`) the yaml library materializes as a cyclic
 * object. Hand-authored selectors carry one or two scopes.
 */
const MAX_SELECTOR_SCOPES = 6;

// Each element around the anchor holds it (the screen, the list, the row), and
// `any` takes the first in reading order: the outermost, which the several-
// matches check counts as one with the row inside it.
const ANY_HAS_REFUSAL =
  "`any: true` with `has` matches every element around the anchor, the screen and the " +
  "list too — name the container by its id, text, or role instead";

// The scopes an `any: true` selector can take.
const ANY_SCOPES = SELECTOR_RELATIONS.filter((relation) => relation !== "has").join("/");

// The keys of a text matcher map, `text: { <key>: … }`.
const TEXT_MATCHER_KEYS: readonly string[] = ["equals", "matches"];

// The selector text forms, for a refusal that a `text` value or a key beside it
// caused: where an agent reaches for `textMatch` or `contains`, this is the
// spelling that works.
const TEXT_MATCHER_FORMS =
  "A selector's text takes a plain string for a case-insensitive substring (text: Follow), " +
  "{ equals: <text> } for the whole text (text: { equals: Follow }), " +
  "or { matches: '<regex>' } for a pattern";

// The keys an author writes beside a selector's text, or beside a condition,
// when reaching for an exact match: `textMatch` is `await-ui-element`'s.
const TEXT_FORM_HINT = {
  keys: ["textMatch", "equals", "contains", "matches", "exact"],
  text: TEXT_MATCHER_FORMS,
};

// The keys an author writes for one of several matches.
const INDEX_KEY_HINT = {
  keys: ["nth", "first", "last", "position"],
  text:
    "To take one of several matches, add `index`: its position from 0 in reading order " +
    "(index: 1 is the second)",
};

/** Whether `value` is an `index` the parser takes: a whole number from 0. */
function isSelectorIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseSelector(
  raw: unknown,
  where: string,
  budget: { scopes: number } = { scopes: MAX_SELECTOR_SCOPES },
  // A scope (`has`, `within`, `after`, `next`) of another selector, which takes no `index`.
  scoped = false
): FlowSelector {
  if (budget.scopes < 0) {
    badEntry(
      raw,
      `${where}: a selector carries more than ${MAX_SELECTOR_SCOPES} scopes (${SELECTOR_RELATIONS.join("/")}) in total — check for a cyclic YAML alias (\`&s { …, within: *s }\`)`
    );
  }
  // Bare-string sugar: a string is shorthand for a text selector, marked
  // `loose` so the runner tries the identifier locator first and falls back to
  // text. An explicit `{ text }` / `{ id }` map is strict.
  if (typeof raw === "string") {
    const r = selectorSchema.safeParse({ text: raw });
    if (!r.success) badEntry(raw, `${where}: ${r.error.issues[0]?.message ?? "invalid selector"}`);
    return { ...r.data, loose: true };
  }
  // Reject unknown keys here so flow errors can name the YAML selector and list
  // its accepted spellings.
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    rejectUnknownKeys(raw, raw as Record<string, unknown>, SELECTOR_KEYS, `${where}: selector`, {
      hint: [TEXT_FORM_HINT, INDEX_KEY_HINT],
    });
  }
  // Split off the relational scopes before field validation — each is a nested
  // selector slot, not a field the shared schema knows. A scope alone selects
  // nothing: it only narrows WHERE to look, so the selector still needs its own
  // fields, or the explicit `any: true` universal marker.
  const scopes: { [K in SelectorRelation]?: FlowSelector } = {};
  const states: { [K in SelectorState]?: boolean } = {};
  let index: { index?: number } = {};
  let universal = false;
  let fieldsRaw = raw;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const restRaw = { ...(raw as Record<string, unknown>) };
    // Like a state, `index` only picks among the matches: split off before the `any` rule.
    if ("index" in restRaw) {
      if (scoped) {
        badEntry(
          raw,
          `${where}: \`index\` cannot go inside a scope (${SELECTOR_RELATIONS.join("/")}). ` +
            "Put it on the outer selector"
        );
      }
      if (!isSelectorIndex(restRaw.index)) {
        badEntry(
          raw,
          `${where}: \`index\` takes a whole number from 0, the position of the match in ` +
            "reading order (index: 1 is the second)"
        );
      }
      index = { index: restRaw.index };
      delete restRaw.index;
      parsedVersion3Keys.add("index");
    }
    const present = SELECTOR_RELATIONS.filter((relation) => relation in restRaw);
    for (const relation of present) {
      // One shared budget across the whole tree: sibling branches spend from it
      // too, so four-way nesting cannot multiply.
      budget.scopes--;
      if (relation === "has") parsedVersion3Keys.add("has");
      scopes[relation] = parseSelector(restRaw[relation], `${where}.${relation}`, budget, true);
      delete restRaw[relation];
    }
    // A state only narrows which match counts, like a scope: it is not a field
    // that names the element, so it is split off before the `any` rule.
    for (const state of SELECTOR_STATES) {
      if (!(state in restRaw)) continue;
      if (typeof restRaw[state] !== "boolean") {
        badEntry(raw, `${where}: \`${state}\` takes true or false`);
      }
      states[state] = restRaw[state] as boolean;
      delete restRaw[state];
      parsedVersion3Keys.add(state);
    }
    if ("any" in restRaw) {
      if (restRaw.any !== true) {
        badEntry(
          raw,
          `${where}: \`any\` takes only \`true\` — it is the CSS \`*\` universal selector (drop the key to select by text/id/role instead)`
        );
      }
      delete restRaw.any;
      if (Object.keys(restRaw).length > 0) {
        badEntry(
          raw,
          `${where}: \`any: true\` already matches every element — drop it, or drop the ${Object.keys(
            restRaw
          )
            .map((k) => `\`${k}\``)
            .join("/")} it makes redundant`
        );
      }
      if (present.length === 0) {
        badEntry(
          raw,
          `${where}: \`any: true\` matches every element on screen — pair it with a scope (${ANY_SCOPES}) so it selects something specific`
        );
      }
      if (scopes.has !== undefined) badEntry(raw, `${where}: ${ANY_HAS_REFUSAL}`);
      universal = true;
    } else if (present.length > 0 && Object.keys(restRaw).length === 0) {
      badEntry(
        raw,
        `${where}: a selector's \`${present.join("`/`")}\` only scopes where to look — the selector still needs its own text/id/role naming what to find there${present.includes("has") ? "" : " (or `any: true` for any element)"}`
      );
    }
    fieldsRaw = restRaw;
  }
  const attachScopes = (sel: FlowSelector): FlowSelector => ({
    ...sel,
    ...states,
    ...index,
    ...scopes,
  });
  if (universal) return attachScopes({ any: true });
  // Map form: `id` is the YAML spelling of the internal `identifier` field.
  // `identifier` still parses as an alias (existing flow files), but a map
  // carrying both is ambiguous and rejected.
  let normalized = fieldsRaw;
  if (fieldsRaw !== null && typeof fieldsRaw === "object" && "id" in fieldsRaw) {
    const { id, ...rest } = fieldsRaw as { id: unknown } & Record<string, unknown>;
    if ("identifier" in rest) {
      badEntry(raw, `${where}: selector takes \`id\` or \`identifier\` (its alias), not both`);
    }
    normalized = { ...rest, identifier: id };
  }
  // Text matcher map: `text: { matches: '<pattern>' }` (regex) or
  // `text: { equals: '<text>' }` (exact). Split off before schema validation
  // (the schema's `text` is a plain string) and validated here, deviceless. The
  // remaining fields (`id`/`role`) AND-combine as usual.
  if (normalized !== null && typeof normalized === "object") {
    const { text, ...rest } = normalized as { text?: unknown } & Record<string, unknown>;
    if (text !== null && typeof text === "object") {
      if (Array.isArray(text)) badEntry(raw, `${where}: text takes no list. ${TEXT_MATCHER_FORMS}`);
      const keys = Object.keys(text);
      rejectUnknownKeys(
        raw,
        text as Record<string, unknown>,
        TEXT_MATCHER_KEYS,
        `${where}: text matcher`,
        {
          hint: { text: TEXT_MATCHER_FORMS },
        }
      );
      if (keys.length !== 1) {
        badEntry(raw, `${where}: a text matcher takes exactly one key. ${TEXT_MATCHER_FORMS}`);
      }
      const [key] = keys as ["matches" | "equals"];
      const value = (text as Record<string, unknown>)[key];
      if (typeof value !== "string") {
        badEntry(
          raw,
          `${where}: text matcher \`${key}\` takes a string; quote a number or true/false (${key}: "404")`
        );
      }
      if (value.length === 0) badEntry(raw, `${where}: text matcher needs a non-empty \`${key}\``);
      // A matcher is itself the selector's required text constraint, so
      // validate only the remaining fields. The unrefined field schema keeps
      // matcher-only selectors valid while giving id/role exactly the same
      // validation as literal selectors.
      const fields = selectorFieldsSchema.safeParse(
        // An exact text gets the plain text's own check: an invisible-only
        // value would equal the empty label of every unlabeled element.
        key === "equals" ? { ...rest, text: value } : rest
      );
      if (!fields.success) {
        const issue = fields.error.issues[0];
        badEntry(
          raw,
          `${where}${issue?.path[0] === "text" ? ".text.equals" : ""}: ${issue?.message ?? "invalid selector"}`
        );
      }
      if (key === "equals") {
        parsedVersion3Keys.add("text.equals");
        const { text: equals, ...own } = fields.data;
        return attachScopes({ ...own, textEquals: equals });
      }
      validatePattern(raw, value, `${where}: text`);
      return attachScopes({ ...fields.data, textMatches: value });
    }
  }
  const r = selectorSchema.safeParse(normalized);
  if (!r.success) badEntry(raw, `${where}: ${r.error.issues[0]?.message ?? "invalid selector"}`);
  return attachScopes(r.data);
}

const WAIT_CONDITIONS: readonly WaitCondition[] = ["exists", "visible", "hidden", "text"];

// Keep the runtime comparator list complete and exact relative to the shared
// mode type: `Record` rejects both a missing TextMatchMode and an extra key.
const TEXT_MATCH_MODES = Object.keys({
  contains: true,
  equals: true,
  matches: true,
} satisfies Record<TextMatchMode, true>) as readonly TextMatchMode[];

const SCROLL_DIRECTIONS: readonly ScrollDirection[] = ["up", "down", "left", "right"];

type WaitFields = {
  condition: WaitCondition;
  selector: FlowSelector;
  expectedText?: string;
  textMatch?: TextMatchMode;
  timeout?: number;
};

/**
 * Parse the body of an `await`/`assert` step (or a `when:` guard's UI
 * condition) into its condition + selector + optional expected text. The
 * condition is the key and its value is the selector (`{ visible: "Home" }`,
 * `{ text: { in, contains } }`). The `text` check takes exactly one of
 * `contains`, `equals`, or `matches` (JS regex, validated here so a bad pattern
 * fails at parse, not mid-run). `await` additionally accepts an optional
 * `timeout` sibling key (milliseconds); an `assert` carrying one is rejected
 * rather than silently ignored.
 */
function parseWaitFields(raw: unknown, kind: "await" | "assert" | "when"): WaitFields {
  // What the author is allowed to write, which is NOT what this function
  // parses: a body naming `idle` is routed to parseIdleFields before we get
  // here, so this list is only ever read by an author whose body named no legal
  // condition, or more than one — and omitting `idle` left the one condition
  // they may have been reaching for out of the answer. Only `await` gains it;
  // `assert` and `when:` have no readiness form.
  const legalKeys =
    kind === "await"
      ? [...WAIT_CONDITIONS, IDLE_CONDITION]
      : kind === "assert"
        ? [...WAIT_CONDITIONS, "output"]
        : WAIT_CONDITIONS;
  if (raw === null || typeof raw !== "object") {
    badEntry({ [kind]: raw }, `${kind} needs a condition (${legalKeys.join(", ")})`);
  }
  const b = raw as Record<string, unknown>;

  const present = WAIT_CONDITIONS.filter((c) => c in b);
  if (present.length !== 1) {
    badEntry({ [kind]: b }, `${kind} needs exactly one condition key (${legalKeys.join(", ")})`);
  }
  const condition = present[0]!;

  let timeout: number | undefined;
  if ("timeout" in b) {
    if (kind === "assert") {
      badEntry(
        { [kind]: b },
        "assert has no timeout — it is an immediate check; use `await` for a timed wait"
      );
    }
    timeout = parsePositiveMs(b.timeout, { [kind]: b }, "await.timeout", "timeout: 10000");
  }

  // `await` takes the condition key plus `timeout`; `assert` the condition key
  // only (an explicit assert timeout was already rejected above with a pointed
  // message). Anything else — `timeut`, a stray option — is a typo.
  const allowed = kind === "await" ? [...WAIT_CONDITIONS, "timeout"] : WAIT_CONDITIONS;
  // The selector forms do not fit a `text` check, whose `equals` sits beside `in`.
  rejectUnknownKeys({ [kind]: b }, b, allowed, kind, {
    ...(condition === "text" ? {} : { hint: TEXT_FORM_HINT }),
  });

  if (condition === "text") {
    const t = b.text;
    if (t === null || typeof t !== "object") {
      badEntry(
        { [kind]: b },
        `${kind} text needs { in: <selector>, contains|equals|matches: <string> }`
      );
    }
    const tb = t as Record<string, unknown>;
    if (!Array.isArray(tb)) {
      rejectUnknownKeys({ [kind]: b }, tb, ["in", ...TEXT_MATCH_MODES], `${kind}.text`);
    }
    const comparators = TEXT_MATCH_MODES.filter((mode) => mode in tb);
    if (comparators.length !== 1) {
      badEntry(
        { [kind]: b },
        `${kind} text needs exactly one of \`contains\`, \`equals\`, or \`matches\``
      );
    }
    const textMatch: TextMatchMode = comparators[0]!;
    const expected = tb[textMatch];
    if (typeof expected !== "string" || expected.length === 0) {
      badEntry({ [kind]: b }, `${kind} text needs a non-empty \`${textMatch}\``);
    }
    if (textMatch === "matches") {
      // Fail a bad pattern here, deviceless, not mid-run. The pattern reaches
      // the runtime verbatim, so RegExp construction there can never throw on a
      // flow's behalf.
      validatePattern({ [kind]: b }, expected, `${kind} text`);
    }
    return {
      condition: "text",
      selector: parseSelector(tb.in, `${kind}.text.in`),
      expectedText: expected,
      textMatch,
      timeout,
    };
  }

  return { condition, selector: parseSelector(b[condition], `${kind}.${condition}`), timeout };
}

/**
 * The one condition key that takes no selector. Its presence in an
 * `await`/`assert` body routes parsing to {@link parseIdleFields} instead of
 * {@link parseWaitFields}.
 */
const IDLE_CONDITION = "idle";

/**
 * `idle`'s defaults and cadence, spelled here rather than beside the runner
 * because the parser needs all of them: a wait that cannot contain the settle
 * it asks for can never be satisfied, and this file rejects unsatisfiable
 * gates. The runner imports them back.
 */
export const IDLE_DEFAULT_TIMEOUT_MS = 7500;
export const IDLE_DEFAULT_STABLE_FOR_MS = 250;

/** `idle` poll cadence, matching `await-screen-idle`'s own. */
export const IDLE_POLL_MS = 200;

/**
 * How many consecutive intervals must read as still before the screen is called
 * settled. Two, not one, because a single agreeing pair of captures is not
 * evidence of stillness: any animation that reverses — a cross-fade, a pulse, a
 * bounce — has a turning point, and two samples straddling it come back
 * identical while the screen is very much moving. Observed on a 3s cross-fade,
 * where a default-shaped step passed on roughly one run in three. A second
 * agreeing interval needs a third sample, which the same phase symmetry cannot
 * supply unless the animation's period happens to match the poll.
 */
export const IDLE_MIN_STILL_INTERVALS = 2;

/**
 * The stretch a settle is measured over: the intervals it takes, at one poll
 * each. Nothing can be concluded about motion in less.
 */
export const IDLE_SETTLE_SPAN_MS = IDLE_MIN_STILL_INTERVALS * IDLE_POLL_MS;

/**
 * The smallest `timeout:` that can contain a settle holding for `stableFor`.
 * Below it no screen, however still, can produce a clean settle, so the step
 * reports on a screen it never had the chance to judge.
 *
 * The hold is measured ACROSS the polls, not after them: the runner starts the
 * hold clock on the first read that carries content and settles on the first
 * round that has both {@link IDLE_MIN_STILL_INTERVALS} agreeing intervals AND
 * `stableFor` of elapsed hold. The two costs overlap, so the wait must contain
 * whichever is longer — plus one poll, the budget the closing round needs to be
 * allowed to start (the runner's MIN_ROUND_BUDGET_MS).
 *
 * Adding them instead over-demanded by up to {@link IDLE_SETTLE_SPAN_MS}:
 * `timeout: 1000, stableFor: 800` was rejected as impossible and settles in
 * ~820ms. The two agree exactly at `stableFor: 0`, where the sum was derived.
 */
export function idleMinimumTimeoutMs(stableFor: number): number {
  return Math.max(IDLE_SETTLE_SPAN_MS, stableFor) + IDLE_POLL_MS;
}

/**
 * Absolute ceiling on the hold, so an obviously wrong unit (seconds, a pasted
 * timestamp) is rejected as a number rather than silently becoming a gate no run
 * can pass. The relationship with `timeout` is checked separately.
 */
const IDLE_MAX_STABLE_FOR_MS = 600_000;

/**
 * The `timeout` sibling key an `await` may carry, spelled once for both the
 * selector conditions and `idle`. Non-finite values are rejected alongside
 * non-positive ones: YAML `.inf` (or an overflowing literal like 1e400) parses
 * to Infinity — typeof number and > 0 — which would make the runner's poll
 * deadline unreachable and the await unbounded.
 */
function parseAwaitTimeout(entry: unknown, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    badEntry(
      entry,
      "await.timeout needs a positive number of milliseconds (e.g. `timeout: 10000`)"
    );
  }
  return value as number;
}

/** Bounded non-negative integer option, in milliseconds. */
function parseBoundedMs(entry: unknown, value: unknown, where: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    badEntry(entry, `${where} needs an integer between 0 and ${max} (milliseconds)`);
  }
  return value as number;
}

/**
 * Parse an `await`/`assert` body carrying the `idle` condition. Returns the
 * finished step, because unlike the selector conditions it has no selector to
 * hand back as fields. `assert` is rejected outright: waiting is the whole
 * point of the check.
 */
function parseIdleFields(raw: Record<string, unknown>, kind: "await" | "assert"): FlowStep {
  const entry = { [kind]: raw };

  if (kind !== "await") {
    // Name the other condition's home too when the body carries one: reporting
    // the mixing error first sent the author to a second round trip, since
    // splitting `assert: { idle: true, visible: X }` as instructed yields
    // `assert: { idle: true }`, which has no assert form either.
    const mixed = WAIT_CONDITIONS.filter((c) => c in raw);
    badEntry(
      entry,
      "idle has no assert form — it waits for the screen to stop changing, which is an `await`" +
        (mixed.length > 0
          ? `. Give it its own step as \`await: { idle: true }\` and leave \`${mixed.join(
              "`, `"
            )}\` in the assert — a step checks exactly one condition`
          : "")
    );
  }
  rejectUnknownKeys(entry, raw, ["idle", "stableFor", "timeout"], kind);

  // `idle: true` only. A falsey value would spell "assert the screen is NOT
  // settled", which the runner cannot answer.
  if (raw.idle !== true) {
    badEntry(entry, "idle takes only `true` (`await: { idle: true }`)");
  }

  const step: Extract<FlowStep, { kind: "idle" }> = { kind: "idle" };
  if ("timeout" in raw) step.timeout = parseAwaitTimeout(entry, raw.timeout);
  if (raw.stableFor !== undefined) {
    step.stableFor = parseBoundedMs(entry, raw.stableFor, "idle.stableFor", IDLE_MAX_STABLE_FOR_MS);
  }

  // A wait that cannot contain the settle it asks for is a gate that never
  // passes, and it does not fail quietly: the step spends its whole timeout and
  // then reports either that the screen never stopped moving or that it could
  // not be screenshotted — both claims about an app that did nothing, and which
  // one it picks depends on where the budget ran out, so the same file yields
  // different verdicts run to run. Caught here, deviceless.
  //
  // Checked against the EFFECTIVE hold, not just a written-out one: leaving
  // `stableFor` out was otherwise the way to get an unsatisfiable step past the
  // parser (`timeout: 100` accepted while `timeout: 100, stableFor: 250` was
  // rejected).
  const timeoutMs = step.timeout ?? IDLE_DEFAULT_TIMEOUT_MS;
  const stableFor = step.stableFor ?? IDLE_DEFAULT_STABLE_FOR_MS;
  const needed = idleMinimumTimeoutMs(stableFor);
  if (timeoutMs < needed) {
    badEntry(
      entry,
      `idle needs a timeout of at least ${needed}ms to hold still for ` +
        `${step.stableFor === undefined ? `the default ` : ``}${stableFor}ms: a settle is ` +
        `${IDLE_MIN_STILL_INTERVALS + 1} reads spanning ${IDLE_MIN_STILL_INTERVALS} ` +
        `${IDLE_POLL_MS}ms polls, and the hold is counted across those polls rather than after ` +
        `them — so the wait has to contain whichever of the two is longer, plus the ` +
        `${IDLE_POLL_MS}ms of budget the closing round has to have left to be allowed to start. ` +
        `Raise ` +
        `\`timeout\`${step.stableFor === undefined ? "" : " or lower `stableFor`"}`
    );
  }
  return step;
}

/**
 * Whether an `await`/`assert` body names the `idle` condition rather than an
 * ordinary selector one. Rejects a body that mixes the two rather than silently
 * preferring one.
 */
function isIdleCondition(raw: unknown, kind: "await" | "assert"): boolean {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const body = raw as Record<string, unknown>;
  if (!(IDLE_CONDITION in body)) return false;
  // An `assert` body naming idle is wrong however it is spelled, so let
  // parseIdleFields raise the one error that ends the matter — it folds the
  // mixing advice in.
  if (kind === "assert") return true;
  const selectorConditions = WAIT_CONDITIONS.filter((c) => c in body);
  if (selectorConditions.length > 0) {
    badEntry(
      { [kind]: body },
      `${kind} mixes \`${IDLE_CONDITION}\` with \`${selectorConditions.join("`, `")}\` — a step ` +
        `checks exactly one condition`
    );
  }
  return true;
}

/**
 * {@link LAUNCH_PLATFORMS} as an error names them: `macos` only where this
 * host can drive a Mac app (the flag is on and the host is macOS). This is
 * text only. The parser accepts `macos` on every host, checked against
 * {@link LAUNCH_PLATFORMS}, because e2e files are shared between hosts.
 */
function namedLaunchPlatforms(): string[] {
  return LAUNCH_PLATFORMS.filter((p) => p !== "macos" || isFlagOffered(MACOS_APPS_FLAG));
}

/**
 * The platform a flow AUTHOR names, for a device the runner resolved.
 *
 * `ios-remote` is an iOS simulator reached over the sim-remote tunnel: same OS,
 * same app, same UI. Only the host differs, and a flow file names neither host
 * nor device — so every surface that reads what the author wrote folds it to
 * `ios`, which is why `ios-remote` stays out of {@link LAUNCH_PLATFORMS}.
 *
 * Deliberately NOT applied where the question is "which machine am I driving?":
 * device selection (`SELECTABLE_PLATFORMS`, `resolveFlowDevice`, the
 * `platform` run param) and service refs / transports all keep the real
 * platform.
 */
export function authoringPlatform(platform: string): string {
  return platform === "ios-remote" ? "ios" : platform;
}

/** {@link authoringPlatform} of a device. A WebDriver device counts as the system it runs. */
export function authoringPlatformOf(device: DeviceInfo): string {
  if (device.platform !== "webdriver") return authoringPlatform(device.platform);
  return findWebDriverDevice(device.id)?.os ?? device.platform;
}

// Keys a launch map accepts: the platforms plus the `native` shared-id shorthand.
const LAUNCH_MAP_KEYS = ["native", ...LAUNCH_PLATFORMS] as const;

const REQUIRES_KEYS = ["platform", "runtimeKind"] as const;

export function parseRequires(raw: unknown): FlowRequires {
  const bad = (detail: string): never => badEntry({ requires: raw }, detail);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    bad(`requires must be a map of ${REQUIRES_KEYS.join(" / ")}`);
  }
  const b = raw as Record<string, unknown>;
  rejectUnknownKeys({ requires: raw }, b, REQUIRES_KEYS, "requires");

  const out: FlowRequires = {};
  if (b.platform !== undefined) {
    const list: unknown[] = Array.isArray(b.platform) ? b.platform : [b.platform];
    const oneOf = `one of ${namedLaunchPlatforms().join(", ")}`;
    if (list.length === 0) bad(`requires.platform must name at least ${oneOf}`);
    const platforms: WhenPlatform[] = [];
    for (const p of list) {
      if (typeof p !== "string" || !(LAUNCH_PLATFORMS as readonly string[]).includes(p)) {
        bad(`requires.platform must be ${oneOf} (or a list of them)`);
      }
      platforms.push(p as WhenPlatform);
    }
    out.platform = platforms;
  }
  if (b.runtimeKind !== undefined) {
    const kind = b.runtimeKind;
    if (typeof kind !== "string" || !(RUNTIME_KINDS as readonly string[]).includes(kind)) {
      bad(`requires.runtimeKind must be one of ${RUNTIME_KINDS.join(", ")}`);
    }
    out.runtimeKind = kind as FlowRuntimeKind;
  }
  if (out.platform === undefined && out.runtimeKind === undefined) {
    bad(
      `requires must declare at least one of ${REQUIRES_KEYS.join(", ")} ` +
        `(omit the block for a flow that runs on any target)`
    );
  }
  return out;
}

/**
 * YAML reads an unquoted `5` or `true` as a number or boolean, not a string.
 * Name that launch arg and say to quote it instead of the generic launch error.
 */
function rejectUnquotedLaunchArg(raw: unknown, args: unknown[], where: string): void {
  const i = args.findIndex((a) => typeof a === "number" || typeof a === "boolean");
  if (i === -1) return;
  const v = String(args[i]);
  badEntry(
    raw,
    `${where}.args[${i}] is a ${typeof args[i]} (${v}); quote it so it stays a string: "${v}"`
  );
}

/**
 * Parse a chromium launch value: an app path (bare string) or `{ path, args? }`.
 * Returns null when the shape is invalid (caller reports the launch error).
 */
function parseChromiumLaunch(raw: unknown): ChromiumLaunch | null {
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const b = raw as Record<string, unknown>;
    rejectUnknownKeys({ launch: { chromium: raw } }, b, ["path", "args"], "launch.chromium");
    if (typeof b.path !== "string" || b.path.length === 0) return null;
    if (b.args === undefined) return { path: b.path };
    if (Array.isArray(b.args))
      rejectUnquotedLaunchArg({ launch: { chromium: raw } }, b.args, "launch.chromium");
    if (!Array.isArray(b.args) || !b.args.every((a) => typeof a === "string")) return null;
    return { path: b.path, args: b.args as string[] };
  }
  return null;
}

/** The fields the object form of each installed-app launch key takes. */
const APP_LAUNCH_FIELDS = {
  ios: ["app", "args", "url"],
  android: ["app", "url"],
  native: ["app", "url"],
  macos: ["app", "args"],
} as const;
type AppLaunchKey = keyof typeof APP_LAUNCH_FIELDS;

/**
 * Why a launch `url` cannot start an app, or undefined. A URL needs a scheme.
 * When the scheme itself comes from a `{{secret:NAME}}` placeholder, the tool
 * checks it once it substitutes the value.
 */
function launchUrlProblem(where: string, url: string): string | undefined {
  const known = url.split(SECRET_PLACEHOLDER_MARKER)[0]!;
  if (known.length < url.length && !known.includes(":")) return undefined;
  if (writtenUrlScheme(url) !== undefined) return undefined;
  return `\`${where}\` is ${JSON.stringify(url)}, which has no scheme: a URL needs one, such as myapp://path`;
}

/**
 * Parse an installed-app launch value: an app id (bare string) or the object
 * form with the fields {@link APP_LAUNCH_FIELDS} allows for `key`. Returns null
 * when the shape is invalid (caller reports the launch error).
 */
function parseAppLaunch(raw: unknown, key: AppLaunchKey): AppLaunch | null {
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const b = raw as Record<string, unknown>;
    const where = `launch.${key}`;
    rejectUnknownKeys({ launch: { [key]: raw } }, b, APP_LAUNCH_FIELDS[key], where);
    if (typeof b.app !== "string" || b.app.length === 0) return null;
    const entry: { app: string; args?: string[]; url?: string } = { app: b.app };
    if (b.args !== undefined) {
      if (Array.isArray(b.args)) rejectUnquotedLaunchArg({ launch: { [key]: raw } }, b.args, where);
      if (!Array.isArray(b.args) || !b.args.every((a) => typeof a === "string")) return null;
      entry.args = b.args as string[];
    }
    if (b.url !== undefined) {
      if (typeof b.url !== "string" || b.url.length === 0) {
        badEntry(
          { launch: { [key]: raw } },
          `${where}.url takes a URL as a non-empty string, such as myapp://path`
        );
      }
      // A reference is checked once it resolves (resolveStepReferences).
      const problem = holdsReferenceMarker(b.url)
        ? undefined
        : launchUrlProblem(`${where}.url`, b.url);
      if (problem) badEntry({ launch: { [key]: raw } }, problem);
      entry.url = b.url;
    }
    return entry;
  }
  return null;
}

/** Parse a `launch` step body: a bare app id, or a per-platform map. */
function parseLaunch(raw: unknown): Launch {
  if (typeof raw === "string" && raw.length > 0) return raw;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const b = raw as Record<string, unknown>;
    // Name a misspelled platform key (`amdroid:`) instead of falling through
    // to the generic shape error below.
    rejectUnknownKeys({ launch: raw }, b, LAUNCH_MAP_KEYS, "launch", {
      named: ["native", ...namedLaunchPlatforms()],
    });
    const keys = Object.keys(b);
    if (keys.length > 0) {
      const out: Exclude<Launch, string> = {};
      let valid = true;
      for (const k of keys) {
        if (k === "chromium") {
          const c = parseChromiumLaunch(b[k]);
          if (c === null) {
            valid = false;
            break;
          }
          out.chromium = c;
        } else if (Object.hasOwn(APP_LAUNCH_FIELDS, k)) {
          const key = k as AppLaunchKey;
          const entry = parseAppLaunch(b[k], key);
          if (entry === null) {
            valid = false;
            break;
          }
          out[key] = entry;
        } else if (typeof b[k] === "string" && (b[k] as string).length > 0) {
          (out as Record<string, string>)[k] = b[k] as string;
        } else {
          valid = false;
          break;
        }
      }
      if (valid) return out;
    }
  }
  return badEntry(
    { launch: raw },
    `launch needs an app id (bare string) or a per-platform map ` +
      `({ native | ${namedLaunchPlatforms()
        .filter((p) => p !== "chromium")
        .join(" | ")}: <app id>, ` +
      `ios: { app, args, url }, android | native: { app, url }, ` +
      `${isFlagOffered(MACOS_APPS_FLAG) ? "macos: { app, args }, " : ""}` +
      `chromium: <app path> | { path, args } })`
  );
}

// The directive key that names each step kind, used to reject a step carrying
// zero, several, or misspelled ones.
const STEP_DIRECTIVE_KEYS: readonly string[] = [
  "echo",
  "launch",
  "run",
  "when",
  "device",
  "tool",
  "tap",
  "long-press",
  "swipe",
  "type",
  "await",
  "assert",
  "wait",
  "scroll-to",
  "pinch",
  "rotate",
  "fold",
  "system-settings",
  "snapshot",
  "script",
];

/**
 * The directive keys that carry a sibling `steps:` list — the single registry
 * of what a block directive is: {@link blockSteps} reads THIS list rather than
 * restating the kinds, so parse time and run time cannot answer differently.
 *
 * Two constraints judge the keys already listed: `satisfies` rejects a key that
 * is not a real step kind, and blockSteps' `.steps` read rejects a kind with no
 * usable `steps` (`Extract` catches a missing one, its own `satisfies` one that
 * is not a `FlowStep[]`), so a childless directive listed here is a compile
 * error rather than a silent runtime `undefined`. Neither can force a key IN,
 * which is what {@link _everyChildBearingKindIsRegistered} does.
 *
 * At parse time these keys are exempt from the single-key sibling check,
 * because their own parser validates their siblings with pointed messages.
 */
export const BLOCK_DIRECTIVE_KEYS = [
  "when",
  "device",
] as const satisfies readonly FlowStep["kind"][];

/** The step kinds {@link BLOCK_DIRECTIVE_KEYS} names. */
type BlockDirectiveKind = (typeof BLOCK_DIRECTIVE_KEYS)[number];

/** The step union those kinds select — what {@link isBlockStep} narrows to. */
export type BlockStep = Extract<FlowStep, { kind: BlockDirectiveKind }>;

/**
 * One level of a step's position: its 1-based number in its list, as written
 * (`echo` included), whether that list is `shutdown:`, and what the step holds
 * that the next level is in.
 */
export type StepLevel = {
  step: number;
  shutdown?: true;
  run?: string;
  e2e?: string;
  when?: true;
  /** The name a `device:` block runs on. */
  device?: string;
};

/** `at` with its last level marked as holding `holds`. */
export function intoStep(at: StepLevel[], holds: Omit<StepLevel, "step">): StepLevel[] {
  return [...at.slice(0, -1), { ...at[at.length - 1]!, ...holds }];
}

/**
 * Every step kind whose type carries a `steps` property, whatever its spelling:
 * optional, `readonly`, any element type. Distributes over the union and asks
 * `keyof` rather than matching structurally, because the obvious
 * `Extract<FlowStep, { steps: FlowStep[] }>` misses a `steps?` or a
 * `readonly FlowStep[]` — anything not both required and assignable to
 * `FlowStep[]` reads as a childless leaf.
 */
type ChildBearingKind<S extends FlowStep = FlowStep> = S extends unknown
  ? "steps" extends keyof S
    ? S["kind"]
    : never
  : never;

/** The child-bearing step kinds {@link BLOCK_DIRECTIVE_KEYS} fails to list. */
type UnregisteredBlockKind = Exclude<ChildBearingKind, BlockDirectiveKind>;

/**
 * Forces a child-bearing kind INTO the registry — the direction the two
 * constraints on {@link BLOCK_DIRECTIVE_KEYS} cannot cover. An unlisted one
 * parses like any other step and then reads as `undefined` from
 * {@link blockSteps}, so every reader listed there silently misses its
 * children. {@link ChildBearingKind} is what makes this reach every spelling of
 * `steps`. Spelled as a conditional rather than a bare `never` so the compile
 * error names the missing kind.
 */
const _everyChildBearingKindIsRegistered: [UnregisteredBlockKind] extends [never]
  ? true
  : UnregisteredBlockKind = true;

/**
 * The parser and runner's only CLASSIFYING read of
 * {@link BLOCK_DIRECTIVE_KEYS} ({@link assertBlockDepth} reads it to NAME the
 * keys in its message). The widening is the lookup itself — the const tuple's
 * own `includes` accepts only keys already known to be block kinds, which is
 * the question being asked.
 */
function isBlockDirectiveKey(key: string): key is BlockDirectiveKind {
  return (BLOCK_DIRECTIVE_KEYS as readonly string[]).includes(key);
}

/**
 * Parse `times` on a tap body: an integer tap count dispatched as ONE multi-tap
 * gesture (2 = double-tap; N *independent* taps are N tap steps). `times: 1` is
 * the default and normalizes to absent, keeping parse/serialize exact inverses.
 * The cap matches the gesture-tap tool's clickCount bound.
 */
function parseTapTimes(raw: unknown, entry: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 10) {
    badEntry(entry, "tap.times must be an integer between 1 and 10 (2 = double-tap)");
  }
  return raw === 1 ? undefined : raw;
}

/**
 * Parse `button` on a tap body: `right` is a right-click, which the runner sends
 * only to a Mac app. `left` is the default and normalizes to
 * absent, keeping parse/serialize exact inverses.
 */
function parseTapButton(raw: unknown, entry: unknown): "right" | undefined {
  if (raw === undefined || raw === "left") return undefined;
  if (raw !== "right") badEntry(entry, "tap.button must be left or right");
  return "right";
}

function parseTapModifiers(raw: unknown, entry: unknown): MacosModifier[] | undefined {
  if (raw === undefined) return undefined;
  const names: readonly string[] = MACOS_MODIFIERS;
  if (!Array.isArray(raw) || !raw.every((m) => typeof m === "string" && names.includes(m))) {
    badEntry(entry, `tap.modifiers must be a list of ${MACOS_MODIFIERS.join(", ")}`);
  }
  const held = MACOS_MODIFIERS.filter((m) => (raw as unknown[]).includes(m));
  return held.length > 0 ? held : undefined;
}

/**
 * Does this map carry any selector key (the `any` marker and the relational
 * scopes included)? Tells a selector map apart from the point/option forms in
 * the gesture-body checks below, so a scoped selector mixed with coordinates or
 * options gets the same pointed rejection as any other selector field.
 */
function hasSelectorField(obj: Record<string, unknown>): boolean {
  return (
    obj.text !== undefined ||
    obj.id !== undefined ||
    obj.identifier !== undefined ||
    obj.role !== undefined ||
    obj.any !== undefined ||
    SELECTOR_RELATIONS.some((relation) => obj[relation] !== undefined)
  );
}

/**
 * Parse a gesture target (a `tap`/`long-press` body, its `on:` value, or a
 * swipe's `from:`/`to:`): a selector (bare string = loose, map = strict) or a
 * raw normalized point `{ x, y }`. A map mixing selector fields with x/y is
 * ambiguous — and zod would silently STRIP the coordinates from a selector
 * map — so it is rejected loudly. Only the point-acting directives call this;
 * the observing directives take `parseSelector` directly.
 */
function parseTarget(raw: unknown, where: string): GestureTarget {
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj.x !== undefined || obj.y !== undefined) {
      if (hasSelectorField(obj)) {
        badEntry(raw, `${where} takes a selector or x/y coordinates, not both`);
      }
      if (typeof obj.x !== "number" || typeof obj.y !== "number") {
        badEntry(raw, `${where}: a coordinate target needs numeric x and y`);
      }
      // Coordinates are normalized fractions of the screen. Reject anything
      // outside [0, 1] — a pixel value like x: 250 would dispatch a far
      // off-screen gesture — and NaN/.inf, which pass the numeric check.
      if (!(obj.x >= 0 && obj.x <= 1) || !(obj.y >= 0 && obj.y <= 1)) {
        badEntry(
          raw,
          `${where}: coordinates are normalized 0–1 fractions of the screen, not pixels`
        );
      }
      if (!Object.keys(obj).every((k) => k === "x" || k === "y")) {
        badEntry(raw, `${where}: a coordinate target takes only { x, y }`);
      }
      return { x: obj.x, y: obj.y };
    }
  }
  return { selector: parseSelector(raw, where) };
}

/**
 * Parse a `tap` body: a bare target (selector or raw point `{ x, y }`) or the
 * options form `{ on: <target>, times? }`, which nests the target under `on` so
 * an option key can never be mistaken for — or silently stripped from — a
 * target field.
 */
function parseTap(body: unknown, entry: unknown): FlowStep {
  const obj = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};

  if (
    obj.on !== undefined ||
    obj.times !== undefined ||
    obj.button !== undefined ||
    obj.modifiers !== undefined
  ) {
    if (hasSelectorField(obj)) {
      badEntry(
        entry,
        'the tap options form takes a nested selector — e.g. tap: { on: { text: "Photo" }, times: 2 }'
      );
    }
    if (obj.x !== undefined || obj.y !== undefined) {
      badEntry(
        entry,
        "the tap options form takes a nested point — e.g. tap: { on: { x: 0.5, y: 0.5 }, times: 2 }"
      );
    }
    if (
      !Object.keys(obj).every(
        (k) => k === "on" || k === "times" || k === "button" || k === "modifiers"
      )
    ) {
      badEntry(entry, "the tap options form accepts only { on, times, button, modifiers }");
    }
    if (obj.on === undefined) {
      badEntry(
        entry,
        'tap with times, button or modifiers needs a target - e.g. tap: { on: "Photo", times: 2 }'
      );
    }
    const step: FlowStep = { kind: "tap", ...parseTarget(obj.on, "tap.on") };
    const times = parseTapTimes(obj.times, entry);
    if (times !== undefined) step.times = times;
    const button = parseTapButton(obj.button, entry);
    if (button !== undefined) step.button = button;
    const modifiers = parseTapModifiers(obj.modifiers, entry);
    if (modifiers !== undefined) step.modifiers = modifiers;
    return step;
  }

  return { kind: "tap", ...parseTarget(body, "tap") };
}

/**
 * Parse a `long-press` body: a bare target (selector or raw point `{ x, y }`)
 * or the options form `{ on: <target>, duration?: <ms> }` — the same nested-`on`
 * convention as tap's options form.
 */
function parseLongPress(body: unknown, entry: unknown): FlowStep {
  const obj = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};

  if (obj.on !== undefined || obj.duration !== undefined) {
    if (hasSelectorField(obj)) {
      badEntry(
        entry,
        'the long-press options form takes a nested selector — e.g. long-press: { on: { text: "Row" }, duration: 1200 }'
      );
    }
    if (obj.x !== undefined || obj.y !== undefined) {
      badEntry(
        entry,
        "the long-press options form takes a nested point — e.g. long-press: { on: { x: 0.5, y: 0.5 }, duration: 1200 }"
      );
    }
    if (!Object.keys(obj).every((k) => k === "on" || k === "duration")) {
      badEntry(entry, "the long-press options form accepts only { on, duration }");
    }
    if (obj.on === undefined) {
      badEntry(entry, 'long-press needs a target — e.g. long-press: { on: "Row", duration: 1200 }');
    }
    const step: FlowStep = { kind: "long-press", ...parseTarget(obj.on, "long-press.on") };
    if (obj.duration !== undefined) {
      const duration = parsePositiveMs(
        obj.duration,
        entry,
        "long-press.duration",
        "duration: 1200"
      );
      if (duration > LONG_PRESS_MAX_DURATION_MS) {
        badEntry(
          entry,
          `long-press.duration is ${duration}ms - above the maximum long-press duration of ${LONG_PRESS_MAX_DURATION_MS}ms; the step holds a finger down for exactly that long, and on Chromium it dispatches a gesture-drag that refuses more`
        );
      }
      step.duration = duration;
    }
    return step;
  }

  return { kind: "long-press", ...parseTarget(body, "long-press") };
}

/**
 * Parse a `pinch` body — options-map only (`{ on?, scale }`): unlike tap, a bare
 * `pinch: "Map"` is ambiguous (in or out?), so there is no bare form. `scale` is
 * validity-checked only (finite, > 0, ≠ 1); there is deliberately no magnitude
 * cap — an extreme scale just decomposes into more chained gestures at run time.
 */
function parsePinch(body: unknown, entry: unknown): FlowStep {
  if (body === null || typeof body !== "object") {
    badEntry(
      entry,
      'pinch takes an options map — e.g. pinch: { on: "Map", scale: 3 } (a bare "pinch: Map" is ambiguous: in or out?)'
    );
  }
  const obj = body as Record<string, unknown>;
  if (hasSelectorField(obj)) {
    badEntry(entry, 'pinch takes a nested selector — e.g. pinch: { on: "Map", scale: 3 }');
  }
  rejectUnknownKeys(entry, obj, ["on", "scale"], "pinch");
  if (
    typeof obj.scale !== "number" ||
    !Number.isFinite(obj.scale) ||
    obj.scale <= 0 ||
    obj.scale === 1
  ) {
    badEntry(
      entry,
      "pinch.scale must be a finite number > 0 and ≠ 1 (2 = zoom in 2×, 0.5 = zoom out to half)"
    );
  }
  const step: FlowStep = { kind: "pinch", scale: obj.scale };
  if (obj.on !== undefined) step.selector = parseSelector(obj.on, "pinch.on");
  return step;
}

/**
 * Parse a `rotate` body — options-map only (`{ on?, by }`): like pinch, there is
 * no bare form (`rotate: "Map"` names no angle). `by` is degrees, + clockwise /
 * − counter-clockwise, finite, ≠ 0, and within ±{@link MAX_ROTATE_BY_DEG} — the
 * largest sweep one continuous gesture delivers at the fixed run-time pace.
 * This is the two-finger gesture, not the `rotate` tool that changes device
 * orientation.
 */
function parseRotate(body: unknown, entry: unknown): FlowStep {
  if (body === null || typeof body !== "object") {
    badEntry(
      entry,
      'rotate takes an options map — e.g. rotate: { on: "Map", by: 90 } (an angle is required)'
    );
  }
  const obj = body as Record<string, unknown>;
  if (
    obj.text !== undefined ||
    obj.id !== undefined ||
    obj.identifier !== undefined ||
    obj.role !== undefined
  ) {
    badEntry(entry, 'rotate takes a nested selector — e.g. rotate: { on: "Map", by: 90 }');
  }
  rejectUnknownKeys(entry, obj, ["on", "by"], "rotate");
  if (typeof obj.by !== "number" || !Number.isFinite(obj.by) || obj.by === 0) {
    badEntry(entry, "rotate.by must be a finite non-zero number of degrees (+CW, −CCW)");
  }
  if (Math.abs(obj.by) > MAX_ROTATE_BY_DEG) {
    badEntry(
      entry,
      `rotate.by must be within ±${MAX_ROTATE_BY_DEG}° — one continuous gesture at ~300°/s (10 s max)`
    );
  }
  const step: FlowStep = { kind: "rotate", by: obj.by };
  if (obj.on !== undefined) step.selector = parseSelector(obj.on, "rotate.on");
  return step;
}

const FOLD_SHAPE_HINT =
  `fold takes a posture (${FOLD_POSTURES.join(", ")}), an angle in degrees (0-180), or an ` +
  `options map — e.g. fold: open, fold: 120, fold: { angle: 120 }`;

function parseFoldAngle(value: unknown, entry: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 180) {
    badEntry(entry, `${what} must be a number of degrees between 0 (closed) and 180 (open)`);
  }
  return value;
}

/**
 * Parse a `fold` body: a bare posture (`fold: open`), a bare angle
 * (`fold: 120`), or an options map with exactly one of `posture` and `angle`.
 * The same contract as the `fold` tool the step dispatches to.
 */
function parseFold(body: unknown, entry: unknown): FlowStep {
  if (typeof body === "string") {
    if (!isFoldPosture(body)) badEntry(entry, FOLD_SHAPE_HINT);
    return { kind: "fold", posture: body };
  }
  if (typeof body === "number") {
    return { kind: "fold", angle: parseFoldAngle(body, entry, "fold") };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    badEntry(entry, FOLD_SHAPE_HINT);
  }
  const obj = body as Record<string, unknown>;
  rejectUnknownKeys(entry, obj, ["posture", "angle"], "fold");
  const hasPosture = obj.posture !== undefined;
  const hasAngle = obj.angle !== undefined;
  if (hasPosture === hasAngle) {
    badEntry(entry, "fold takes exactly one of posture and angle");
  }
  const step: FlowStep = { kind: "fold" };
  if (hasPosture) {
    if (!isFoldPosture(obj.posture)) {
      badEntry(entry, `fold.posture must be one of ${FOLD_POSTURES.join(", ")}`);
    }
    step.posture = obj.posture;
  }
  if (hasAngle) step.angle = parseFoldAngle(obj.angle, entry, "fold.angle");
  return step;
}

const SYSTEM_SETTING_KEYS: readonly string[] = Object.keys(settingsSchema.shape);

const SYSTEM_SETTINGS_SHAPE_HINT =
  "system-settings takes a map of settings to change, e.g. system-settings: { appearance: dark }";

/**
 * Parse a `system-settings` body: a map naming at least one setting, each
 * value checked against the `system-settings` tool's own schema so a bad key
 * or value fails at load time with its name. Keys keep the order written.
 */
function parseSystemSettings(body: unknown, entry: unknown): FlowStep {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    badEntry(entry, SYSTEM_SETTINGS_SHAPE_HINT);
  }
  const obj = body as Record<string, unknown>;
  if (Object.keys(obj).length === 0) {
    badEntry(
      entry,
      `system-settings must name at least one setting: ${SYSTEM_SETTING_KEYS.join(", ")}`
    );
  }
  rejectUnknownKeys(entry, obj, SYSTEM_SETTING_KEYS, "system-settings");
  const parsed = settingsSchema.safeParse(obj);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const where = ["system-settings", ...issue.path.map(String)].join(".");
      return `${where}: ${issue.message}`;
    });
    badEntry(entry, problems.join("; "));
  }
  const data = parsed.data as Record<string, unknown>;
  return {
    kind: "system-settings",
    settings: Object.fromEntries(Object.keys(obj).map((key) => [key, data[key]])),
  };
}

/**
 * `{ output: PATH, exists|equals|contains|matches: … }`, the body of an
 * `assert:` or a `when:` guard. The value to compare with is quoted text, as
 * an env value is: YAML would read `1.10` as 1.1.
 */
function parseOutputCheck(b: Record<string, unknown>, kind: "assert" | "when"): OutputCheck {
  const entry = { [kind]: b };
  const pathProblem = outputPathProblem(b.output);
  if (pathProblem) badEntry(entry, `${kind} ${pathProblem}`);
  rejectUnknownKeys(entry, b, ["output", ...OUTPUT_CHECK_TESTS], `${kind}.output`);
  const tests = OUTPUT_CHECK_TESTS.filter((test) => test in b);
  if (tests.length !== 1) {
    badEntry(
      entry,
      `${kind} output needs exactly one of \`exists\`, \`equals\`, \`contains\` or \`matches\`, e.g. \`${kind}: { output: user.role, equals: admin }\``
    );
  }
  const test = tests[0]!;
  const path = b.output as string;
  const value = b[test];
  if (test === "exists") {
    if (typeof value !== "boolean")
      badEntry(entry, `${kind} output \`exists\` takes true or false`);
    return { path, test, expected: value };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    badEntry(
      entry,
      `${kind} output \`${test}\` compares text: quote the value, e.g. \`${test}: "${value}"\``
    );
  }
  const expected = value;
  if (typeof expected !== "string" || (expected === "" && test !== "equals")) {
    badEntry(entry, `${kind} output \`${test}\` needs a non-empty string`);
  }
  if (test === "matches") validatePattern(entry, expected, `${kind} output`);
  return { path, test, expected };
}

function outputCheckToYaml(check: OutputCheck): YamlOutputCheck {
  return { output: check.path, [check.test]: check.expected };
}

/**
 * Parse a `when:` guard — exactly one condition key: a UI condition
 * (exists|visible|hidden|text, the await/assert shapes) or `platform` (a static
 * per-run test). No `timeout` sibling: the guard is always evaluated with the
 * short assert grace, so a skipped block stays cheap on every clean run.
 */
function parseWhenCondition(raw: unknown): WhenCondition {
  const conditionKeys = `${WAIT_CONDITIONS.join(", ")}, platform, output`;
  if (raw === null || typeof raw !== "object") {
    badEntry({ when: raw }, `when needs exactly one condition key (${conditionKeys})`);
  }
  const b = raw as Record<string, unknown>;
  // A guard asks what is on the screen NOW, so "has it stopped moving yet" is
  // not a question it can ask. Say that outright, the way the assert form does,
  // rather than listing the keys the author could have written instead.
  if (IDLE_CONDITION in b) {
    badEntry(
      { when: raw },
      "when has no idle form — stillness is a wait, and a guard asks what is on the screen now. " +
        "Put `await: { idle: true }` before the block instead"
    );
  }
  if ("output" in b) return { kind: "output", check: parseOutputCheck(b, "when") };
  const present = [...WAIT_CONDITIONS, "platform"].filter((c) => c in b);
  if (present.length !== 1) {
    badEntry({ when: raw }, `when needs exactly one condition key (${conditionKeys})`);
  }
  if ("timeout" in b) {
    badEntry(
      { when: raw },
      "when takes no timeout — the guard is evaluated with the short assert grace so a skipped block never adds a full await wait"
    );
  }
  if (present[0] === "platform") {
    if (Object.keys(b).length !== 1) {
      badEntry({ when: raw }, "when.platform takes no other keys");
    }
    const p = b.platform;
    if (typeof p !== "string" || !(LAUNCH_PLATFORMS as readonly string[]).includes(p)) {
      badEntry({ when: raw }, `when.platform must be one of ${namedLaunchPlatforms().join(", ")}`);
    }
    return { kind: "platform", platform: p as WhenPlatform };
  }
  // A when guard is the await/assert fields minus `timeout` (rejected above,
  // so always undefined here) — spread the rest so a future WaitFields
  // addition reaches when guards the same way it reaches await/assert.
  const { timeout: _timeout, ...cond } = parseWaitFields(raw, "when");
  // `{{secret:NAME}}` resolves only inside the text-entry tools (a `type:`
  // step), never in condition evaluation, so a guard carrying one tests for
  // literal placeholder text that is never on screen: exists/visible/text
  // guards are permanently false and a `hidden` guard vacuously true. In an
  // assert that mistake fails loudly on the first run; here the guard silently
  // degenerates into a constant, so it fails at parse instead.
  const { selector, expectedText } = cond;
  // Walk the whole relation tree: a placeholder in a scope degrades the guard
  // exactly as one in the target's own fields would.
  const guardStrings: (string | undefined)[] = [expectedText];
  for (const s of selectorTree(selector)) {
    guardStrings.push(s.text, s.textMatches, s.textEquals, s.identifier, s.role);
  }
  for (const s of guardStrings) {
    if (s !== undefined && s.includes(SECRET_PLACEHOLDER_MARKER)) {
      badEntry(
        { when: raw },
        "when takes no {{secret:…}} placeholder — secrets resolve only in text-entry steps (`type:`), never in condition evaluation, so the guard tests literal placeholder text that is never on screen: permanently false (for `hidden`, vacuously true); use the literal on-screen text instead"
      );
    }
  }
  return { kind: "ui", ...cond };
}

/**
 * Nesting cap for block directives — the parse-side analog of flow-run's
 * MAX_RUN_DEPTH. A block directive is the only kind of step whose parse recurses
 * into child steps, and the yaml library happily materializes a cyclic alias
 * (`steps: &s … steps: *s`) as a cyclic object; without a cap that cycle escapes
 * parseFlow as a raw RangeError instead of a structured parse error.
 *
 * ONE counter shared by every block directive: a per-directive counter would let
 * an alternating chain evade all of them.
 */
export const MAX_BLOCK_DEPTH = 20;

/**
 * Guard a block directive's recursion depth. Called FIRST in a block's parse —
 * before its own key/shape checks — so an entry that has REACHED the cap reports
 * the depth rather than its second defect. That early call buys the error
 * PRECEDENCE only, not the cap itself: {@link parseBlockSteps} asserts again
 * before it recurses, so forgetting the early call costs a directive the
 * precedence and nothing more.
 */
function assertBlockDepth(raw: unknown, depth: number): void {
  if (depth >= MAX_BLOCK_DEPTH) {
    const directives = BLOCK_DIRECTIVE_KEYS.map((key) => `\`${key}:\``).join("/");
    const err = entryError(
      raw,
      `${directives} blocks nest deeper than ${MAX_BLOCK_DEPTH} levels — check for a cyclic YAML alias (\`steps: &s … steps: *s\`)`
    );
    blockDepthErrors.add(err);
    throw err;
  }
}

/** Depth cap errors, which stop a collecting parse: a cyclic alias would make it visit every path. */
const blockDepthErrors = new WeakSet<object>();

/** A step that {@link parseFlowCollecting} refused, at its authored position (see `walkSteps`). */
interface StepParseError {
  at: StepLevel[];
  error: unknown;
}

/** Where a collecting parse puts the errors of one step list, and the levels above it. */
interface StepErrorSink {
  errors: StepParseError[];
  within: StepLevel[];
}

/**
 * Parse a step list at block depth `depth`. Without `sink` the first bad step
 * throws; with it, each bad step goes into the sink and the rest still parse.
 * A depth cap error goes up to the top-level step that holds it, and ends the parse.
 * `shutdown` marks a file's `shutdown:` list.
 */
function parseStepList(
  entries: unknown[],
  depth: number,
  sink?: StepErrorSink,
  shutdown = false
): FlowStep[] {
  const steps: FlowStep[] = [];
  for (const [i, entry] of entries.entries()) {
    const at: StepLevel[] = [
      ...(sink?.within ?? []),
      shutdown ? { step: i + 1, shutdown: true } : { step: i + 1 },
    ];
    try {
      if (entry === null || typeof entry !== "object") {
        badEntry(entry, `${shutdown ? "shutdown step" : "step"} must be an object`);
      }
      steps.push(fromYamlStep(entry as YamlStep, depth, sink, at));
    } catch (err) {
      const tooDeep = blockDepthErrors.has(err as object);
      if (!sink || (tooDeep && depth > 0)) throw err;
      sink.errors.push({ at, error: err });
      if (tooDeep) break;
    }
  }
  return steps;
}

/**
 * Parse a block directive's sibling `steps:` list: non-empty, every entry an
 * object, each parsed one level deeper so the shared depth cap sees the whole
 * chain. `emptyDetail` is the directive's own message for an absent or empty
 * list — where an author lands when they wrote the guard but not the body.
 *
 * Asserts the depth cap here too, on the one path every block directive must go
 * through to recurse, so no directive can opt out of the cap by forgetting the
 * early {@link assertBlockDepth} call. `depth` is unchanged between the two
 * calls, so for a directive that made the early one this is a no-op — and no
 * input can make THIS assert the one that fires until a directive skips it.
 */
function parseBlockSteps(
  raw: Record<string, unknown>,
  depth: number,
  emptyDetail: string,
  sink?: StepErrorSink
): FlowStep[] {
  assertBlockDepth(raw, depth);
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) badEntry(raw, emptyDetail);
  return parseStepList(raw.steps as unknown[], depth + 1, sink);
}

/**
 * Parse a `when` step: `{ when: <condition>, steps: [<step>, …] }` — a guarded
 * block whose steps run only when the condition holds. Deliberately no `else`:
 * a when block exists to restore determinism (dismiss the interstitial, get back
 * on the known path), so paths may only reconverge, never diverge.
 */
function parseWhenStep(
  raw: Record<string, unknown>,
  depth: number,
  sink?: StepErrorSink,
  at: StepLevel[] = []
): FlowStep {
  assertBlockDepth(raw, depth);
  if ("else" in raw) {
    badEntry(
      raw,
      "when has no else — paths may only reconverge, never diverge; two genuinely different paths are two e2e tests"
    );
  }
  if (!Object.keys(raw).every((k) => k === "when" || k === "steps")) {
    badEntry(raw, "a when step takes exactly { when: <condition>, steps: [...] }");
  }
  const condition = parseWhenCondition(raw.when);
  const steps = parseBlockSteps(
    raw,
    depth,
    "when needs a non-empty steps list to guard",
    sink && { errors: sink.errors, within: intoStep(at, { when: true }) }
  );
  return { kind: "when", condition, steps };
}

/**
 * Parse a `device` step, `{ device: <name>, steps: [...] }`: its steps run on
 * the device the test's `devices:` declares under that name.
 */
function parseDeviceStep(
  raw: Record<string, unknown>,
  depth: number,
  sink?: StepErrorSink,
  at: StepLevel[] = []
): FlowStep {
  assertBlockDepth(raw, depth);
  if (!Object.keys(raw).every((k) => k === "device" || k === "steps")) {
    badEntry(raw, "a device step takes exactly { device: <name from devices:>, steps: [...] }");
  }
  if (typeof raw.device !== "string" || !DEVICE_NAME.test(raw.device)) {
    badEntry(raw, "device must name a device of the top-level `devices:` map");
  }
  const steps = parseBlockSteps(
    raw,
    depth,
    "device needs a non-empty steps list",
    sink && { errors: sink.errors, within: intoStep(at, { device: raw.device as string }) }
  );
  return { kind: "device", device: raw.device as string, steps };
}

/** A name in `devices:`. */
const DEVICE_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** What is wrong with `name` as a name in `devices:`, or undefined. */
export function deviceNameProblem(name: string): string | undefined {
  return DEVICE_NAME.test(name)
    ? undefined
    : `device name ${JSON.stringify(name)} must start with a letter and hold only letters, digits, _, and -`;
}

function deviceFileError(detail: string, stage = "flow_file_validate"): FailureError {
  return new FailureError(`Invalid e2e test file: ${detail}`, {
    error_code: FAILURE_CODES.FLOW_FILE_INVALID,
    failure_stage: stage,
    failure_area: "tool_server",
    error_kind: "validation",
  });
}

/** Parse the top-level `devices:` map. */
function parseDevices(raw: unknown): Record<string, FlowRequires> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw deviceFileError(
      "devices must map each device name to its requirements, for example `NAME: { platform: ios }`",
      "flow_file_parse"
    );
  }
  const out: Record<string, FlowRequires> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length < 2) {
    throw deviceFileError(
      "devices must name two or more devices; a test on one device uses requires instead",
      "flow_file_parse"
    );
  }
  for (const [name, value] of entries) {
    const problem = deviceNameProblem(name);
    if (problem) throw deviceFileError(problem, "flow_file_parse");
    // `{}` and an empty value accept any device, as a file without `requires` does.
    const empty =
      value === null ||
      (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
    out[name] = empty ? {} : parseRequires(value);
  }
  return out;
}

/**
 * The rules of `devices:` and `device:` blocks that span the whole file: no
 * `requires` beside `devices:`, blocks only at the top level of `steps:` and
 * `shutdown:`, and every block naming a declared device.
 */
function assertDeviceBlocks(flow: FlowFile): void {
  if (flow.devices && flow.requires) {
    throw deviceFileError(
      "a test with devices has no top-level requires: put the requirements of each device under its name in devices"
    );
  }
  const undeclared = new Set<string>();
  const walk = (list: readonly FlowStep[], topLevel: boolean) => {
    for (const step of list) {
      if (step.kind === "device") {
        if (!topLevel) {
          throw deviceFileError(
            `the device block for ${step.device} is inside another block: device blocks go only at the top level of steps and shutdown`
          );
        }
        if (!flow.devices || !Object.hasOwn(flow.devices, step.device)) {
          undeclared.add(step.device);
        }
      }
      const inner = blockSteps(step);
      if (inner) walk(inner, false);
    }
  };
  walk(flow.steps, true);
  walk(flow.shutdown ?? [], true);
  if (undeclared.size > 0) {
    const names = [...undeclared].join(", ");
    throw deviceFileError(
      flow.devices
        ? `device ${names} is not declared under devices, which names ${Object.keys(flow.devices).join(", ")}`
        : `device ${names} needs a top-level devices map that declares it`
    );
  }
}

/** Whether the file declares devices or holds a `device:` block. */
export function usesDevices(flow: FlowFile): boolean {
  return (
    flow.devices !== undefined ||
    [...flow.steps, ...(flow.shutdown ?? [])].some((step) => step.kind === "device")
  );
}

/**
 * The report/display name of a `run:` target — its YAML basename stem. Parse
 * guarantees the stem is a safe flow name, so this is also the fragment's
 * attribution in step reports — except when the stem collides with the root
 * flow's name, where the runner substitutes the as-written path minus the
 * extension, or `./<stem>` for a bare spelling (see runDisplayName in
 * flow-run.ts).
 */
export function runTargetName(target: string): string {
  return path.posix.basename(target, ".yaml");
}

/**
 * Shape-check a `run:` value: a relative, forward-slashed path whose final
 * segment is a flow name, with the `.yaml` extension optional (see
 * {@link completeRunExtension}). `..` is deliberately legal — shared fragments
 * may live outside the flows dir, and a fragment reaching sideways to
 * `../shared/login.yaml` is a documented layout. Only the SHAPE is checked here;
 * nothing about WHERE the path lands. At run time execRunStep joins it onto the
 * containing flow file's own directory and resolves the result with kernel
 * semantics (see canonicalFlowPath in flow-file-refs.ts) — deliberately not a
 * lexical collapse, since a `..` after a symlinked component names the parent of
 * the link's target, not of the spelling. There is no path fence there: a target
 * runs if the tool server can read it, and fails with that file's own ENOENT if
 * it cannot.
 */
function parseRunTarget(raw: unknown, value: unknown): string {
  // The body arrives uncoerced because YAML renders a valueless `run:` (and
  // `run: ~` / `run: null`) as null, and bare scalars as booleans/numbers.
  // String()-ing those before the checks below would hand completeRunExtension
  // the plausible names "null"/"true"/"123" — and since a bare name is
  // ACCEPTED, a directive with no target at all would silently become a live
  // reference to a `null.yaml`, and would run one that happened to sit beside
  // the flow. The rejection keeps the completion below applying only to targets
  // an author actually wrote.
  if (typeof value !== "string") {
    badEntry(
      raw,
      value === null || value === undefined
        ? "`run` has no target — give it a YAML path relative to this e2e test's file, e.g. `run: fragments/login.yaml`"
        : "a `run` target must be a YAML path string relative to this e2e test's file, e.g. `run: fragments/login.yaml`"
    );
  }
  if (value.includes("\\")) {
    badEntry(raw, "a `run` path uses forward slashes, e.g. `run: fragments/login.yaml`");
  }
  // posix.isAbsolute catches `/...`; the drive-letter test catches every win32
  // device form — absolute ("C:/") and drive-RELATIVE ("C:foo", which even
  // win32.isAbsolute passes but which resolves against the drive's cwd). No
  // `\`-separated absolute survives the backslash rejection above.
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    badEntry(raw, "a `run` path must be relative to the e2e test file that references it");
  }
  const target = completeRunExtension(value);
  if (!target.endsWith(".yaml")) {
    if (target.toLowerCase().endsWith(".yaml")) {
      badEntry(raw, "a `run` path must use the lowercase .yaml extension");
    }
    // Reached only when completion declined the value, so the bare-name form is
    // quoted too: "must end in .yaml" alone would contradict the documented rule
    // for an author who deliberately left the extension off and tripped the
    // charset (`run: my flow`) or a trailing slash (`run: shared/`).
    badEntry(raw, "a `run` path must end in .yaml, or name a sibling e2e test (`run: login`)");
  }
  if (!FLOW_FILE_NAME_PATTERN.test(path.posix.basename(target))) {
    badEntry(
      raw,
      `a \`run\` target's filename must match ${FLOW_FILE_NAME_PATTERN} — letters, digits, underscore, hyphen before the .yaml`
    );
  }
  return target;
}

function parseScriptStep(raw: unknown, body: unknown): FlowStep {
  if (typeof body === "string") {
    badEntry(
      raw,
      "a `script` step takes a map, not a bare path — write `script: { path: scripts/seed.mjs }`"
    );
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    badEntry(
      raw,
      "script needs { path, timeout?, env? }, e.g. `script: { path: scripts/seed.mjs }`"
    );
  }
  const b = body as Record<string, unknown>;
  rejectUnknownKeys(raw, b, ["path", "timeout", "env"], "script");
  const step: Extract<FlowStep, { kind: "script" }> = {
    kind: "script",
    path: parseScriptPath(raw, b.path),
  };
  if (b.timeout !== undefined) step.timeout = parseScriptTimeout(raw, b.timeout);
  if (b.env !== undefined) {
    const problem = scriptEnvProblem(b.env);
    if (problem) badEntry(raw, `script.env ${problem}`);
    step.env = b.env as FlowEnv;
  }
  return step;
}

/**
 * Why `value` is not a map of names to strings, or undefined. Shared by the
 * test file's `vars:`, a run's vars and a step's `env:`, so every channel
 * refuses the same inputs. Values must be strings: YAML would turn an unquoted
 * `0800` into the number 800 and `yes` into true, and a script would receive
 * something other than what the file shows.
 */
function nameMapProblem(value: unknown, example: string): string | undefined {
  // A plain record only: a YAML `!!omap` or `!!set` parses to a Map or a Set,
  // whose entries Object.entries would silently drop.
  if (
    value === null ||
    typeof value !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    return `must be a map of names to string values, e.g. ${example}`;
  }
  for (const [name, entry] of Object.entries(value)) {
    if (!VAR_NAME_RE.test(name)) {
      return `has an invalid name ${escapeInline(JSON.stringify(name))}: use letters, digits and _, not starting with a digit`;
    }
    if (name === "__proto__") return "cannot set __proto__";
    if (typeof entry === "number" || typeof entry === "boolean") {
      return `has a non-string value for ${name}: quote it, e.g. \`${name}: "${entry}"\``;
    }
    if (typeof entry !== "string") return `has a non-string value for ${name}`;
    // A script gets every value as an environment variable, which the
    // operating system ends at a NUL.
    if (entry.includes("\0")) return `has a NUL character in the value of ${name}`;
  }
  return undefined;
}

/**
 * Why `value` cannot be a set of vars (the file's `vars:` or a run's), or
 * undefined. A var reaches every step and every script, the first included,
 * which runs before any script returned a value, so a value takes no reference:
 * only literal text and `{{secret:NAME}}` placeholders.
 */
export function flowVarsProblem(value: unknown): string | undefined {
  const problem = nameMapProblem(value, "`vars: { USER_NAME: alice }`");
  if (problem) return problem;
  for (const [name, entry] of Object.entries(value as FlowVars)) {
    const valueProblem = varValueProblem(entry);
    if (valueProblem) return `${name} ${valueProblem}`;
  }
  return undefined;
}

/**
 * Why `value` cannot be a script step's `env:`, or undefined. Its values may
 * reference the run's vars and outputs, which resolve when the step runs.
 */
export function scriptEnvProblem(value: unknown): string | undefined {
  const problem = nameMapProblem(value, '`env: { PORT: "8080" }`');
  if (problem) return problem;
  for (const [name, entry] of Object.entries(value as FlowEnv)) {
    const referenceProblem = outputReferenceProblem(entry) ?? varReferenceProblem(entry);
    if (referenceProblem) return `${name} ${escapeInline(referenceProblem)}`;
  }
  return undefined;
}

/**
 * A tool's vars or env map, named `label` in the refusal. Zod drops an own
 * `__proto__` key while it parses a record, so {@link flowVarsProblem} would
 * never see it and the other names would be written as if the call were valid.
 * The check runs on the input as sent instead.
 */
export function nameRecordSchema<T extends z.ZodType>(value: T, label: "vars" | "env") {
  return z.preprocess(
    (input, ctx) => {
      if (input !== null && typeof input === "object" && Object.hasOwn(input, "__proto__")) {
        ctx.addIssue({ code: "custom", message: `${label} cannot set __proto__` });
      }
      return input;
    },
    z.record(z.string(), value)
  );
}

export function parseScriptPath(raw: unknown, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    badEntry(
      raw,
      `a \`script\` step needs a \`path\` — a ${SCRIPT_EXTENSIONS_FOR_MESSAGE} file path relative to this e2e test's file, e.g. \`script: { path: scripts/seed.mjs }\``
    );
  }
  if (value.includes("\\")) {
    badEntry(raw, "a `script` path uses forward slashes, e.g. `path: scripts/seed.mjs`");
  }
  // posix.isAbsolute catches `/...`; the drive-letter test catches the win32
  // forms it does not — absolute ("C:/") and drive-RELATIVE ("C:foo", which
  // resolves against that drive's own current directory).
  if (path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    badEntry(raw, "a `script` path must be relative to the e2e test file that references it");
  }
  if (!SCRIPT_FILE_EXTENSIONS.some((extension) => value.endsWith(extension))) {
    const lower = value.toLowerCase();
    const miscased = SCRIPT_FILE_EXTENSIONS.find((extension) => lower.endsWith(extension));
    if (miscased) {
      badEntry(raw, `a \`script\` path must use the lowercase ${miscased} extension`);
    }
    // Node's own error for `require` in a `.js` file it read as an ES module
    // ends by advising this rename, so a path that arrives here with it is
    // usually following that advice and needs the way out, not the list again.
    const commonJsOnly = COMMONJS_ONLY_EXTENSIONS.find((extension) => lower.endsWith(extension));
    if (commonJsOnly) {
      badEntry(
        raw,
        `a \`script\` path must end in ${SCRIPT_EXTENSIONS_FOR_MESSAGE}, and ${commonJsOnly} is not accepted — where the project's package.json sets "type": "module", use \`import\` in the script in place of \`require\``
      );
    }
    badEntry(
      raw,
      `a \`script\` path must end in ${SCRIPT_EXTENSIONS_FOR_MESSAGE} — a JavaScript or TypeScript file`
    );
  }
  if (!SCRIPT_FILE_NAME_PATTERN.test(path.posix.basename(value))) {
    badEntry(
      raw,
      `a \`script\` path's filename must match ${SCRIPT_FILE_NAME_PATTERN} — letters, digits, underscore, hyphen before the extension`
    );
  }
  return value;
}

/** The spellings that pin a file to CommonJS, which {@link SCRIPT_FILE_EXTENSIONS} leaves out. */
const COMMONJS_ONLY_EXTENSIONS = [".cjs", ".cts"] as const;

/** ".mjs, .mts, .js or .ts", for the messages that name every spelling a script may take. */
const SCRIPT_EXTENSIONS_FOR_MESSAGE = `${SCRIPT_FILE_EXTENSIONS.slice(0, -1).join(", ")} or ${SCRIPT_FILE_EXTENSIONS.slice(-1)[0]}`;

/**
 * The `timeout` a `script` step may carry, in milliseconds. The finiteness
 * check is not redundant: YAML `.inf` is typeof number and greater than 0. The
 * executor clamps whatever survives to the host's configured maximum and says
 * so in the step's report.
 *
 * The floor is {@link MIN_SCRIPT_TIMEOUT_MS} — the same constant the executor
 * floors the host's `scripts.maxTimeoutMs` to, read from one place rather than
 * spelled twice: a parse floor above the run-time one would refuse a limit the
 * host would have honoured, and one below it would accept a limit the host
 * silently raises. Its value is sized from the fixed cost of the step rather
 * than from the script — a fork, a Node boot, the runner preload and the
 * script's own import all run before the first line the limit is meant to
 * bound.
 *
 * No other millisecond option shares that floor. Each draws its bound from the
 * work it measures: `await`'s `timeout` takes 1
 * and `wait` takes 0, `idle`'s `timeout` carries a 600ms floor derived from the
 * settle reads it has to fit, and `idle.stableFor` a bounded integer range.
 * What this one measures starts a PROCESS first, so a limit under the floor
 * buys no short step — it buys one that ends at its time limit, or one whose
 * verdict tracks how busy the host was, and either way an errored script step
 * stops the flow. `timeout: 0.5` is the extreme of it:
 * Node holds no timer under 1ms, so the report quotes back a limit that never
 * ran. Refused here, deviceless and naming the key, rather than after the run
 * has started.
 */
export function parseScriptTimeout(raw: unknown, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    badEntry(raw, "script.timeout needs a positive number of milliseconds (e.g. `timeout: 30000`)");
  }
  if (value < MIN_SCRIPT_TIMEOUT_MS) {
    badEntry(
      raw,
      `script.timeout is in milliseconds and needs at least ${MIN_SCRIPT_TIMEOUT_MS} — the step ` +
        `spends its first tens of milliseconds starting the Node process, so ${value} leaves the ` +
        `script too little to run in and errors the step (30 seconds is \`timeout: 30000\`)`
    );
  }
  return value as number;
}

interface StepField {
  where: string;
  /**
   * A second spelling of the same field, when the parse cannot tell which one
   * the author wrote. Set only by the gesture targets — see
   * {@link gestureTargetPath}.
   */
  altWhere?: string;
  value: string;
  /**
   * Writes the resolved value back. Absent on a field that takes no output
   * reference: a regex pattern, or what decides which test or file a step
   * names.
   */
  set?: (value: unknown) => void;
  /** A `tool:` argument: a whole-value reference keeps its JSON type. */
  typed?: boolean;
  /**
   * What the parser asks of the field as written, asked again of the resolved
   * value: `visible` for a selector, which an empty or blank value would let
   * match any element, `nonEmpty` for text a check compares with or a step
   * types, `url` for a launch URL, which needs a scheme.
   */
  required?: "visible" | "nonEmpty" | "url";
  /** The launch-map key of the entry the field belongs to: a run resolves only the entry its device reads. */
  launchEntry?: string;
  /**
   * Takes a var that holds a `{{secret:NAME}}` placeholder: text a step types,
   * a tool's arguments and a launch URL, where the tool resolves the
   * placeholder as it would one spelled in the file. Anywhere else the
   * placeholder would be compared as literal text that is never on screen.
   */
  secretOk?: boolean;
}

/** A selector's own string leaves, addressed by their YAML spellings. */
function* selectorFields(sel: FlowSelector, where: string): Generator<StepField> {
  if (sel.text !== undefined) {
    yield {
      where: `${where}.text`,
      value: sel.text,
      set: (v) => (sel.text = v as string),
      required: "visible",
    };
  }
  // `textMatches` spells `text: { matches }` in the file (see selectorToYaml).
  if (sel.textMatches !== undefined)
    yield { where: `${where}.text.matches`, value: sel.textMatches };
  // `textEquals` spells `text: { equals }`. Unlike a pattern it takes a var: a
  // value is compared as text, so an exact check on a value a var holds needs it.
  if (sel.textEquals !== undefined) {
    yield {
      where: `${where}.text.equals`,
      value: sel.textEquals,
      set: (v) => (sel.textEquals = v as string),
      required: "visible",
    };
  }
  if (sel.identifier !== undefined) {
    yield {
      where: `${where}.id`,
      value: sel.identifier,
      set: (v) => (sel.identifier = v as string),
      required: "visible",
    };
  }
  if (sel.role !== undefined) {
    yield {
      where: `${where}.role`,
      value: sel.role,
      set: (v) => (sel.role = v as string),
      required: "visible",
    };
  }
  for (const relation of SELECTOR_RELATIONS) {
    const nested = sel[relation];
    if (nested !== undefined) yield* selectorFields(nested, `${where}.${relation}`);
  }
}

/**
 * Every string leaf of a `tool` step's args, addressed by its own path.
 *
 * `args:` is the one step body the parser does not constrain, so a YAML anchor
 * can make it cyclic (`args: &a { self: *a }`) and the walk has to survive one
 * rather than blow the stack. `seen` holds the containers on the current path
 * only: a node reached twice down two different branches is two real leaves and
 * must be yielded twice, while a node that contains itself is dropped at the
 * point it closes the loop.
 *
 * `set` is absent under the arguments of `e2e-execute` other than `vars`:
 * which test a nested run starts, and from where, is checked before the run
 * and must be spelled in the file.
 */
function* argFields(
  value: unknown,
  where: string,
  set: ((value: unknown) => void) | undefined,
  typed = true,
  seen: Set<object> = new Set()
): Generator<StepField> {
  if (typeof value === "string") {
    yield { where, value, ...(set ? { set, typed, secretOk: true } : {}) };
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  const settable = set !== undefined;
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      yield* argFields(
        item,
        `${where}[${i}]`,
        settable ? (v) => (value[i] = v) : undefined,
        typed,
        seen
      );
    }
  } else if (value instanceof Map) {
    // `%YAML 1.1` + `!!omap` materializes a real Map, whose entries
    // Object.entries reports as none.
    for (const [key, item] of value) {
      yield* argFields(
        item,
        `${where}.${String(key)}`,
        settable ? (v) => value.set(key, v) : undefined,
        typed,
        seen
      );
    }
  } else if (value instanceof Set) {
    // `!!set` members ARE the values, so they carry no key of their own and the
    // path stays the container's.
    for (const item of value) yield* argFields(item, where, undefined, typed, seen);
  } else {
    const record = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(record)) {
      // A key is spelled in the file: only values resolve.
      if (holdsReferenceMarker(key)) yield { where: `${where}.${key}`, value: key };
      yield* argFields(
        item,
        `${where}.${key}`,
        settable ? (v) => (record[key] = v) : undefined,
        typed,
        seen
      );
    }
  }
  seen.delete(value);
}

function* toolArgFields(step: Extract<FlowStep, { kind: "tool" }>): Generator<StepField> {
  if (canonicalToolId(step.name) !== "e2e-execute") {
    yield* argFields(step.args, "args", () => {});
    return;
  }
  // A var value is text; `vars: "{{output:map}}"` names a whole map.
  for (const [key, item] of Object.entries(step.args)) {
    if (holdsReferenceMarker(key)) yield { where: `args.${key}`, value: key };
    const settable = key === "vars" ? (v: unknown) => (step.args[key] = v) : undefined;
    yield* argFields(item, `args.${key}`, settable, typeof item === "string");
  }
}

/**
 * Where a gesture step's target sits in the file: `tap.on` for the options
 * form, `tap` for the bare one.
 *
 * `pinch` and `rotate` have only the options form, so those are certain. `tap`
 * and `long-press` take both, and the parsed step keeps no record of which was
 * written — `duration` is optional in long-press's options form and `times: 1`
 * normalizes to `undefined`, so a step carrying neither could have been spelled
 * either way (`button: left` and `modifiers: []` normalize away too). The
 * refusal uses `alt` to offer both paths when the original spelling is unknown.
 */
function gestureTargetPath(
  step: Extract<FlowStep, { kind: "tap" | "long-press" | "pinch" | "rotate" }>
): { path: string; alt?: string } {
  if (step.kind === "pinch" || step.kind === "rotate") return { path: `${step.kind}.on` };
  const option =
    step.kind === "tap" ? (step.times ?? step.button ?? step.modifiers) : step.duration;
  if (option !== undefined) return { path: `${step.kind}.on` };
  return { path: step.kind, alt: `${step.kind}.on` };
}

function* conditionFields(
  kind: string,
  cond: {
    condition: WaitCondition;
    selector: FlowSelector;
    expectedText?: string;
    textMatch?: TextMatchMode;
  }
): Generator<StepField> {
  yield* selectorFields(
    cond.selector,
    cond.condition === "text" ? `${kind}.text.in` : `${kind}.${cond.condition}`
  );
  if (cond.expectedText !== undefined) {
    yield {
      where: cond.textMatch ? `${kind}.text.${cond.textMatch}` : `${kind}.text`,
      value: cond.expectedText,
      ...(cond.textMatch === "matches"
        ? {}
        : { set: (v) => (cond.expectedText = v as string), required: "nonEmpty" as const }),
    };
  }
}

function* outputCheckFields(kind: string, check: OutputCheck): Generator<StepField> {
  if (typeof check.expected !== "string") return;
  yield {
    where: `${kind}.${check.test}`,
    value: check.expected,
    ...(check.test === "matches" ? {} : { set: (v) => (check.expected = v as string) }),
    ...(check.test === "contains" ? { required: "nonEmpty" as const } : {}),
  };
}

/** The string fields of a step's own body, not of the steps a block holds. */
function* outputReferenceFields(step: FlowStep): Generator<StepField> {
  switch (step.kind) {
    // Narration: a run's verdict never counts an echo, so one that could not
    // resolve a reference would stop the run and still read as a pass.
    case "echo":
      yield { where: "echo", value: step.message };
      return;
    case "tool":
      yield* toolArgFields(step);
      return;
    case "type":
      yield* selectorFields(step.into, "type.into");
      yield {
        where: "type.text",
        value: step.text,
        set: (v) => (step.text = v as string),
        required: "nonEmpty",
        secretOk: true,
      };
      return;
    case "await":
    case "assert":
      yield* conditionFields(step.kind, step);
      return;
    case "output-check":
      yield* outputCheckFields("assert", step.check);
      return;
    case "when":
      if (step.condition.kind === "ui") yield* conditionFields("when", step.condition);
      if (step.condition.kind === "output") yield* outputCheckFields("when", step.condition.check);
      return;
    case "tap":
    case "long-press":
    case "pinch":
    case "rotate": {
      if (!step.selector) return;
      const { path, alt } = gestureTargetPath(step);
      for (const field of selectorFields(step.selector, path)) {
        // Every path this walk yields opens with `path`, so the alternative
        // spelling is that prefix swapped for the other one.
        yield alt ? { ...field, altWhere: `${alt}${field.where.slice(path.length)}` } : field;
      }
      return;
    }
    // Both ends are optional and either may be a bare point, so each is
    // guarded on its own. Neither spelling is ambiguous the way a `tap`'s is:
    // `from`/`to` exist only in the options form, so there is no `altWhere`.
    case "swipe":
      if (step.from && "selector" in step.from) {
        yield* selectorFields(step.from.selector, "swipe.from");
      }
      if (step.to && "selector" in step.to) {
        yield* selectorFields(step.to.selector, "swipe.to");
      }
      return;
    case "scroll-to":
      yield* selectorFields(step.target, "scroll-to.target");
      if (step.within) yield* selectorFields(step.within, "scroll-to.within");
      if (step.from && "selector" in step.from) {
        yield* selectorFields(step.from.selector, "scroll-to.from");
      }
      return;
    case "snapshot":
      // The baseline is keyed by the crop selector, so it is spelled in the file.
      if (step.cropOn) {
        for (const field of selectorFields(step.cropOn, "snapshot.cropOn")) {
          yield { where: field.where, value: field.value };
        }
      }
      return;
    // Which app and which test a step starts are spelled in the file. The
    // link a launch starts the app with is not.
    case "launch": {
      const app = step.app;
      if (typeof app === "string") {
        yield { where: "launch", value: app };
        return;
      }
      for (const [key, entry] of Object.entries(app)) {
        if (typeof entry !== "object" || entry === null || !("url" in entry)) {
          yield* argFields(entry, `launch.${key}`, undefined);
          continue;
        }
        const { url, ...rest } = entry;
        yield* argFields(rest, `launch.${key}`, undefined);
        if (url === undefined) continue;
        yield {
          where: `launch.${key}.url`,
          value: url,
          set: (v) => (entry.url = v as string),
          required: "url",
          secretOk: true,
          launchEntry: key,
        };
      }
      return;
    }
    case "run":
      yield { where: "run", value: step.flow };
      return;
    // A script's env values resolve when the step runs, over the run's vars
    // (`runFlowScriptStep`), and parse through `scriptEnvProblem`.
    case "device":
    case "script":
    case "idle":
    case "wait":
    case "fold":
    case "system-settings":
      return;
    default: {
      const unclassified: never = step;
      void unclassified;
      return;
    }
  }
}

/** Whether `text` holds a `{{var:...}}` or `{{output:...}}` reference, resolved when the step runs. */
export function holdsReferenceMarker(text: string): boolean {
  return holdsOutputMarker(text) || holdsVarMarker(text);
}

/**
 * `step` with each var and output reference in its own fields resolved, as a
 * copy; the steps a block holds resolve when they run. Vars resolve first: a
 * var's value holds no reference, and an output's value is never read for one.
 * With `platform`, a launch resolves only the entry that platform's device
 * reads. Throws a {@link StepReferenceError}.
 */
export function resolveStepReferences<S extends FlowStep>(
  step: S,
  output: FlowOutput,
  vars: FlowVars,
  platform?: string
): S {
  if (![...outputReferenceFields(step)].some((field) => holdsReferenceMarker(field.value))) {
    return step;
  }
  const copy = structuredClone(step);
  linkCopy(step, copy);
  const fields = [...outputReferenceFields(copy)];
  // A launch entry for another platform does not run, so its references
  // need no value: a script before the launch may produce only this one.
  const runs =
    platform !== undefined && copy.kind === "launch" && typeof copy.app !== "string"
      ? launchEntryKey(copy.app, platform)
      : undefined;
  for (const field of fields) {
    if (!field.set || !holdsReferenceMarker(field.value)) continue;
    if (platform !== undefined && field.launchEntry !== undefined && field.launchEntry !== runs) {
      continue;
    }
    let value: unknown = field.value;
    if (holdsVarMarker(field.value)) {
      const secret = field.secretOk ? undefined : secretVarNames(field.value, vars)[0];
      if (secret !== undefined) throw new VarReferenceError(secretVarReason(field.where, secret));
      value = field.typed ? resolveVarValue(field.value, vars) : resolveVarText(field.value, vars);
    }
    if (typeof value === "string" && holdsOutputMarker(value)) {
      value = field.typed ? resolveOutputValue(value, output) : resolveOutputText(value, output);
    }
    if (field.required === "visible" && !hasVisibleText(value as string)) {
      throw new StepReferenceError(
        `\`${field.where}\` resolved to ${JSON.stringify(value)}, which has no visible text and would match any element`
      );
    }
    if (field.required === "nonEmpty" && value === "") {
      throw new StepReferenceError(`\`${field.where}\` resolved to an empty value`);
    }
    if (field.required === "url") {
      const problem = launchUrlProblem(field.where, value as string);
      if (problem) throw new StepReferenceError(problem);
    }
    field.set(value);
  }
  return copy;
}

/** Each object of a copy {@link resolveStepReferences} made, to the object of the step it copied. */
const referenceSources = new WeakMap<object, object>();

/**
 * The object of the step as written that `part` was copied from when the step
 * resolved its references; `part` itself when it is no such copy. A recording
 * changes the step it saves through it.
 */
export function referenceSource<T extends object>(part: T): T {
  return (referenceSources.get(part) as T | undefined) ?? part;
}

function linkCopy(source: unknown, copy: unknown): void {
  if (typeof source !== "object" || source === null) return;
  if (typeof copy !== "object" || copy === null) return;
  referenceSources.set(copy, referenceSource(source));
  for (const [key, value] of Object.entries(source)) {
    linkCopy(value, (copy as Record<string, unknown>)[key]);
  }
}

function secretVarReason(where: string, name: string): string {
  return (
    `\`${where}\` takes {{var:${name}}}, whose value is a {{secret:...}} placeholder. ` +
    "A secret resolves only in text a step types, a tool's arguments, a launch url, and a script's env; " +
    "here it would be compared as literal text that is never on screen"
  );
}

/**
 * Why a field of the step's own body takes a var of `vars` whose value is a
 * `{{secret:NAME}}` placeholder where a secret cannot go, or undefined: the
 * refusal {@link resolveStepReferences} gives when the step runs.
 */
export function secretVarProblem(step: FlowStep, vars: FlowVars): string | undefined {
  for (const field of outputReferenceFields(step)) {
    if (!field.set || field.secretOk) continue;
    const secret = secretVarNames(field.value, vars)[0];
    if (secret !== undefined) return secretVarReason(field.where, secret);
  }
  return undefined;
}

/**
 * Why a field of the step's own body holds a reference it cannot, or
 * undefined.
 */
function stepReferenceProblem(step: FlowStep): string | undefined {
  for (const field of outputReferenceFields(step)) {
    if (!holdsReferenceMarker(field.value)) continue;
    const locator = escapeInline(
      field.altWhere
        ? `\`${field.where}\` (spelled \`${field.altWhere}\` if the target sits under \`on:\`)`
        : `\`${field.where}\``
    );
    if (field.set) {
      const problem = outputReferenceProblem(field.value) ?? varReferenceProblem(field.value);
      if (problem) return `${locator} ${escapeInline(problem)}`;
      continue;
    }
    const rendered =
      field.value.length > MAX_ENTRY_RENDER_CHARS
        ? `${field.value.slice(0, MAX_ENTRY_RENDER_CHARS)}…`
        : field.value;
    return (
      `${locator} takes no {{output:...}} or {{var:...}} reference. ` +
      `Replace it with the literal value the step needs: ${escapeInline(JSON.stringify(rendered))}`
    );
  }
  return undefined;
}

/**
 * Why a step of `steps` (blocks included) references a var that `vars` does
 * not set and gives no fallback, or undefined. A run asks it before the first
 * step, and of a `run:` fragment when it loads, since every var is known then.
 *
 * A launch url needs its vars only on the platform whose device reads its
 * entry: with `platform`, only that entry counts; without, only a var every
 * entry of the map needs, which no platform can run without. In a `device:`
 * block, the platform of the device `devicePlatforms` gives its name counts.
 */
export function unsetVarProblem(
  steps: FlowStep[],
  vars: FlowVars,
  {
    label = "Step",
    trail = [],
    platform,
    devicePlatforms,
  }: {
    label?: string;
    trail?: number[];
    platform?: string;
    devicePlatforms?: Readonly<Record<string, string>>;
  } = {}
): string | undefined {
  for (const [i, step] of steps.entries()) {
    const at = [...trail, i + 1];
    const fields: Array<{ where: string; value: string; launchEntry?: string }> = [
      ...outputReferenceFields(step),
    ];
    if (step.kind === "script" && step.env) {
      for (const [name, value] of Object.entries(step.env)) {
        fields.push({ where: `script.env.${name}`, value });
      }
    }
    const needed = step.kind === "launch" ? launchVarFilter(step.app, platform) : undefined;
    for (const field of fields) {
      for (const name of requiredVarNames(field.value)) {
        if (field.launchEntry !== undefined && needed && !needed(field.launchEntry, name)) continue;
        if (!varIsSet(vars, name)) {
          return (
            `${label} ${at.join(".")} (\`${step.kind}\`): \`${field.where}\` takes {{var:${name}}}, ` +
            `but ${missingVarReason(name, vars)}. Set it in the e2e test's \`vars:\` or with ` +
            `\`--var ${name}=...\`, or give the reference a fallback: \`{{var:${name} ?? ...}}\``
          );
        }
      }
    }
    const inner = blockSteps(step);
    const problem = inner
      ? unsetVarProblem(inner, vars, {
          label,
          trail: at,
          platform: step.kind === "device" ? devicePlatforms?.[step.device] : platform,
          devicePlatforms,
        })
      : undefined;
    if (problem) return problem;
  }
  return undefined;
}

/**
 * Whether a run on `platform` needs var `name` of a launch entry: only in the
 * entry that platform reads, or, with no platform, when every entry needs it.
 */
function launchVarFilter(
  app: Launch,
  platform: string | undefined
): ((entry: string, name: string) => boolean) | undefined {
  if (typeof app === "string") return undefined;
  if (platform !== undefined) {
    const runs = launchEntryKey(app, platform);
    return (entry) => entry === runs;
  }
  const needs = Object.values(app).map((entry) =>
    typeof entry === "object" && entry !== null && "url" in entry && entry.url !== undefined
      ? new Set(requiredVarNames(entry.url))
      : new Set<string>()
  );
  return (_entry, name) => needs.every((names) => names.has(name));
}

function assertOutputReferences(steps: FlowStep[], trail: number[] = [], label = "Step"): void {
  steps.forEach((step, i) => {
    const at = [...trail, i + 1];
    const problem = stepReferenceProblem(step);
    if (problem) {
      throw new FailureError(`${label} ${at.join(".")} (\`${step.kind}\`): ${problem}`, {
        error_code: FAILURE_CODES.FLOW_ENTRY_UNRECOGNIZED,
        failure_stage: "flow_output_reference",
        failure_area: "tool_server",
        error_kind: "validation",
      });
    }
    const inner = blockSteps(step);
    if (inner) assertOutputReferences(inner, at, label);
  });
}

const SWIPE_DIRECTIONS: readonly SwipeDirection[] = ["up", "down", "left", "right"];

const SWIPE_OPTION_KEYS = ["from", "direction", "to", "by", "momentum", "duration"] as const;

/**
 * Parse a swipe's `by:` delta: signed normalized fractions of the screen. Each
 * present axis must be a non-zero number in [-1, 1]. The combined travel VECTOR
 * must then clear {@link SWIPE_MIN_TRAVEL}, or it is rejected as a tap in
 * disguise — gated on magnitude, not per axis, so a diagonal whose components
 * are each sub-floor still passes when its length does.
 */
function parseSwipeBy(raw: unknown, entry: unknown): { x?: number; y?: number } {
  if (raw === null || typeof raw !== "object") {
    badEntry(entry, "swipe.by needs { x } and/or { y } — signed 0–1 fractions of the screen");
  }
  const obj = raw as Record<string, unknown>;
  rejectUnknownKeys(entry, obj, ["x", "y"], "swipe.by");
  if (obj.x === undefined && obj.y === undefined) {
    badEntry(entry, "swipe.by needs at least one of x, y");
  }
  const by: { x?: number; y?: number } = {};
  for (const axis of ["x", "y"] as const) {
    const v = obj[axis];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v === 0 || v < -1 || v > 1) {
      badEntry(
        entry,
        `swipe.by.${axis} must be a non-zero fraction of the screen between -1 and 1 (omit the axis instead of 0)`
      );
    }
    by[axis] = v;
  }
  // `by`'s delta is static, so this device-less magnitude is the whole check -
  // the runtime `by` branch adds no second guard, which would spuriously reject a
  // delta landing one ulp under the floor after an in-bounds passthrough.
  const magnitude = Math.hypot(by.x ?? 0, by.y ?? 0);
  if (magnitude < SWIPE_MIN_TRAVEL) {
    badEntry(
      entry,
      `swipe.by travels only ${magnitude} — below the minimum swipe travel of ${SWIPE_MIN_TRAVEL}; a travel that small is a tap, not a swipe`
    );
  }
  return by;
}

/**
 * Parse a `swipe` body: a bare direction (`swipe: left`) or the options form
 * `{ from?, direction|to|by, momentum?, duration? }`. The bare string is a
 * direction rather than a selector, since a selector alone could never express a
 * valid swipe. `direction` is the FINGER's direction — the opposite sense of
 * scroll-to's content direction — and its geometry is SWIPE_GEOMETRY in
 * flow-actions.ts.
 */
function parseSwipe(body: unknown, entry: unknown): FlowStep {
  if (typeof body === "string") {
    if (!(SWIPE_DIRECTIONS as readonly string[]).includes(body)) {
      badEntry(
        entry,
        `swipe takes a direction (${SWIPE_DIRECTIONS.join(", ")}) — to anchor on an element use swipe: { from: <target>, direction: … }`
      );
    }
    return { kind: "swipe", direction: body as SwipeDirection };
  }
  if (body === null || typeof body !== "object") {
    badEntry(entry, `swipe needs a direction (${SWIPE_DIRECTIONS.join(", ")}) or an options map`);
  }
  const obj = body as Record<string, unknown>;

  if (hasSelectorField(obj)) {
    badEntry(
      entry,
      'the swipe options form takes a nested target — e.g. swipe: { from: { text: "Card" }, direction: left }'
    );
  }
  if (obj.x !== undefined || obj.y !== undefined) {
    badEntry(
      entry,
      "the swipe options form takes a nested point — e.g. swipe: { from: { x: 0.5, y: 0.5 }, direction: left }"
    );
  }
  // `settle` was this flag's old spelling, with the opposite polarity. Rejected
  // by name rather than by rejectUnknownKeys' generic message, and never aliased:
  // `settle: true` maps to `momentum: false`, so a silent rewrite would invert
  // what the author wrote.
  if (obj.settle !== undefined) {
    badEntry(
      entry,
      "swipe.settle was renamed to swipe.momentum, with the opposite sense — write `momentum: false` for the momentum-free swipe that `settle: true` used to mean (plain `settle: false` was the default, so just drop it)"
    );
  }
  rejectUnknownKeys(entry, obj, SWIPE_OPTION_KEYS, "swipe");

  // The travel spec: three mutually exclusive spellings.
  const travels = (["direction", "to", "by"] as const).filter((k) => obj[k] !== undefined);
  if (travels.length !== 1) {
    badEntry(entry, "swipe needs exactly one of `direction`, `to`, or `by`");
  }

  const step: FlowStep = { kind: "swipe" };
  if (obj.from !== undefined) step.from = parseTarget(obj.from, "swipe.from");
  switch (travels[0]!) {
    case "direction": {
      if (
        typeof obj.direction !== "string" ||
        !(SWIPE_DIRECTIONS as readonly string[]).includes(obj.direction)
      ) {
        badEntry(entry, `swipe.direction must be one of ${SWIPE_DIRECTIONS.join(", ")}`);
      }
      step.direction = obj.direction as SwipeDirection;
      break;
    }
    case "to":
      step.to = parseTarget(obj.to, "swipe.to");
      break;
    case "by":
      step.by = parseSwipeBy(obj.by, entry);
      break;
  }
  if (obj.momentum !== undefined) {
    if (typeof obj.momentum !== "boolean") {
      badEntry(entry, "swipe.momentum must be true or false");
    }
    // `true` is the default and normalizes to absent, keeping
    // parse/serialize exact inverses.
    if (!obj.momentum) step.momentum = false;
  }
  if (obj.duration !== undefined) {
    const duration = parsePositiveMs(obj.duration, entry, "swipe.duration", "duration: 800");
    if (duration < SWIPE_MIN_DURATION_MS) {
      badEntry(
        entry,
        `swipe.duration is only ${duration}ms — below the minimum swipe duration of ${SWIPE_MIN_DURATION_MS}ms; that leaves too few 16ms frames for the content to track the travel it was given, so it overshoots instead of landing on it`
      );
    }
    if (duration > SWIPE_MAX_DURATION_MS) {
      badEntry(
        entry,
        `swipe.duration is ${duration}ms - above the maximum swipe duration of ${SWIPE_MAX_DURATION_MS}ms; the step holds a finger on the screen for exactly that long, one dispatched frame per 16ms, and nothing outside the run can cut it short`
      );
    }
    step.duration = duration;
  }
  return step;
}

/** `sink` and `at` are the collecting parse's sink for the list that holds this step, and its position. */
function fromYamlStep(
  raw: YamlStep,
  blockDepth = 0,
  sink?: StepErrorSink,
  at: StepLevel[] = []
): FlowStep {
  const entry = raw as Record<string, unknown>;
  // There is deliberately no per-step `optional:` — a `when:` block already
  // expresses it once for every action directive. Rejected, not ignored:
  // Maestro habits will produce it, and a silently-dropped `optional: true`
  // leaves a step the author believes can't fail hard-stopping the flow.
  if ("optional" in raw) {
    badEntry(
      raw,
      "optional is not supported — guard the step with a when: block instead (`when: { visible: <target> }` + `steps:`)"
    );
  }
  const kinds = STEP_DIRECTIVE_KEYS.filter((k) => k in entry);
  if (kinds.length === 0) {
    // `idle` is a condition, not a step kind, and the one near-miss the docs
    // actively produce: every other condition is written with a selector beside
    // it, so `await:` comes along for free, while this one reads like a
    // directive of its own.
    if (IDLE_CONDITION in entry) {
      badEntry(raw, `idle is a condition, not a step kind — write it as \`await: { idle: true }\``);
    }
    const hint = Object.keys(entry)
      .map((k) => closestKey(k, STEP_DIRECTIVE_KEYS))
      .find((h) => h !== null);
    badEntry(
      raw,
      `unrecognized step kind${hint ? ` (did you mean \`${hint}\`?)` : `; write a directive such as \`tap\`, \`type\`, or \`await\`, or call a tool with ${TOOL_STEP_TEMPLATE}`}`
    );
  }
  if (kinds.length > 1) {
    badEntry(
      raw,
      `a step takes exactly one directive key, found ${kinds.map((k) => `\`${k}\``).join(", ")}`
    );
  }
  // Only a `tool` step carries sibling keys (`args`, `delayMs`); every other
  // directive step is a single-key mapping — its options live INSIDE the value,
  // so a sibling key is a mis-nested or misspelled option. A block directive
  // also carries siblings, but its own parser validates them with pointed
  // messages (a promise flow-utils.test.ts pins per registry entry), so the
  // generic check stays out of its way.
  const kind = kinds[0]!;
  if (!isBlockDirectiveKey(kind)) {
    const siblings = kind === "tool" ? ["tool", "args", "delayMs"] : [kind];
    const extras = Object.keys(entry).filter((k) => !siblings.includes(k));
    if (extras.length > 0) {
      badEntry(
        raw,
        `a \`${kind}\` step has ${describeUnknownKeys(extras, siblings)}` +
          (kind === "tool"
            ? " — a tool step takes only `tool`, `args`, `delayMs`"
            : ` — step options go inside the \`${kind}:\` value, not beside it`)
      );
    }
  }

  if ("echo" in raw) return { kind: "echo", message: String(raw.echo) };
  if ("launch" in raw) return { kind: "launch", app: parseLaunch(raw.launch) };
  if ("run" in raw) return { kind: "run", flow: parseRunTarget(raw, raw.run) };
  if ("when" in raw) return parseWhenStep(entry, blockDepth, sink, at);
  if ("device" in raw) return parseDeviceStep(entry, blockDepth, sink, at);

  if ("tap" in raw) return parseTap((raw as { tap: unknown }).tap, raw);

  if ("long-press" in raw) {
    return parseLongPress((raw as { "long-press": unknown })["long-press"], raw);
  }
  if ("swipe" in raw) return parseSwipe((raw as { swipe: unknown }).swipe, raw);

  if ("type" in raw) {
    const body = (
      raw as { type: { into?: unknown; text?: unknown; clear?: unknown; submit?: unknown } }
    ).type;
    if (!body || typeof body !== "object") badEntry(raw, "type needs { into, text }");
    // A misspelled `sumbit` would silently drop the submit opt-out.
    rejectUnknownKeys(
      raw,
      body as Record<string, unknown>,
      ["into", "text", "clear", "submit"],
      "type"
    );
    if (typeof body.text !== "string" || body.text.length === 0) {
      badEntry(raw, "type needs a non-empty text");
    }
    if (body.clear !== undefined && typeof body.clear !== "boolean") {
      badEntry(raw, "type.clear must be a boolean");
    }
    if (body.submit !== undefined && typeof body.submit !== "boolean") {
      badEntry(raw, "type.submit must be a boolean");
    }
    const step: Extract<FlowStep, { kind: "type" }> = {
      kind: "type",
      into: parseSelector(body.into, "type.into"),
      text: body.text,
    };
    // `clear` defaults to false; only keep the explicit opt-in.
    if (body.clear === true) step.clear = true;
    if (body.submit === false) step.submit = false;
    return step;
  }

  // `await:` / `assert:` carry two families of condition: the selector ones
  // (visible/hidden/exists/text, matched against the UI tree) and `idle`, which
  // takes no selector. The body's key decides which.
  if ("await" in raw) {
    const body = (raw as { await: unknown }).await;
    if (body !== null && typeof body === "object" && "output" in body) {
      badEntry(
        raw,
        "await has no output form — a script's output does not change while the step waits; use `assert: { output: … }`"
      );
    }
    if (isIdleCondition(body, "await")) {
      return parseIdleFields(body as Record<string, unknown>, "await");
    }
    return { kind: "await", ...parseWaitFields(body, "await") };
  }

  if ("assert" in raw) {
    const body = (raw as { assert: unknown }).assert;
    if (body !== null && typeof body === "object" && "output" in body) {
      return {
        kind: "output-check",
        check: parseOutputCheck(body as Record<string, unknown>, "assert"),
      };
    }
    if (isIdleCondition(body, "assert")) {
      return parseIdleFields(body as Record<string, unknown>, "assert");
    }
    return { kind: "assert", ...parseWaitFields(body, "assert") };
  }

  if ("wait" in raw) {
    const ms = Number((raw as { wait: unknown }).wait);
    if (!Number.isFinite(ms) || ms < 0) {
      badEntry(raw, "wait needs a non-negative number of milliseconds (e.g. `wait: 500`)");
    }
    return { kind: "wait", ms };
  }

  if ("scroll-to" in raw) {
    const body = (raw as { "scroll-to": unknown })["scroll-to"];
    // Bare-string sugar for the common case: scroll down until the target is
    // visible (`scroll-to: "Order 1234"`).
    if (typeof body === "string") {
      return {
        kind: "scroll-to",
        target: parseSelector(body, "scroll-to.target"),
        direction: "down",
      };
    }
    if (body === null || typeof body !== "object") {
      badEntry(raw, "scroll-to needs a target selector or { target, direction?, within?, from? }");
    }
    const b = body as Record<string, unknown>;
    // A misspelled `directon` would silently fall back to the default and
    // scroll the opposite way.
    if (!Array.isArray(b)) {
      rejectUnknownKeys(raw, b, ["target", "direction", "within", "from"], "scroll-to");
    }
    if (
      b.direction !== undefined &&
      (typeof b.direction !== "string" ||
        !SCROLL_DIRECTIONS.includes(b.direction as ScrollDirection))
    ) {
      badEntry(raw, `scroll-to direction must be one of ${SCROLL_DIRECTIONS.join(", ")}`);
    }
    // Name the missing `target` rather than letting the selector schema report
    // "expected object, received undefined" about a key the author never wrote.
    // `within` is a SELECTOR key too, so `scroll-to: { within: … }` reads like a
    // scoped selector while being an options map with no target.
    if (b.target === undefined) {
      badEntry(
        raw,
        "scroll-to needs a `target` — its own `within` only anchors the gesture to a scroll " +
          "container, e.g. scroll-to: { target: <selector>, within: { id: list } }. A selector " +
          `scope (${SELECTOR_RELATIONS.join("/")}) goes inside \`target\`.`
      );
    }
    const step: FlowStep = {
      kind: "scroll-to",
      target: parseSelector(b.target, "scroll-to.target"),
      direction: (b.direction as ScrollDirection | undefined) ?? "down",
    };
    // Each swipe changes which match a number names.
    if (step.target.index !== undefined) {
      badEntry(
        raw,
        "scroll-to.target takes no `index`: scrolling changes which match each number names. " +
          "Scroll with a `swipe` or a `scroll-to` to a unique element, then use `index` in the " +
          "next step"
      );
    }
    if (b.within !== undefined) step.within = parseSelector(b.within, "scroll-to.within");
    if (b.from !== undefined) step.from = parseTarget(b.from, "scroll-to.from");
    return step;
  }

  if ("pinch" in raw) return parsePinch((raw as { pinch: unknown }).pinch, raw);

  if ("rotate" in raw) return parseRotate((raw as { rotate: unknown }).rotate, raw);

  if ("fold" in raw) return parseFold((raw as { fold: unknown }).fold, raw);

  if ("system-settings" in raw) {
    return parseSystemSettings((raw as { "system-settings": unknown })["system-settings"], raw);
  }

  if ("snapshot" in raw) {
    const body = (raw as { snapshot: unknown }).snapshot;
    // A misspelled `maxMissmatch` would silently drop the tolerance.
    if (body !== null && typeof body === "object" && !Array.isArray(body)) {
      rejectUnknownKeys(
        raw,
        body as Record<string, unknown>,
        ["name", "maxMismatch", "cropOn"],
        "snapshot"
      );
    }
    // Bare-string sugar: `snapshot: home` ≡ `snapshot: { name: home }`.
    const b =
      typeof body === "string"
        ? { name: body }
        : (body as { name?: unknown; maxMismatch?: number; cropOn?: unknown });
    if (!b || typeof b !== "object" || typeof b.name !== "string" || !b.name) {
      badEntry(raw, "snapshot needs a name (bare string or { name })");
    }
    // The name becomes a baseline filename, so it must be path-safe — the same
    // constraint as a flow name.
    if (!FLOW_NAME_PATTERN.test(b.name)) {
      badEntry(
        raw,
        `snapshot name "${b.name}" must match ${FLOW_NAME_PATTERN} (letters, digits, underscore, hyphen)`
      );
    }
    const step: FlowStep = { kind: "snapshot", name: b.name };
    if (b.maxMismatch !== undefined) {
      // The runner compares the diff against `maxMismatch` — a NaN here
      // (e.g. from "5%") would make every comparison false, failing the snapshot
      // even on byte-identical frames.
      // Only real numbers and plain decimal strings count: `Number()` alone would
      // turn null/false/[]/blank into 0, true into 1 and "0x10" into 16.
      const rawMax: unknown = b.maxMismatch;
      const m =
        typeof rawMax === "number"
          ? rawMax
          : typeof rawMax === "string" && /^\s*[-+]?(\d+\.?\d*|\.\d+)\s*$/.test(rawMax)
            ? Number(rawMax)
            : NaN;
      if (!Number.isFinite(m) || m < 0 || m > 100) {
        badEntry(
          raw,
          "snapshot maxMismatch must be a number between 0 and 100 (percent of pixels)"
        );
      }
      step.maxMismatch = m;
    }
    // `cropOn` narrows the comparison to one element's region. Selector-only —
    // a point has no extent to crop to — so it takes the standard selector slot,
    // not the tap/long-press target form.
    if (b.cropOn !== undefined) {
      step.cropOn = parseSelector(b.cropOn, "snapshot.cropOn");
    }
    return step;
  }

  if ("script" in raw) return parseScriptStep(raw, (raw as { script: unknown }).script);

  if ("tool" in raw) {
    const r = raw as { tool: unknown; args?: unknown; delayMs?: unknown };
    if (typeof r.tool !== "string" || r.tool.length === 0) {
      badEntry(
        raw,
        `\`tool\` takes the tool name as a string, got ${valueKind(r.tool)}; write ${toolStepShape(r)}`
      );
    }
    if (r.args !== undefined && r.args !== null && !isPlainMapping(r.args)) {
      const name = flowYaml(r.tool);
      badEntry(
        raw,
        `\`args\` takes a mapping of the tool's arguments, got ${valueKind(r.args)}; write ` +
          (name === null ? TOOL_STEP_TEMPLATE : `{ tool: ${name}, args: { ... } }`)
      );
    }
    // A quoted number sleeps as one at replay (`setTimeout` coerces it), so only
    // a value with no number in it at all is refused.
    if (!isDelayValue(r.delayMs)) {
      badEntry(raw, "`delayMs` takes a number of milliseconds (e.g. `delayMs: 500`)");
    }
    let args = (r.args ?? {}) as Record<string, unknown>;
    try {
      args = canonicalToolArgs(r.tool, args);
    } catch (err) {
      badEntry(raw, err instanceof Error ? err.message : String(err));
    }
    const step: FlowStep = { kind: "tool", name: r.tool, args };
    if (r.delayMs !== undefined) step.delayMs = r.delayMs as number;
    return step;
  }

  return badEntry(raw, "unrecognized step kind");
}

/**
 * The e2e file format version this build writes and the newest it reads. A file
 * without `version` is version 1.
 *
 * - 1: on an iOS simulator, the raw points (`tap: { x, y }`, a swipe's `from`
 *   and `to` points, its `by`) and the coordinates of a raw `tool:` step are
 *   in the screen's portrait-native space, which a landscape UI lies sideways
 *   in.
 * - 2: they are in the UI's upright space, as screenshots and describe frames
 *   are, and as on every other platform. The points of versions 1 and 2 differ
 *   only for a landscape or upside-down UI on an iOS simulator.
 * - 3: its points are as in version 2. On an iOS simulator, its selectors
 *   resolve against the accessibility tree `describe` shows, not the UIView
 *   hierarchy. Selector states, `has`, `text.equals`, and `scroll-to.from`
 *   need it.
 *
 * An older file still runs as it was recorded. On an iOS simulator, a version 1
 * or 2 e2e test runs on the runner from before version 3
 * (`version-2/flow-run.ts`), and a version 1 fragment that a newer test runs has
 * its points turned (flow-legacy-points.ts).
 */
const FLOW_FILE_VERSION = 3;

/**
 * The format version of each flow {@link parseFlow} read from a file older
 * than {@link FLOW_FILE_VERSION}. Kept beside the flow rather than in it, so a
 * parsed flow compares equal to one built in memory and the version is never
 * written back.
 */
const olderFormatVersions = new WeakMap<FlowFile, number>();

/** The format version `flow` was read in: this build's own unless parseFlow read an older file. */
export function flowFormatVersion(flow: FlowFile): number {
  return olderFormatVersions.get(flow) ?? FLOW_FILE_VERSION;
}

/**
 * The version 3 selector keys of the flows parseFlow read, as a phrase for
 * {@link version3SelectorUse}, beside the flow like {@link olderFormatVersions}.
 */
const version3SelectorUses = new WeakMap<FlowFile, string>();

/** "a selector's `checked` and `has`": the keys of the set, in their fixed order. */
function version3UsePhrase(keys: ReadonlySet<Version3SelectorKey>): string | undefined {
  const named = VERSION_3_SELECTOR_KEYS.filter((key) => keys.has(key)).map((key) => `\`${key}\``);
  if (named.length === 0) return undefined;
  const list =
    named.length <= 2
      ? named.join(" and ")
      : `${named.slice(0, -1).join(", ")}, and ${named.at(-1)}`;
  return `a selector's ${list}`;
}

/**
 * The selector keys of `flow` (as parseFlow read it) that need version 3 — a
 * state (`selected`, `checked`, `disabled`) or `has` — as a phrase such as
 * "a selector's `has`". Undefined when it has none.
 */
export function version3SelectorUse(flow: FlowFile): string | undefined {
  return version3SelectorUses.get(flow);
}

/** The flows parseFlow read that hold a `scroll-to.from`, beside the flow like {@link olderFormatVersions}. */
const scrollToFromFlows = new WeakSet<FlowFile>();

/** Whether `flow` (as parseFlow read it) holds a `scroll-to.from`, which needs version 3. */
export function usesScrollToFrom(flow: FlowFile): boolean {
  return scrollToFromFlows.has(flow);
}

/**
 * Whether an e2e test file is older than version 3. On an iOS simulator such a
 * file runs on the e2e runner from before version 3 (`version-2/flow-run.ts`).
 */
export function isBeforeVersion3(flow: FlowFile): boolean {
  return flowFormatVersion(flow) < 3;
}

function requiresToYaml({ platform, runtimeKind }: FlowRequires): YamlFlowFile["requires"] {
  return {
    ...(platform ? { platform: platform.length === 1 ? platform[0] : platform } : {}),
    ...(runtimeKind ? { runtimeKind } : {}),
  };
}

/** Serialize a full flow file to YAML: `version` always, other fields only when not empty or defaulted. */
export function serializeFlow(flow: FlowFile): string {
  const doc: YamlFlowFile = {
    version: FLOW_FILE_VERSION,
    ...(flow.devices
      ? {
          devices: Object.fromEntries(
            Object.entries(flow.devices).map(([name, req]) => [name, requiresToYaml(req) ?? {}])
          ),
        }
      : {}),
    ...(flow.requires ? { requires: requiresToYaml(flow.requires) } : {}),
    ...(flow.vars ? { vars: flow.vars } : {}),
    steps: flow.steps.map(toYamlStep),
    ...(flow.shutdown?.length ? { shutdown: flow.shutdown.map(toYamlStep) } : {}),
  };
  if (flow.executionPrerequisite) doc.executionPrerequisite = flow.executionPrerequisite;
  // blockQuote: false — a block scalar is not round-trip-safe for our free-text
  // fields: whitespace-only lines inside a multi-line value are silently
  // stripped on re-parse (" \n" comes back as "\n"), and a block scalar at the
  // document tail exposes its raw last line to parseFlow's trailing trim, so
  // parseFlow(serializeFlow(x)) was not the identity. Disabling it emits
  // multi-line values as double-quoted scalars (escape-exact both ways);
  // single-line values still serialize plain, and legacy files containing block
  // scalars still parse.
  // doubleQuotedMinMultiLineLength: Infinity — keep every newline as a `\n`
  // escape. Otherwise yaml writes a long value's newlines as line breaks and
  // escapes a line of exactly one space twice (`\\ `), so " " came back as "\".
  return yamlStringify(doc, { blockQuote: false, doubleQuotedMinMultiLineLength: Infinity });
}

export function validateFlow(flow: FlowFile): void {
  assertDeviceBlocks(flow);
  assertBlockNesting(flow.steps);
  assertBlockNesting(flow.shutdown ?? []);
  assertOutputReferences(flow.steps);
  if (flow.shutdown) assertOutputReferences(flow.shutdown, [], "Shutdown step");
  if (isE2eFlow(flow) && flow.executionPrerequisite) {
    throw new FailureError(
      "An e2e test whose first step other than `echo:`, `script:`, `system-settings:`, an output check, or a platform or output `when:` holding only those is a `launch`, also in a leading `device:` block, must not declare executionPrerequisite. It launches its own app and controls its start state. Drop that launch to make it a fragment, or drop executionPrerequisite.",
      {
        error_code: FAILURE_CODES.FLOW_E2E_HAS_PREREQUISITE,
        failure_stage: "flow_file_validate",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
}

/**
 * The parser's cap on nested blocks ({@link MAX_BLOCK_DEPTH}), for a flow built
 * in code: a `when` tag nests blocks that no parse has seen, and a file past
 * the cap would be written and then fail to load.
 */
function assertBlockNesting(steps: readonly FlowStep[], depth = 0, inDevice = false): void {
  for (const step of steps) {
    if (step.kind !== "when" && step.kind !== "device") continue;
    // A `device:` block is a level too, as the parser counts it.
    if (depth >= MAX_BLOCK_DEPTH) {
      throw new FailureError(
        `\`when:\` blocks would nest deeper than ${MAX_BLOCK_DEPTH} levels` +
          (inDevice ? " (with the `device:` block around them)" : "") +
          `, the most an e2e test file allows.`,
        {
          error_code: FAILURE_CODES.FLOW_FILE_INVALID,
          failure_stage: "flow_file_validate",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }
    assertBlockNesting(step.steps, depth + 1, inDevice || step.kind === "device");
  }
}

/** Parse a YAML flow file into a FlowFile. */
export function parseFlow(content: string): FlowFile {
  return parseFlowContent(content)!;
}

/**
 * {@link parseFlow}, but each bad step is collected instead of thrown. A file
 * error still throws. With a bad step it stops before `requires` and
 * {@link validateFlow}, which need every step.
 */
export function parseFlowCollecting(
  content: string
): { flow: FlowFile } | { stepErrors: StepParseError[] } {
  const stepErrors: StepParseError[] = [];
  const flow = parseFlowContent(content, stepErrors);
  return flow ? { flow } : { stepErrors };
}

/** The flow in `content`, or null when `stepErrors` is given and a step went into it. */
function parseFlowContent(content: string, stepErrors?: StepParseError[]): FlowFile | null {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return { executionPrerequisite: "", steps: [] };
  }

  // A raw YAMLParseError carries no failure signal, so a syntax error would
  // abort a whole batch run instead of failing this file alone.
  let parsed: YamlFlowFile;
  try {
    parsed = yamlParse(flowYamlSource(content)) as YamlFlowFile;
  } catch (err) {
    throw new FailureError(
      `Invalid e2e test file: ${err instanceof Error ? err.message : String(err)}`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      },
      err instanceof Error ? { cause: err } : undefined
    );
  }

  const notAFlow = () =>
    new FailureError("Invalid e2e test file: expected an object with a steps array", {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: "flow_file_parse",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  if (typeof parsed !== "object" || parsed === null) throw notAFlow();

  // Before the shape checks: a newer version may change the shape.
  const version: unknown = parsed.version ?? 1;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw new FailureError(
      `Invalid e2e test file: version must be a positive integer, got ${renderEntry(version)}`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  if (version > FLOW_FILE_VERSION) {
    throw new FailureError(
      `The e2e test file is version ${version}, but this Argent reads up to version ${FLOW_FILE_VERSION}. Update Argent to run it.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_NEWER_VERSION,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }

  if (!("steps" in parsed) || !Array.isArray(parsed.steps)) throw notAFlow();
  parsedVersion3Keys = new Set();

  // Same strictness as step bodies: a misspelled top-level key must not be silently dropped.
  const topKeys: readonly string[] = [
    "version",
    "executionPrerequisite",
    "requires",
    "devices",
    "vars",
    "steps",
    "shutdown",
  ];
  const unknownTop = Object.keys(parsed).filter((k) => !topKeys.includes(k));
  if (unknownTop.length > 0) {
    throw new FailureError(
      `Invalid e2e test file: ${describeUnknownKeys(unknownTop, topKeys)} — ` +
        `allowed top-level keys: ${topKeys.join(", ")}`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }

  if (parsed.shutdown !== undefined && !Array.isArray(parsed.shutdown)) {
    throw new FailureError("Invalid e2e test file: shutdown must be a list of steps", {
      error_code: FAILURE_CODES.FLOW_FILE_INVALID,
      failure_stage: "flow_file_parse",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
  const sink = stepErrors && { errors: stepErrors, within: [] };
  const steps = parseStepList(parsed.steps, 0, sink);
  const shutdown = parseStepList(parsed.shutdown ?? [], 0, sink, true);
  if (stepErrors?.length) return null;

  if (parsed.vars !== undefined) {
    const problem = flowVarsProblem(parsed.vars);
    if (problem) {
      throw new FailureError(`Invalid e2e test file: vars ${problem}`, {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      });
    }
  }

  const flow: FlowFile = {
    executionPrerequisite: parsed.executionPrerequisite ?? "",
    ...(parsed.requires === undefined ? {} : { requires: parseRequires(parsed.requires) }),
    ...(parsed.vars === undefined ? {} : { vars: parsed.vars }),
    ...(parsed.devices === undefined ? {} : { devices: parseDevices(parsed.devices) }),
    steps,
    ...(shutdown.length > 0 ? { shutdown } : {}),
  };
  validateFlow(flow);
  // `scroll-to.from` came with version 3: an iOS simulator runs an older file
  // on the runner from before it, which would drop it.
  const fromIn = (list: FlowStep[]): boolean =>
    list.some(
      (s) => (s.kind === "scroll-to" && s.from !== undefined) || fromIn(blockSteps(s) ?? [])
    );
  const usesFrom = fromIn([...steps, ...shutdown]);
  if (version < FLOW_FILE_VERSION && usesFrom) {
    throw new FailureError(
      "Invalid e2e test file: scroll-to.from needs `version: 3` at the top of the file",
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  // Selector states and `has` came with version 3 too.
  const version3Use = version3UsePhrase(parsedVersion3Keys);
  if (version < FLOW_FILE_VERSION && version3Use !== undefined) {
    throw new FailureError(
      `Invalid e2e test file: ${version3Use} ${parsedVersion3Keys.size > 1 ? "need" : "needs"} \`version: 3\` at the top of the file`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_INVALID,
        failure_stage: "flow_file_parse",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }
  if (version < FLOW_FILE_VERSION && usesDevices(flow)) {
    throw deviceFileError(
      "devices and device blocks need `version: 3` at the top of the file",
      "flow_file_parse"
    );
  }
  if (version < FLOW_FILE_VERSION) olderFormatVersions.set(flow, version);
  if (version3Use !== undefined) version3SelectorUses.set(flow, version3Use);
  if (usesFrom) scrollToFromFlows.add(flow);
  return flow;
}

/**
 * Suffix counter for {@link writeFlowFile}'s scratch file. Paired with the pid,
 * this keeps two concurrent writers off each other's temp file: the counter
 * separates writers inside this process, and the pid separates this process
 * from a SECOND tool-server — a different install bundle can record the same
 * `(project_root, name)` and compute the same scratch path (see the
 * cross-install note on {@link recordings}). The CLI is not one of the writers:
 * it writes the destination flow file directly and mints no scratch file.
 */
let flowWriteSeq = 0;

/**
 * What actually went wrong, per errno. The swap needs write permission on the
 * DIRECTORY, which is the surprising part and worth stating — but only when
 * that is the failure. Stating it for every code turned an over-long flow name
 * (`ENAMETOOLONG` out of `rename`) into a report of a directory-permissions
 * problem the user would then go and not find.
 */
function writeFailureHint(
  code: string | undefined,
  filePath: string,
  target: string,
  resolvedDir: string
): string {
  // The directory the swap actually uses — `dirname(realpath(filePath))`, not
  // `dirname(filePath)`. For a flow file that is a symlink into a shared vault
  // those differ, and only the first can be the cause: naming the second sent
  // the reader to a `.argent/flows` that is already writable while the vault,
  // the only unwritable thing in the picture, went unmentioned.
  //
  // Compared against the RESOLVED flows dir, not the spelled one: every
  // symlinked ANCESTOR moves the target too — which on macOS is every `/tmp`
  // and `/var/folders` path — so comparing against the spelling accused an
  // ordinary regular file of being a symlink.
  const dir = path.dirname(target);
  const via =
    dir === resolvedDir
      ? ""
      : ` (${path.basename(filePath)} is a symlink, so the write lands in ${dir}, not in ${resolvedDir})`;
  switch (code) {
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return (
        `an append replaces the file via a sibling temp file and rename, so ${dir} must be ` +
        `writable — permission on the e2e test file itself is not enough${via}.`
      );
    case "ENOSPC":
    case "EDQUOT":
      return `the filesystem holding ${dir} is out of space (or over quota)${via}.`;
    case "ENAMETOOLONG":
      return `the e2e test name makes ${path.basename(target)} longer than this filesystem allows — use a shorter name.`;
    case "ENOENT":
      return `${dir} does not exist${via}.`;
    default:
      return `an append replaces the file via a sibling temp file and rename in ${dir}${via}.`;
  }
}

/**
 * The original error with the internal scratch path rewritten to the flow file,
 * so the cause chain `formatErrorForAgent` renders never names a temp file that
 * was already deleted. Everything else about the errno is kept.
 */
function scrubTempPath(err: unknown, tmpPath: string, filePath: string): Error {
  if (!(err instanceof Error)) return new Error(String(err));
  if (!err.message.includes(tmpPath)) return err;
  const scrubbed = new Error(err.message.split(tmpPath).join(filePath));
  scrubbed.name = err.name;
  return scrubbed;
}

/**
 * A flow file's REAL path. A saved flow may be a symlink into a shared vault,
 * and rename(2) replaces the path it is handed, so renaming onto the link's own
 * spelling would swap the symlink for a regular file and strand the vault copy
 * with the pre-recording content. A plain write follows the link; resolving
 * first keeps that behavior while keeping the swap atomic.
 *
 * The directory is resolved separately so that a flow file which does not exist
 * yet (the first write of a recording, which has no realpath of its own) still
 * lands on the same canonical spelling as every later append — otherwise the
 * first swap and the rest would disagree wherever an ancestor is itself a
 * symlink, which is the default for the temp dir on macOS.
 *
 * A DANGLING link is the case `realpath` cannot express — it fails on the whole
 * path rather than answering with the target — and that failure would put the
 * link's own spelling back in front of `rename`. {@link followDanglingLink}
 * resolves it by hand.
 *
 * Shared with {@link resolveFlowKey}, so the identity a recording is keyed by
 * and the file its steps land in can never disagree. A directory that does not
 * exist yet resolves through its nearest existing ancestor ({@link realDir}),
 * so the key a recording starts with stays its key once the directory exists.
 *
 * `dir` — the flows directory as the filesystem sees it — is returned alongside,
 * because it is the only thing a caller can compare `target`'s directory against
 * to tell "the flow FILE is a symlink" from "some ancestor of it is". The
 * spelled `path.dirname(filePath)` cannot: on macOS every `/tmp` and
 * `/var/folders` path has a symlinked ancestor.
 */
async function canonicalFlowTarget(filePath: string): Promise<{ dir: string; target: string }> {
  const dir = await realDir(path.dirname(filePath));
  const real = await fs.realpath(filePath).catch(() => null);
  if (real !== null) return { dir, target: real };
  return { dir, target: await followDanglingLink(path.join(dir, path.basename(filePath))) };
}

/**
 * `dir` with its nearest existing ancestor resolved: the path `dir` will have
 * once it is created. A recording over a link starts before the client creates
 * `.argent/e2e`, and a root spelled through a symlink would otherwise key the
 * recording by its spelling until then and by the real path after.
 */
async function realDir(dir: string): Promise<string> {
  try {
    return await fs.realpath(dir);
  } catch {
    const parent = path.dirname(dir);
    return parent === dir ? dir : path.join(await realDir(parent), path.basename(dir));
  }
}

async function canonicalFlowPath(filePath: string): Promise<string> {
  return (await canonicalFlowTarget(filePath)).target;
}

/**
 * How deep a chain of not-yet-existing symlinks {@link followDanglingLink}
 * walks. A backstop against a link cycle, which `readlink` alone cannot detect;
 * far past any real vault layout, which is one hop.
 */
const MAX_DANGLING_LINK_HOPS = 32;

/**
 * Where a link whose TARGET does not exist actually points.
 *
 * `realpath` fails outright on a dangling symlink, so the fallback above would
 * hand back the link's own path — and `rename(2)` replaces the path it is
 * given, so the first write of a recording would swap the symlink for a regular
 * file. That is the shared-vault setup's normal starting state: the link is
 * created before the first recording, or its target is removed by a branch
 * switch or a `git clean`. The vault copy would then never be created and the
 * project be permanently detached from it, with the tool reporting success.
 *
 * So resolve the link by hand, one hop at a time, canonicalizing each target's
 * DIRECTORY the way {@link canonicalFlowPath} does so the result agrees with
 * what a later append (by then a plain `realpath`) will compute. A path that is
 * not a link — the ordinary "flow file does not exist yet" case — comes back
 * unchanged on the first probe.
 */
async function followDanglingLink(linkPath: string): Promise<string> {
  let current = linkPath;
  for (let hop = 0; hop < MAX_DANGLING_LINK_HOPS; hop++) {
    const target = await fs.readlink(current).catch(() => null);
    if (target === null) return current;
    const resolved = path.resolve(path.dirname(current), target);
    // The rest of the chain may well exist — only the last hop has to dangle for
    // `realpath` to have refused the whole path.
    const real = await fs.realpath(resolved).catch(() => null);
    if (real !== null) return real;
    const targetDir = await fs.realpath(path.dirname(resolved)).catch(() => path.dirname(resolved));
    current = path.join(targetDir, path.basename(resolved));
  }
  return current;
}

/** Whether this process may write `filePath` — its mode as the kernel reads it. */
async function isWritable(filePath: string): Promise<boolean> {
  return fs.access(filePath, fsConstants.W_OK).then(
    () => true,
    () => false
  );
}

/**
 * Replace a flow file's contents so no reader can ever observe it half-written.
 *
 * {@link withFlowFileLock} serializes WRITERS, but every reader of a flow YAML
 * stays outside it — `flow-execute`'s own load, its `run:` fragment load,
 * `flow-read-prerequisite`, `flow-add-step`'s sibling-fragment check — and the
 * `argent` CLI reads these files from another process entirely, where an
 * in-process lock cannot reach. A plain `fs.writeFile` opens with O_TRUNC, so
 * such a reader could land between the truncate and the write and parse a
 * truncated or empty file — and `parseFlow("")` yields `{ steps: [] }` with no
 * error, which replays as a top-level PASS over zero steps.
 *
 * Writing to a temp file beside the target and renaming makes the swap atomic.
 * Beside the TARGET, note — `canonicalFlowPath`'s result, which for a symlinked
 * flow is the vault the link points into, not `path.dirname(filePath)`;
 * rename(2) is atomic only within one filesystem, and that pairing is what
 * guarantees it.
 *
 * The temp name is dotted and `.tmp`-suffixed so a half-written scratch file can
 * never be mistaken for a flow: `getFlowPath` only ever produces `<name>.yaml`,
 * and every site that enumerates a flows directory — `argent flow list`,
 * {@link classifyOnDiskSpelling}, the CLI's recursive suite walk — filters on
 * `.yaml` plus `FLOW_NAME_PATTERN`. Keep both halves of that agreement if either
 * side changes.
 *
 * It deliberately does NOT embed the flow name. A flow name has no length cap
 * (`FLOW_NAME_PATTERN` constrains the character set only), so `<name>.yaml` can
 * legitimately run to NAME_MAX — and prefixing that with a discriminator would
 * push the scratch name past the limit, turning an append that used to work into
 * ENAMETOOLONG. pid + counter is unique on its own (see {@link flowWriteSeq}).
 *
 * The swap costs one thing a write-through would have kept, accepted for the
 * atomicity: it needs write permission on the DIRECTORY rather than on the file,
 * and it replaces the inode, so a hardlink to the flow file does not survive an
 * append. The file's own MODE is not among the costs — see below.
 */
async function writeFlowFile(filePath: string, content: string): Promise<void> {
  const { dir: resolvedDir, target } = await canonicalFlowTarget(filePath);
  // Null when the flow file does not exist yet (the first write of a recording),
  // which has no mode to preserve and nothing to refuse the write.
  const previousMode = await fs.stat(target).then(
    (s) => s.mode & 0o7777,
    () => null
  );
  if (previousMode !== null && !(await isWritable(target))) {
    // The swap needs permission on the directory, not on the file, so it would
    // replace a `chmod 0444` flow file regardless — turning a plain write's
    // EACCES into a silent success that also relaxed the mode to the umask
    // default. Refuse instead.
    throw new FailureError(
      `Failed to write e2e test file ${filePath} (EACCES) — ${target} is not writable ` +
        `(mode ${previousMode.toString(8).padStart(4, "0")}). An append replaces the file via a ` +
        `sibling temp file and rename, which needs permission on the directory rather than on ` +
        `the file — so this is refused explicitly rather than quietly overwriting an e2e test you ` +
        `made read-only. chmod it writable to record over it.`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_WRITE_FAILED,
        failure_stage: "flow_file_write",
        failure_area: "tool_server",
        error_kind: "unknown",
      }
    );
  }
  const tmpPath = path.join(
    path.dirname(target),
    `.argent-e2e-${process.pid}-${++flowWriteSeq}.tmp`
  );
  try {
    await fs.writeFile(tmpPath, content, "utf8");
    // The scratch file was created under this process's umask, and rename
    // carries ITS mode over — so without this every append would quietly
    // rewrite the flow file's permissions to 0644.
    if (previousMode !== null) await fs.chmod(tmpPath, previousMode);
    // Atomic within a filesystem, and the temp file is a sibling of the target,
    // so it is always the same one.
    await fs.rename(tmpPath, target);
  } catch (err) {
    // Leave no scratch file behind, whichever half failed. The write itself can
    // fail with the file already created (ENOSPC, EIO), so this has to cover it
    // too — nothing else ever sweeps this directory.
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    // Rethrow against the flow file, never the scratch path. The temp name is
    // an internal detail — already removed above — so surfacing its raw errno
    // would name a file that no longer exists and never mention the flow. That
    // applies to the CAUSE as much as to this message: `formatErrorForAgent`
    // walks the cause chain and appends each new message, so attaching the raw
    // errno would put the scratch path in front of the agent through the one
    // string it actually reads.
    const errno = err instanceof Error ? (err as NodeJS.ErrnoException) : undefined;
    const code = typeof errno?.code === "string" ? errno.code : undefined;
    throw new FailureError(
      `Failed to write e2e test file ${filePath}${code ? ` (${code})` : ""} — ${writeFailureHint(code, filePath, target, resolvedDir)}`,
      {
        error_code: FAILURE_CODES.FLOW_FILE_WRITE_FAILED,
        failure_stage: "flow_file_write",
        failure_area: "tool_server",
        error_kind: "unknown",
      },
      { cause: scrubTempPath(err, tmpPath, filePath) }
    );
  }
}

/**
 * Why the flows directory could not be created, per errno. Separate from
 * {@link writeFailureHint} because the surprising cause differs: the swap's
 * hazard is needing permission on the directory, while `mkdir -p`'s is a path
 * COMPONENT that is not a directory — which for a caller-supplied
 * `project_root` almost always means it named a file.
 */
function mkdirFailureHint(code: string | undefined, dir: string): string {
  switch (code) {
    case "ENOTDIR":
      return (
        `a component of ${dir} exists and is not a directory — check that project_root ` +
        `names a directory rather than a file.`
      );
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return `the nearest existing parent of ${dir} is not writable.`;
    case "ENOSPC":
    case "EDQUOT":
      return `the filesystem holding ${dir} is out of space (or over quota).`;
    case "ENAMETOOLONG":
      return `${dir} is longer than this filesystem allows.`;
    default:
      return `${dir} could not be created.`;
  }
}

/**
 * Create or reset a flow file with `content`, making the parent directory if
 * needed. Atomic (see {@link writeFlowFile}).
 *
 * Both halves are classified, because flow-start-recording's description
 * promises it "fails if the .argent/flows/ directory cannot be created or the
 * file cannot be written". Leaving the mkdir outside the wrapping made only the
 * second half keep that promise: a `project_root` naming an existing or
 * unwritable file surfaced as a bare `ENOTDIR`/`EACCES` under
 * REGISTRY_TOOL_EXECUTION_FAILED — no remediation hint, and telemetry
 * attributing a flow failure to the registry.
 */
export async function writeNewFlowFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    throw new FailureError(
      `Failed to create the e2e test directory ${dir}${typeof code === "string" ? ` (${code})` : ""} — ` +
        mkdirFailureHint(typeof code === "string" ? code : undefined, dir),
      {
        error_code: FAILURE_CODES.FLOW_FILE_WRITE_FAILED,
        failure_stage: "flow_dir_create",
        failure_area: "tool_server",
        error_kind: "unknown",
      },
      { cause: err instanceof Error ? err : new Error(String(err)) }
    );
  }
  await writeFlowFile(filePath, content);
}

/**
 * How many steps the flow file currently holds, or undefined if it cannot be
 * read or parsed.
 *
 * For counting what a truncate is about to destroy, and therefore only ever
 * called in "host" mode: in "client" mode the file lives on the client's machine
 * and this host cannot read it at all, so the in-memory copy is both the take
 * and the only thing countable. The guarantee below applies only in host mode.
 *
 * The file — not the session's in-memory `flow` — is the take in "host" mode:
 * {@link appendStep} re-reads it before every append and `flow-finish-recording`
 * reads it back for its summary, so a hand-edit made mid-recording is part of
 * the take even though the in-memory copy only catches up on the next append.
 * Both recording tools tell the agent to edit only AFTER the finish, because
 * that catching-up renumbers the steps the finish anchors its verdicts to.
 *
 * Undefined rather than 0 on a failure, because the two are not the same answer:
 * a hand-edit can leave YAML that `parseFlow` rejects, and "0 steps discarded"
 * would understate the loss in exactly the case that caused it. The caller
 * reports no count instead.
 */
export async function countStepsOnDisk(
  filePath: string,
  block: RecordedBlock | "both" = "steps"
): Promise<number | undefined> {
  try {
    const flow = parseFlow(await fs.readFile(filePath, "utf8"));
    const steps = countSteps(flow.steps);
    const shutdown = countSteps(flow.shutdown ?? []);
    return block === "steps" ? steps : block === "shutdown" ? shutdown : steps + shutdown;
  } catch {
    return undefined;
  }
}

/** The step list of a flow file a recorder appends to. */
export type RecordedBlock = "steps" | "shutdown";

/**
 * Set or remove names in a recording's top-level `vars:`, persisted the way
 * {@link appendStepToFlow} persists a step: re-read and rewritten on the host,
 * or carried back to the client in the directive. `null` removes a name; a map
 * left empty removes the key.
 */
export async function setRecordingVars(
  session: RecordingSession,
  changes: Readonly<Record<string, string | null>>
): Promise<{ vars: FlowVars; savedTo: FlowSavedTo }> {
  const apply = (flow: FlowFile): FlowFile => {
    const vars: FlowVars = { ...flow.vars };
    for (const [name, value] of Object.entries(changes)) {
      // On Windows a change replaces the var under any casing of its name, as lookups find it.
      for (const existing of namesOfVar(vars, name)) delete vars[existing];
      if (value !== null) vars[name] = value;
    }
    const next: FlowFile = { ...flow, vars };
    if (Object.keys(vars).length === 0) delete next.vars;
    return next;
  };
  return withFlowLock(session.key, async () => {
    if (recordingSessionState(session) !== "live") {
      throw new FailureError(
        `The recording of e2e test "${session.name}" ended while vars were being set; nothing was changed.`,
        {
          error_code: FAILURE_CODES.FLOW_NO_ACTIVE_RECORDING,
          failure_stage: "flow_set_vars",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }
    session.lastTouchedSeq = touch();
    if (session.persist === "host") {
      const flow = apply(parseFlow(await fs.readFile(session.filePath, "utf8")));
      validateFlow(flow);
      const updated = serializeFlow(flow);
      await writeFlowFile(session.filePath, updated);
      // The re-read may take in a hand edit, as an append's does.
      session.flow = parseFlow(updated);
      return { vars: session.flow.vars ?? {}, savedTo: session.filePath };
    }
    const flow = apply(session.flow);
    validateFlow(flow);
    const savedTo = clientFileDirective(session.filePath, serializeFlow(flow));
    session.flow = flow;
    return { vars: flow.vars ?? {}, savedTo };
  });
}

/** Whether two `when:` guards are the same condition, however each was spelled. */
export function sameGuard(a: WhenCondition, b: WhenCondition): boolean {
  // Through JSON: a field the parser left undefined is no difference.
  return isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
}

/**
 * Where a recorder saves a step: in `block`, inside the chain of last `when:`
 * blocks whose guards are `into`, outermost first. Without `into`, after the
 * last entry of `block`.
 */
export interface StepPlacement {
  block: RecordedBlock;
  /** The guards of the last blocks the step goes into, outermost first. */
  into?: readonly WhenCondition[];
  /** The guards of the blocks the step opens there, which were checked against the file. */
  open?: readonly WhenCondition[];
  /**
   * A multi-device recording: the name of the device the step runs on. The
   * step goes into the `device:` block of that name when it is the last entry
   * of `block`, else into a new one there; `into` and `open` apply inside it.
   */
  device?: string;
}

/**
 * `flow` with `step` saved at `placement`, as a copy. Throws when the file
 * changed since the placement was chosen: the last entries of the list no
 * longer hold the `when:` blocks of `into`, or the step would now join a block
 * of `open` that another call opened meanwhile. `position` is the 1-based path
 * of the saved step: `[4, 2]` is step 2 of the block at step 4.
 */
export function placeStep(
  flow: FlowFile,
  step: FlowStep,
  placement: StepPlacement
): { flow: FlowFile; position: number[]; openedDevice: boolean } {
  const into = placement.into ?? [];
  const opens = placement.open?.[0];
  const listName = placement.block === "shutdown" ? "shutdown list" : "steps list";
  const changed = (what: string) =>
    new FailureError(`${what}: the e2e test file changed. Nothing was saved.`, {
      error_code: FAILURE_CODES.FLOW_FILE_WRITE_FAILED,
      failure_stage: "flow_place_step",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  const position: number[] = [];
  let openedDevice = false;
  const insert = (list: readonly FlowStep[], depth: number): FlowStep[] => {
    const last = list.at(-1);
    if (depth === into.length) {
      if (opens && last?.kind === "when" && sameGuard(last.condition, opens)) {
        throw changed(
          `Another call opened the when block for this step as the last entry of the ${listName} ` +
            `after its guard was checked`
        );
      }
      position.push(list.length + 1);
      return [...list, step];
    }
    if (last?.kind !== "when" || !sameGuard(last.condition, into[depth]!)) {
      throw changed(`The when block for this step is no longer the last entry of the ${listName}`);
    }
    position.push(list.length);
    return [...list.slice(0, -1), { ...last, steps: insert(last.steps, depth + 1) }];
  };
  const inDevice = (list: readonly FlowStep[]): FlowStep[] => {
    const device = placement.device;
    if (device === undefined) return insert(list, 0);
    const last = list.at(-1);
    if (last?.kind === "device" && last.device === device) {
      position.push(list.length);
      return [...list.slice(0, -1), { ...last, steps: insert(last.steps, 0) }];
    }
    position.push(list.length + 1);
    openedDevice = true;
    return [...list, { kind: "device", device, steps: insert([], 0) }];
  };
  const next =
    placement.block === "shutdown"
      ? { ...flow, shutdown: inDevice(flow.shutdown ?? []) }
      : { ...flow, steps: inDevice(flow.steps) };
  return { flow: next, position, openedDevice };
}

/**
 * The list a step placed in `block` for `device` follows: the steps of the
 * `device:` block of that name when it is the last entry of `block`, else
 * none, since the step opens a new one. Without `device`, `block` itself.
 */
export function placementList(
  flow: FlowFile,
  block: RecordedBlock,
  device?: string
): readonly FlowStep[] {
  const list = block === "shutdown" ? (flow.shutdown ?? []) : flow.steps;
  if (device === undefined) return list;
  const last = list.at(-1);
  return last?.kind === "device" && last.device === device ? last.steps : [];
}

/**
 * The flow a recorder places a step against: the file on the host, where a
 * hand edit made mid-recording is part of the take, or the in-memory copy
 * that travels to the client.
 */
export async function recordedFlow(session: RecordingSession): Promise<FlowFile> {
  return session.persist === "host"
    ? parseFlow(await fs.readFile(session.filePath, "utf8"))
    : session.flow;
}

/** Read and parse the flow file, place a step, write it back. */
async function appendStep(
  filePath: string,
  step: FlowStep,
  placement: StepPlacement
): Promise<{ updated: string; position: number[]; openedDevice: boolean }> {
  const content = await fs.readFile(filePath, "utf8");
  const { flow, position, openedDevice } = placeStep(parseFlow(content), step, placement);
  // Re-validate with the new step: a leading `launch` recorded into a
  // prerequisite-bearing recording must error here (nothing written), not
  // produce a file that fails to validate at replay.
  validateFlow(flow);
  const updated = serializeFlow(flow);
  await writeFlowFile(filePath, updated);
  return { updated, position, openedDevice };
}

export function clientFileDirective(filePath: string, content: string): ClientFileDirective {
  return { [CLIENT_FILE_MARKER]: true, path: filePath, content };
}

/**
 * How a mutating flow tool reports persistence: a plain host path in "host" mode
 * (nothing for the client to do), or a {@link ClientFileDirective} the client
 * resolves by writing the YAML into the agent's project. Either way the field
 * reads as the flow file's path once the client has processed the result.
 */
export type FlowSavedTo = string | ClientFileDirective;

/**
 * A tool resolves its session up front, then runs the step LIVE — which can take
 * minutes — before appending. In that window the recording it holds may have
 * been finished, restarted or evicted, leaving it with a session object that is
 * no longer the one registered for its key. Writing anyway is the worst outcome:
 * the step lands in a file that now belongs to a *different* take and the caller
 * is told it succeeded. Re-check identity at write time, inside the flow-file
 * lock.
 *
 * The lock makes this exact against the other flow tools, which all mutate
 * `recordings` for a key while holding that key's lock. It is NOT exact against
 * {@link evictIfOverCapacity}, which runs under some OTHER key's lock and can
 * drop this session between the check and the write. That race is benign — the
 * step still lands in the file it was recorded for, and only the NEXT call on
 * the key reports the recording gone.
 */
/**
 * Whether this session still holds its key, and if not, how it lost it.
 *
 * `restarted` means a DIFFERENT session occupies the key; `gone` means the key
 * is empty, which is either a finish or the MAX_RECORDINGS backstop — the
 * server cannot tell those apart after the fact. {@link assertSessionStillLive}
 * asks this for a caller about to WRITE, and throws on anything but `live`. A
 * caller whose step already ran and has nothing to write still has a report to
 * make, and every claim in it about the flow file — that it is unchanged, and
 * how many steps it holds — is about a file another take may already own.
 * Outside the flow-file lock the answer can go stale the moment it returns, so
 * such a caller reads it to qualify a sentence, never to decide a write.
 */
export function recordingSessionState(session: RecordingSession): "live" | "restarted" | "gone" {
  const current = recordings.get(session.key);
  if (current === session) return "live";
  return current ? "restarted" : "gone";
}

function assertSessionStillLive(session: RecordingSession, step: FlowStep): void {
  const state = recordingSessionState(session);
  if (state === "live") return;
  // A key that is occupied by a DIFFERENT session was restarted; an empty key
  // was either finished or evicted by the MAX_RECORDINGS backstop, which the
  // server cannot tell apart after the fact — so name both rather than guess.
  const why =
    state === "restarted"
      ? "it was restarted while this step was running, so the step belongs to the discarded take"
      : "it was finished (or dropped by the concurrent-recording cap) while this step was running";
  // Do NOT send the agent to flow-start-recording here. It truncates
  // unconditionally, and on every branch there is something to lose: the live
  // take that just claimed this key, or the finished flow sitting on disk.
  // Recording under a fresh name is the only recovery that destroys nothing.
  //
  // Branch the same way `why` does. "This key now belongs to another take" is
  // false by construction on the `!current` branch — it is selected precisely
  // because the key is empty, and `startRecordingSession` registers under this
  // key's lock — so naming a competing agent that does not exist would send the
  // reader after the wrong cause.
  const whatIsAtStake =
    state === "restarted"
      ? `This key now belongs to another take and e2e-start-recording truncates, so re-record ` +
        `under a fresh name rather than restarting this one.`
      : `The key is now free, but the finished take is on disk and e2e-start-recording truncates ` +
        `it unconditionally, so re-record under a fresh name rather than restarting this one.`;
  const alreadySpent =
    step.kind === "echo"
      ? ". "
      : step.kind === "script"
        ? ", but the script already ran — repeating it repeats whatever it did. "
        : ", but the step itself already ran on the device — repeating it repeats that action. ";
  const recovery = `Nothing was added to the e2e test file` + alreadySpent + whatIsAtStake;
  throw new FailureError(
    `Recording of "${session.name}" in ${session.projectRoot} is no longer active — ${why}. ` +
      recovery,
    {
      error_code: FAILURE_CODES.FLOW_NO_ACTIVE_RECORDING,
      failure_stage: "flow_session_superseded",
      failure_area: "tool_server",
      error_kind: "validation",
    }
  );
}

/**
 * Append a step to a recording and persist it. In "host" mode the file on disk
 * is re-read first, so a manual edit made mid-recording is honored; in "client"
 * mode this process never sees the client's disk, so the in-memory copy is
 * authoritative and the updated YAML travels back in the directive. `tag`
 * saves the step inside the last `when:` blocks ({@link placeStep}).
 */
export async function appendStepToFlow(
  session: RecordingSession,
  step: FlowStep,
  block: RecordedBlock = "steps",
  tag?: Pick<StepPlacement, "into" | "open" | "device">
): Promise<{
  savedTo: FlowSavedTo;
  stepCount: number;
  position: number[];
  /** The step opened a new `device:` block. */
  openedDevice: boolean;
  flow: FlowFile;
}> {
  const placement: StepPlacement = { block, ...tag };
  // The session's OWN key, not a fresh resolution of it: the lock this append
  // takes and the identity {@link assertSessionStillLive} checks must be the
  // same one, or a key that moved under the session (a symlink repointed
  // mid-recording) would let the append hold one lock while asserting about
  // another.
  return withFlowLock(session.key, async () => {
    assertSessionStillLive(session, step);
    session.lastTouchedSeq = touch();
    if (session.persist === "host") {
      const { updated, position, openedDevice } = await appendStep(
        session.filePath,
        step,
        placement
      );
      session.flow = parseFlow(updated);
      // Count inside the lock, off the just-refreshed `session.flow`: a caller
      // reading `session.flow.steps.length` after this returns would be racing a
      // concurrent same-key append, which can reassign `session.flow` between
      // the release here and that read.
      return {
        savedTo: session.filePath,
        stepCount: recordedCount(session.flow, block),
        position,
        openedDevice,
        flow: session.flow,
      };
    }
    // A copy: in client mode the in-memory flow is the ONLY copy, so a step
    // that validateFlow (a cross-field violation) or serializeFlow (an
    // unrepresentable step, e.g. a tap with un-normalized coordinates)
    // rejects must leave it as it was, or it would poison every later append
    // and the finish itself.
    const { flow, position, openedDevice } = placeStep(session.flow, step, placement);
    validateFlow(flow);
    const flowFile = serializeFlow(flow);
    session.flow = flow;
    return {
      savedTo: clientFileDirective(session.filePath, flowFile),
      stepCount: recordedCount(flow, block),
      position,
      openedDevice,
      flow,
    };
  });
}

/** Marks a key a shutdown step removed, in {@link RecordingSession.shutdownChanges}. */
const REMOVED_OUTPUT_KEY = Symbol("removed");

/** The output document a call recorded into `block` runs against ({@link RecordingSession.shutdownChanges}). */
export function recordingOutput(session: RecordingSession, block: RecordedBlock): FlowOutput {
  const doc = session.output ?? {};
  if (block !== "shutdown" || !session.shutdownChanges) return doc;
  const merged = { ...doc };
  for (const [key, value] of session.shutdownChanges) {
    if (value === REMOVED_OUTPUT_KEY) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/**
 * Keep what a call recorded into `block` returned, for the calls recorded after
 * it there. `ranAgainst` is the document the call started from: a shutdown call
 * keeps only what it changed in it, since other calls may have moved the
 * session's document while it ran.
 */
export function keepRecordingOutput(
  session: RecordingSession,
  block: RecordedBlock,
  doc: FlowOutput,
  ranAgainst: FlowOutput
): void {
  if (block === "steps") {
    session.output = doc;
    return;
  }
  const changes = (session.shutdownChanges ??= new Map());
  for (const key of Object.keys(ranAgainst)) {
    if (!Object.hasOwn(doc, key)) changes.set(key, REMOVED_OUTPUT_KEY);
  }
  for (const [key, value] of Object.entries(doc)) {
    if (!Object.hasOwn(ranAgainst, key) || !isDeepStrictEqual(ranAgainst[key], value)) {
      changes.set(key, value);
    }
  }
}

/** What the deferred fragment shutdown did when a recording call ran it. */
export interface FragmentShutdownReport {
  /** No step failed or errored. */
  ok: boolean;
  /** The step reports, each with `shutdown: true`, newest fragment first. */
  steps: object[];
  /** Each kept block that did not run because another recording or session holds its device. */
  notRun?: string[];
}

type DeferredShutdown = NonNullable<RecordingSession["deferredShutdown"]>[number];

/** The device block of a multi-device recording that queued each kept fragment shutdown. */
const deferredShutdownLane = new WeakMap<DeferredShutdown, RecordingLane>();

/** Queues the `shutdown:` of a fragment that a step line ran on `lane`, when it has one. */
export function keepDeferredShutdown(
  session: RecordingSession,
  run: DeferredShutdown,
  lane?: RecordingDevice
): void {
  (session.deferredShutdown ??= []).push(run);
  if (lane && session.lanes) deferredShutdownLane.set(run, lane as RecordingLane);
}

/**
 * Why a kept fragment shutdown of a multi-device recording cannot run now,
 * naming its device: the device's hold lapsed and another recording, or a
 * session other than `callSession`, holds it. The take that restarted this one
 * may hold it: its start runs the shutdown. Undefined when it can run.
 */
export async function deferredShutdownBlocked(
  session: RecordingSession,
  run: DeferredShutdown,
  callSession: string | undefined
): Promise<string | undefined> {
  const lane = deferredShutdownLane.get(run);
  if (!lane || lane.binding) return undefined;
  const id = lane.runner.state.device.id;
  const held = recordingHolding(id);
  // By the file and not the name: another project can record under the same name.
  const restarted = held && recordings.get(session.key);
  if (restarted && recordingDevices(restarted).some((d) => d.binding === held)) return undefined;
  const by =
    held !== undefined
      ? `the live recording "${held.name}"${held.name === session.name ? " of another project" : ""}`
      : (await deviceClaims.ownerOf(claimKey(id), callSession)) === "another session"
        ? "another session"
        : undefined;
  return by && `${lane.name} (${id}), which ${by} holds`;
}

/**
 * Run the deferred `shutdown:` of the fragments recorded as `run:` steps
 * ({@link RecordingSession.deferredShutdown}), newest first, in the call `ctx`,
 * as a replay runs them before the test's own shutdown steps. Each block runs
 * after one before it failed. What they return goes to the later shutdown
 * calls only ({@link keepRecordingOutput}). A block the call's cancel reached
 * stays kept, for a later call to run, since the recording goes on. Undefined
 * when no step ran.
 */
export async function runDeferredShutdown(
  session: RecordingSession,
  ctx: ToolContext | undefined
): Promise<FragmentShutdownReport | undefined> {
  const queued = session.deferredShutdown;
  if (!queued?.length) return undefined;
  // Taken before the first await, so a concurrent call cannot run it twice.
  delete session.deferredShutdown;
  // Nothing runs on a device another recording or session took after its hold lapsed.
  const blocked = new Map<DeferredShutdown, string>();
  for (const run of queued) {
    const why = await deferredShutdownBlocked(session, run, ctx?.session);
    if (why) blocked.set(run, why);
  }
  const ranAgainst = recordingOutput(session, "shutdown");
  const output = { doc: structuredClone(ranAgainst) };
  const steps: object[] = [];
  const kept: typeof queued = [];
  let thrown: { error: unknown } | undefined;
  const notRun: string[] = [];
  for (const run of [...queued].reverse()) {
    const why = blocked.get(run);
    if (why) {
      notRun.push(why);
      continue;
    }
    if (!ctx?.signal?.aborted) {
      try {
        await run(ctx, output, steps);
      } catch (error) {
        thrown ??= { error };
      }
    }
    // Recording order, ahead of any block queued while this one ran.
    if (ctx?.signal?.aborted) kept.unshift(run);
  }
  if (kept.length > 0) session.deferredShutdown = [...kept, ...(session.deferredShutdown ?? [])];
  keepRecordingOutput(session, "shutdown", output.doc, ranAgainst);
  if (thrown) throw thrown.error;
  if (steps.length === 0 && notRun.length === 0) return undefined;
  const failed = steps.some((s) => {
    const status = (s as { status?: unknown }).status;
    return status === "fail" || status === "error";
  });
  return { ok: !failed, steps, ...(notRun.length > 0 && { notRun }) };
}

/** The sentence a recording call's message or error gives a {@link FragmentShutdownReport}. */
export function fragmentShutdownNote(report: FragmentShutdownReport): string {
  const total = report.steps.length;
  const count = (...statuses: string[]) =>
    report.steps.filter((s) => statuses.includes((s as { status?: string }).status ?? "")).length;
  const failed = count("fail", "error");
  const skipped = count("skip");
  const notRun = (report.notRun ?? [])
    .map(
      (why) =>
        ` It did not run the kept shutdown: of a fragment on ${why}: undo what the fragment ` +
        `changed there with direct tool calls once it is free.`
    )
    .join("");
  if (total === 0) return notRun.trimStart();
  return (
    `Separately, the recording ran the kept shutdown: of the fragments recorded as run: ` +
    `steps, as a replay does before the shutdown steps (${total} ${total === 1 ? "step" : "steps"}` +
    (failed === 0 ? "" : `, ${failed} failed; see fragmentShutdown`) +
    (skipped === 0
      ? ""
      : `, ${skipped} skipped as cancelled, which a later shutdown call or the finish runs again`) +
    `).` +
    notRun
  );
}

/**
 * Run `call` after the deferred fragment shutdown ({@link runDeferredShutdown}),
 * and say in its message, or in its error, that the shutdown ran: it has, also
 * when the call is then refused.
 */
async function afterDeferredShutdown<R extends { message: string }>(
  session: RecordingSession,
  ctx: ToolContext | undefined,
  call: () => Promise<R>
): Promise<R & { fragmentShutdown?: FragmentShutdownReport }> {
  const report = await runDeferredShutdown(session, ctx);
  if (!report) return call();
  const note = fragmentShutdownNote(report);
  let result: R;
  try {
    result = await call();
  } catch (err) {
    if (err instanceof Error) err.message = `${err.message} ${note}`;
    throw err;
  }
  const lead = /[.!?]$/.test(result.message) ? result.message : `${result.message}.`;
  return { ...result, message: `${lead} ${note}`, fragmentShutdown: report };
}

/**
 * A recorder whose `shutdown: true` calls first run the deferred fragment
 * shutdown ({@link afterDeferredShutdown}): a replay runs it before the test's
 * own shutdown steps, and what it returns reaches them. `refuse` runs before
 * it, so a call it refuses runs nothing.
 */
export function deferredShutdownFirst<
  P extends { name: string; project_root: string; shutdown?: boolean | undefined },
  R extends { message: string; fragmentShutdown?: FragmentShutdownReport },
>(
  tool: ToolDefinition<P, R>,
  refuse?: (session: RecordingSession, params: P, ctx: ToolContext | undefined) => Promise<void>
): ToolDefinition<P, R> {
  const record = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(services, params, ctx) {
      if (!params.shutdown) return record(services, params, ctx);
      const session = await requireRecordingSession(params.project_root, params.name);
      await refuse?.(session, params, ctx);
      return afterDeferredShutdown(session, ctx, () => record(services, params, ctx));
    },
  };
}

/** How many steps `block` of a flow holds ({@link countSteps}). */
export function recordedCount(flow: FlowFile, block: RecordedBlock): number {
  return countSteps(block === "shutdown" ? (flow.shutdown ?? []) : flow.steps);
}

/**
 * The steps of a list: its entries, with the steps of each `device:` block
 * counted one by one. A `when:` block counts as one step.
 */
export function countSteps(list: readonly FlowStep[]): number {
  return list.reduce((n, step) => n + (step.kind === "device" ? step.steps.length : 1), 0);
}
