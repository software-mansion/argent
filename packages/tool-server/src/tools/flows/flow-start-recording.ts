import { z } from "zod";
import * as fs from "node:fs/promises";
import {
  FAILURE_CODES,
  LAUNCH_PLATFORMS,
  type DeviceInfo,
  type FileInputSpec,
  type Registry,
  type ToolContext,
  type ToolDefinition,
} from "@argent/registry";
import {
  countSteps,
  countStepsOnDisk,
  recordingSessionState,
  getFlowPath,
  getLegacyFlowPath,
  getRecordingSession,
  startRecordingSession,
  withFlowFileLock,
  writeNewFlowFile,
  clientFileDirective,
  flowVarsProblem,
  nameRecordSchema,
  deviceNameProblem,
  parseRequires,
  recordingDevices,
  RUNTIME_KINDS,
  serializeFlow,
  validateFlow,
  type FlowFile,
  type FlowRequires,
  type FlowSavedTo,
  type RecordingLane,
  fragmentShutdownNote,
  runDeferredShutdown,
  type FragmentShutdownReport,
} from "./flow-utils";
import { InvalidToolInputError, MACOS_APPS_FLAG } from "../../utils/capability";
import { resolveScriptEnv } from "./flow-script-step";
import {
  assertDeviceMeetsRequires,
  recordedRequirements,
  listedDeviceIds,
  resolveNamedFlowDevice,
} from "./flow-device";
import { newRecordingRunState } from "./flow-run";
import {
  cancelReservation,
  holdRecordingDevice,
  releaseRecordingDevice,
  reserveRecordingDevices,
  type DeviceBinding,
} from "./recording-device";
import { claimKey } from "../../utils/device-claims";
import { FLAG_ENUM_META_KEY } from "../../utils/flag-gated-text";

const MACOS_PLATFORM_FLAG = { [FLAG_ENUM_META_KEY]: { macos: MACOS_APPS_FLAG } };

/**
 * `project_root` is the AGENT's project; the probe says whether it also exists
 * on this host. A call without a link whose root is here (co-located) writes
 * the flow file here. A call over a link, or one whose root is not here, keeps
 * the recording in memory, and every mutating flow tool returns a client-write
 * directive, so the YAML lands in the agent's project instead of recreating its
 * layout here.
 */
const fileInputs: FileInputSpec[] = [
  { target: "project_root", path: "${project_root}", kind: "probe" },
];

/**
 * Steps of the saved test at `filePath`: 0 when there is no regular file or it
 * holds none, undefined when it does not parse or cannot be checked.
 * The type is checked first: reading a named pipe would block under the lock.
 */
async function savedTestSteps(filePath: string): Promise<number | undefined> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (err) {
    // Only a confirmed missing file is absent: ENOENT, or ENOTDIR when a parent
    // is a file. Any other error (ELOOP on a long symlink chain the writer
    // still resolves) may hide a saved test.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    return undefined;
  }
  // Not a saved test. The write replaces it by rename without reading it, or
  // fails with the real error (a directory).
  if (!stat.isFile()) return 0;
  return countStepsOnDisk(filePath, "both");
}

const zodSchema = z.object({
  name: z.string().describe("E2E test name (letters, digits, `_`, `-`)."),
  project_root: z.string().describe("Absolute path to the project root containing `.argent/e2e/`."),
  udid: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Target device id from `list-devices`: the device the steps run on. One live recording per device. Omit with `device_map`."
    ),
  device_map: z
    .record(z.string(), z.string().min(1))
    .optional()
    .describe(
      "A test on two or more devices, in place of `udid`: a name for each device, after its role in the test, to its id from `list-devices`. Send each step with the `udid` of the device it acts on."
    ),
  executionPrerequisite: z
    .string()
    .optional()
    .describe(
      "Fragments only: entry state assumed. Omit for standalone tests. A test that starts in a browser booted with `browser` is a fragment (no launch form); never point `chromium:` at a browser binary."
    ),
  requires: z
    .object({
      platform: z
        .union([
          z.enum(LAUNCH_PLATFORMS).meta(MACOS_PLATFORM_FLAG),
          z.array(z.enum(LAUNCH_PLATFORMS).meta(MACOS_PLATFORM_FLAG)).min(1),
        ])
        .optional(),
      runtimeKind: z.enum(RUNTIME_KINDS).optional(),
    })
    .strict()
    .optional()
    .describe(
      "Supported target filter (`platform` and/or `runtimeKind`, ANDed). Omit for any. Not with `device_map`, which saves each device's platform and runtime kind."
    ),
  overwrite: z
    .boolean()
    .optional()
    .describe(
      "Allow replacing a saved host file with steps or unreadable content. Restarting a live host recording needs no overwrite. Client-side files bypass this check."
    ),
  vars: nameRecordSchema(z.string(), "vars")
    .optional()
    .describe(
      "Test inputs to save under `vars:` and read with `{{var:NAME}}`. Use `{{secret:NAME}}` for credentials."
    ),
});

/**
 * `e2e-start-recording`. With `registry`, each id of `device_map` must be one
 * that `list-devices` shows, in any case; {@link flowStartRecordingTool} has
 * none and takes the ids as given.
 */
export function createFlowStartRecordingTool(registry: Registry): StartRecordingTool {
  return {
    ...flowStartRecordingTool,
    execute: (_services, params, ctx) => start(params, ctx, registry),
  };
}

type StartRecordingTool = ToolDefinition<
  z.infer<typeof zodSchema>,
  {
    message: string;
    restarted?: true;
    discardedSteps?: number;
    /** A restart: the kept shutdown of the discarded take's `run:` fragments, which it ran. */
    fragmentShutdown?: FragmentShutdownReport;
    e2eTestFile: string;
    /** @deprecated Same value as `e2eTestFile`, kept for clients that predate it. */
    flowFile: string;
    savedTo: FlowSavedTo;
  }
>;

export const flowStartRecordingTool: StartRecordingTool = {
  id: "e2e-start-recording",
  description: `Start a recording in \`.argent/e2e/<name>.yaml\`. Use when authoring a reusable test, before the first action. Load \`argent-create-e2e\` via your host or \`get-skill\`. Use \`e2e-add-step\` for actions and checks. Vega supports TV tests. Apple TV and Android TV are unsupported.
For a test that drives two or more devices, pass \`device_map\` instead of \`udid\`: steps of one device in a row form its \`device:\` block.
Use a fresh name. The host protects saved tests with steps unless \`overwrite\` is true. Client files can be replaced without warning. Restarting discards the live take and can run pending fragment cleanup. Holds the devices and pins supported status bars until finish or 30 minutes idle.
Returns \`e2eTestFile\`, \`savedTo\`, and any restart or cleanup details. Fails on a protected file, busy device, unmet \`requires\`, or write error.`,
  zodSchema,
  aliases: ["flow-start-recording"],
  // A restart runs the discarded take's fragment shutdown steps, which can call any tool or script.
  destructive: true,
  openWorld: true,
  interaction: {
    // Name the flow: concurrent recordings interleave in one log, and "flow
    // recording" would not say which.
    startedMsg: ({ params }) => `Starting recording of e2e test ${params.name}`,
    completedMsg: ({ params, result }) => {
      if (!result.restarted) return `Started recording e2e test ${params.name}`;
      // A plain "started" would hide that a live take was discarded.
      // `discardedSteps` is absent when the superseded file could not be read
      // or parsed - 0 is the answer a genuinely empty take gives - so do not
      // claim a count we do not have.
      const discarded = result.discardedSteps;
      return discarded === undefined
        ? `Restarted recording e2e test ${params.name}, discarding the previous take`
        : `Restarted recording e2e test ${params.name}, discarding ${discarded} ${discarded === 1 ? "step" : "steps"}`;
    },
    failedMsg: ({ params, failureSignal }) =>
      `Failed to start recording of e2e test ${params.name}: ${failureSignal.error_code}`,
  },
  fileInputs,
  // A restart may run the discarded take's fragment shutdown, on the device.
  longRunning: true,
  services: () => ({}),
  execute: (_services, params, ctx) => start(params, ctx),
};

async function start(
  params: z.infer<typeof zodSchema>,
  ctx: ToolContext | undefined,
  registry?: Registry
): ReturnType<StartRecordingTool["execute"]> {
  // The type emerges from the steps: a leading `launch` makes it e2e; an
  // executionPrerequisite documents a fragment.
  if (params.vars) {
    const problem = flowVarsProblem(params.vars);
    if (problem) throw new InvalidToolInputError(`vars ${problem}`);
  }
  // Before the file changes: a Mac app id with the flag off, or a device the
  // e2e test's `requires` excludes, can never run its steps.
  const named = await namedDevices(params, registry, ctx);
  const flow: FlowFile = {
    executionPrerequisite: params.executionPrerequisite ?? "",
    ...(params.requires ? { requires: parseRequires(params.requires) } : {}),
    ...(params.vars && Object.keys(params.vars).length > 0 ? { vars: params.vars } : {}),
    ...(named ? { devices: Object.fromEntries(named.map((d) => [d.name, d.requires])) } : {}),
    steps: [],
  };
  validateFlow(flow);
  const flowFile = serializeFlow(flow);
  const devices: DeviceInfo[] = named
    ? named.map((d) => d.device)
    : [resolveNamedFlowDevice(params.udid!)];
  const device = devices[0]!;
  if (!named) await assertDeviceMeetsRequires(device, flow.requires);

  // A call over a link keeps the flow on the client, also when this host has
  // a directory at the same path: a replay over that link reads the client
  // copy, so the recording must write it there. Without the header (no link,
  // an older client) the probe decides. No probe (direct invocation) means
  // the caller shares this filesystem, so host persistence stands.
  const probe = ctx?.fileInputs?.project_root;
  const persist = ctx?.linked || (probe && !probe.presentOnHost) ? "client" : "host";
  // A client released before the rename writes client files only under
  // `.argent/flows/` and drops a directive for `.argent/e2e/` without an
  // error, so its recording goes where it can save it.
  const filePath =
    persist === "client" && ctx?.legacyE2eDir
      ? getLegacyFlowPath(params.project_root, params.name)
      : getFlowPath(params.project_root, params.name);
  // After the path checks, which refuse a project_root the secret lookup
  // must not search from; before the existing file is replaced.
  if (params.vars) resolveScriptEnv(params.vars, params.project_root, ctx?.clientSecrets);

  // Truncate-and-register is one critical section: under the flow-file lock a
  // step from the take being discarded can neither slip in between the reset
  // and the swap nor land after both - it finds its session superseded and
  // fails.
  const { savedTo, replaced, discardedSteps, session } = await withFlowFileLock(
    params.project_root,
    params.name,
    async () => {
      // Read the take being discarded ONCE and drive both `restarted` and its
      // step count off that read. Count BEFORE the truncate destroys it, and
      // where it actually lives: on disk in host mode, since a hand-edit made
      // mid-recording is part of the take and the session's in-memory copy
      // only catches up on the next append (see {@link countStepsOnDisk}); in
      // client mode this host has no file and the in-memory copy IS the take.
      //
      // `replaced` is this read, NOT `startRecordingSession`'s return: awaits
      // sit between the two and {@link evictIfOverCapacity} runs under some
      // OTHER key's lock, so it can drop this key in that window — the return
      // would then report an already-truncated restart as a fresh start and
      // lose the count. This read is inside our own key's lock.
      const replaced = (await getRecordingSession(params.project_root, params.name)) ?? null;
      // One synchronous check-and-take of every device before the file is
      // reset: of two starts on one device, the second is refused.
      const taken = replaced ? recordingDevices(replaced) : [];
      const reserved: DeviceBinding[] = [];
      try {
        reserved.push(...reserveRecordingDevices(params.name, devices, taken));
        const discardedSteps =
          replaced === null
            ? undefined
            : replaced.persist === "host"
              ? await countStepsOnDisk(replaced.filePath, "both")
              : countSteps(replaced.flow.steps) + countSteps(replaced.flow.shutdown ?? []);

        // A saved test is not a live take: replacing it would silently destroy
        // a finished, possibly committed test. Only a live take that owns this
        // host file is exempt; a client-backed one never wrote it. Only the
        // host can read the file; in client mode it lives on the client.
        const ownsHostFile = replaced?.persist === "host";
        if (!ownsHostFile && persist === "host" && params.overwrite !== true) {
          const savedSteps = await savedTestSteps(filePath);
          if (savedSteps !== 0) {
            const holds =
              savedSteps === undefined
                ? "content this host cannot parse"
                : `${savedSteps} step${savedSteps === 1 ? "" : "s"}`;
            throw new InvalidToolInputError(
              `${filePath} already holds a saved e2e test (${holds}); nothing was changed. ` +
                `Record under a new name, or pass \`overwrite: true\` to replace it.`,
              { error_code: FAILURE_CODES.FLOW_FILE_EXISTS }
            );
          }
        }

        let savedTo: FlowSavedTo;
        if (persist === "host") {
          await writeNewFlowFile(filePath, flowFile);
          savedTo = filePath;
        } else {
          savedTo = clientFileDirective(filePath, flowFile);
        }
        const session = await startRecordingSession({
          name: params.name,
          projectRoot: params.project_root,
          persist,
          filePath,
          flow,
          ...(named
            ? { lanes: recordingLanes(named, reserved, flow) }
            : {
                runner: { state: newRecordingRunState(device, flow), ranSeq: 0 },
                binding: reserved[0]!,
              }),
        });
        return { savedTo, replaced, discardedSteps, session };
      } catch (error) {
        // The take being replaced may have been dropped meanwhile: the cap
        // evicts under another key's lock.
        const replacedLive = replaced !== null && recordingSessionState(replaced) === "live";
        for (const binding of reserved) cancelReservation(binding, replacedLive);
        throw error;
      }
    }
  );
  // The status bar shows fixed values until the finish, as in a replay, so a
  // recorded snapshot sees what the replay sees. A restart first releases
  // the devices of the discarded take, also when its shutdown below fails.
  const hold = async () => {
    if (replaced) await Promise.all(recordingDevices(replaced).map(releaseRecordingDevice));
    return Promise.all(
      recordingDevices(session).map((d) =>
        holdRecordingDevice(d, { session: ctx?.session, signal: ctx?.signal })
      )
    );
  };
  let fragmentShutdown: FragmentShutdownReport | undefined;
  try {
    // The discarded take's recorded fragments ran, so their kept shutdown
    // runs now, as it would have at its finish, on the device the take holds.
    fragmentShutdown = replaced ? await runDeferredShutdown(replaced, ctx) : undefined;
  } catch (error) {
    await hold();
    throw error;
  }
  const statusBars = await hold();
  const pin = named
    ? pinNote(
        named.map((d) => d.name),
        statusBars
      )
    : statusBars[0] === "pinned"
      ? " The status bar is pinned until e2e-finish-recording."
      : statusBars[0] === "failed"
        ? " The status bar could not be pinned, so a recorded snapshot sees the live clock. " +
          "The next e2e-add-step `step` tries again."
        : "";
  const on = named ? deviceList(named) : device.id;

  // Recordings are keyed per flow file, so only a same-key restart replaces
  // anything; starting a *different* flow abandons nothing to report.
  if (replaced) {
    // Only claim the file was reset when this process reset it: in client mode
    // truncation waits on the client applying the directive, and a rejected
    // path or a failed write there comes back as `savedTo: null`.
    const reset =
      persist === "host"
        ? `${filePath} reset to an empty e2e test.`
        : `${filePath} is reset to an empty e2e test once your client applies \`savedTo\` ` +
          `(a null \`savedTo\` means it did not).`;
    // An unreadable or unparseable file leaves the loss uncounted, so report
    // the discard without a number rather than one the file disagrees with.
    const lost =
      discardedSteps === undefined
        ? "the previous take"
        : `the previous take (${discardedSteps} step${discardedSteps === 1 ? "" : "s"})`;
    return {
      message:
        `Restarted recording "${params.name}" — ${lost} was discarded and ` +
        reset +
        (fragmentShutdown ? ` ${fragmentShutdownNote(fragmentShutdown)}` : "") +
        ` It records on ${on}.${pin}`,
      restarted: true,
      ...(fragmentShutdown ? { fragmentShutdown } : {}),
      ...(discardedSteps === undefined ? {} : { discardedSteps }),
      e2eTestFile: flowFile,
      flowFile,
      savedTo,
    };
  }

  return {
    message: `Started recording "${params.name}" e2e test on ${on}.${pin}`,
    e2eTestFile: flowFile,
    flowFile,
    savedTo,
  };
}

/** A device of a multi-device recording: its name, the device, and what `devices:` saves for it. */
interface NamedDevice {
  name: string;
  device: DeviceInfo;
  requires: FlowRequires;
}

/**
 * The devices of `device_map`, or undefined for a recording on `udid`. Takes
 * exactly one of the two, and two or more distinct devices in the map.
 */
async function namedDevices(
  params: {
    udid?: string | undefined;
    device_map?: Record<string, string> | undefined;
    requires?: unknown;
  },
  registry: Registry | undefined,
  ctx: ToolContext | undefined
): Promise<NamedDevice[] | undefined> {
  const map = params.device_map;
  if ((map === undefined) === (params.udid === undefined)) {
    throw new InvalidToolInputError(
      "Pass udid for a test on one device, or device_map for a test on two or more devices, not both."
    );
  }
  if (map === undefined) return undefined;
  const entries = Object.entries(map);
  if (entries.length < 2) {
    throw new InvalidToolInputError(
      "device_map needs two or more devices. Record a test on one device with udid."
    );
  }
  if (params.requires !== undefined) {
    throw new InvalidToolInputError(
      "requires does not apply with device_map: the recording saves the platform and runtime kind of each device under devices."
    );
  }
  for (const [name] of entries) {
    const problem = deviceNameProblem(name);
    if (problem) throw new InvalidToolInputError(`device_map ${problem}.`);
  }
  // The listed spelling of each id, so two spellings of one device are one device.
  const listed = registry && (await listedDeviceIds(registry, ctx));
  const named = entries.map(([name, id]) => {
    const device = resolveNamedFlowDevice(id);
    if (!listed) return { name, device };
    const spelled = listed.find((l) => l.toLowerCase() === id.toLowerCase());
    if (spelled === undefined) {
      throw new InvalidToolInputError(
        `device_map binds ${name} to ${id}, which list-devices does not show. Give each name a device id from list-devices.`
      );
    }
    return { name, device: spelled === id ? device : resolveNamedFlowDevice(spelled) };
  });
  const byKey = new Map<string, string>();
  for (const { name, device } of named) {
    const other = byKey.get(claimKey(device.id));
    if (other !== undefined) {
      throw new InvalidToolInputError(
        `device_map binds ${other} and ${name} to one device, ${device.id}. Give each name its own device.`
      );
    }
    byKey.set(claimKey(device.id), name);
  }
  return Promise.all(
    named.map(async (d) => ({ ...d, requires: await recordedRequirements(d.device) }))
  );
}

/**
 * The lanes of a multi-device recording, one per name, each holding its
 * device. They share the run state a replay shares between its devices.
 */
function recordingLanes(
  named: readonly NamedDevice[],
  reserved: readonly DeviceBinding[],
  flow: FlowFile
): Map<string, RecordingLane> {
  const lanes = new Map<string, RecordingLane>();
  let shared: ReturnType<typeof newRecordingRunState> | undefined;
  for (const [i, { name, device }] of named.entries()) {
    const state = { ...newRecordingRunState(device, flow), lane: name };
    shared ??= state;
    state.snapshotApps = shared.snapshotApps;
    state.networkCaptureNoted = shared.networkCaptureNoted;
    lanes.set(name, { name, runner: { state, ranSeq: 0 }, binding: reserved[i]! });
  }
  return lanes;
}

/** `a and b`, or `a, b, and c`. */
function andList(items: readonly string[]): string {
  return items.length <= 2
    ? items.join(" and ")
    : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

/** `alice (<id>) and bob (<id>)`. */
function deviceList(named: readonly NamedDevice[]): string {
  return andList(named.map(({ name, device }) => `${name} (${device.id})`));
}

/** What the answer of a multi-device start says about the status bars it pinned. */
function pinNote(
  names: readonly string[],
  statusBars: readonly ("pinned" | "failed" | "none")[]
): string {
  const of = (status: string) => names.filter((_, i) => statusBars[i] === status);
  const pinned = of("pinned");
  const failed = of("failed");
  const barsOf = (of: string[]) => `bar${of.length === 1 ? "" : "s"} of ${andList(of)}`;
  const bars = (of: string[]) => `${barsOf(of)} ${of.length === 1 ? "is" : "are"}`;
  return (
    (pinned.length > 0 ? ` The status ${bars(pinned)} pinned until e2e-finish-recording.` : "") +
    (failed.length > 0
      ? ` The status ${barsOf(failed)} could not be pinned, so a recorded snapshot there sees ` +
        "the live clock. The next e2e-add-step `step` on it tries again."
      : "")
  );
}
