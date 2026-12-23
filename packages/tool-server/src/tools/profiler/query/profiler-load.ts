import { z } from "zod";
import { promises as fs } from "fs";
import * as path from "path";
import {
  FAILURE_CODES,
  FailureError,
  type ServiceRef,
  type ToolDefinition,
} from "@argent/registry";
import {
  cacheProfilerPaths,
  type ProfilerSessionPaths,
} from "../../../blueprints/react-profiler-session";
import {
  nativeProfilerSessionRef,
  type NativeProfilerSessionApi,
} from "../../../blueprints/native-profiler-session";
import { resolveDevice } from "../../../utils/device-info";
import { RN_ONLY_TOOL_CAPABILITY } from "../../debugger/debugger-service-ref";
import { readCommitTree } from "../../../utils/react-profiler/debug/dump";
import { readLeakChecks } from "../../../utils/ios-profiler/leak-checks";
import { runIosProfilerPipeline } from "../../../utils/ios-profiler/pipeline/index";
import { getDebugDir } from "../../../utils/react-profiler/debug/dump";
import { readAndroidNativeProfilerMetadata } from "../../../utils/android-profiler/session-metadata";
import { readXctraceSessionMetadata } from "../../../utils/ios-profiler/session-metadata";
import {
  isCaptureInFlight,
  inFlightGuardMessage,
} from "../../../utils/profiler-shared/capture-guard";
import { metroPort, metroPortField } from "../../../utils/debugger/metro-port";
import { metroDeviceIdParam } from "../../../utils/debugger/device-id-param";
import {
  parseRenderSummary,
  formatRenderTime,
  type RenderSummary,
} from "../../../utils/react-profiler/render-summary";

// session_id is interpolated into on-disk file paths, so restrict it to a token
// that cannot traverse out of the debug dir.
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function assertSafeSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    // The zod schema already rejects this with the same regex, so a value reaching
    // here means a caller bypassed the schema: a programmer error, not a
    // user-reachable failure that should carry a telemetry code.
    throw new Error(
      `Invalid session_id "${sessionId}". Allowed: letters, digits, '_' and '-' ` +
        `(no path separators, no "..").`
    );
  }
}

async function listSessions(debugDir: string): Promise<string> {
  let entries: string[];
  try {
    entries = await fs.readdir(debugDir);
  } catch {
    return "_No debug directory found. Profile the app first to generate trace data._";
  }

  const reactSessions = new Map<string, string[]>();
  const nativeSessions = new Map<string, string[]>();

  for (const entry of entries) {
    // A `-N` suffix marks a later session stopped in the same second. Anchored
    // to the dump names, so temp files left by an interrupted write stay out.
    const reactMatch = entry.match(
      /^react-profiler-(\d{8}-\d{6}(?:-\d+)?)_(?:cpu|commits|cpu-index)\.json$/
    );
    if (reactMatch) {
      const sid = reactMatch[1];
      if (!reactSessions.has(sid)) reactSessions.set(sid, []);
      reactSessions.get(sid)!.push(entry);
      continue;
    }

    const nativeMatch = entry.match(/^native-profiler-(\d{8}-?\d{6}(?:-launch-[a-f0-9-]{36})?)/);
    if (nativeMatch) {
      const sid = nativeMatch[1];
      if (!nativeSessions.has(sid)) nativeSessions.set(sid, []);
      nativeSessions.get(sid)!.push(entry);
    }
  }

  // Classify by artifact: a `.pftrace` (or its sidecar) is Android, an xctrace
  // `.trace` bundle or `_raw_*.xml` is iOS. iOS and Android captured in the same
  // second share one session id, so such a session is listed under BOTH headings
  // with its own files instead of one platform hiding the other. A lone
  // `-report.md` with no platform artifacts defaults to iOS.
  const iosSessions = new Map<string, string[]>();
  const androidSessions = new Map<string, string[]>();
  for (const [sid, files] of nativeSessions) {
    const androidFiles = files.filter(
      (f) => f.endsWith(".pftrace") || f.endsWith(".pftrace.metadata.json")
    );
    const iosFiles = files.filter((f) => f.endsWith(".trace") || f.includes("_raw_"));
    const sharedFiles = files.filter((f) => f.includes("-report.md"));
    if (androidFiles.length > 0) androidSessions.set(sid, [...androidFiles, ...sharedFiles]);
    if (iosFiles.length > 0) iosSessions.set(sid, [...iosFiles, ...sharedFiles]);
    if (androidFiles.length === 0 && iosFiles.length === 0) iosSessions.set(sid, files);
  }

  if (reactSessions.size === 0 && nativeSessions.size === 0) {
    return "_No profiling sessions found in the debug directory._";
  }

  const lines: string[] = ["## Available Profiling Sessions", ""];

  if (reactSessions.size > 0) {
    lines.push("### React Profiler Sessions", "");
    lines.push("| Session ID | Runtime | Device | Metro bundle |");
    lines.push("|---|---|---|---|");
    for (const [sid, files] of [...reactSessions.entries()].sort().reverse()) {
      let appName: string | null = null;
      let deviceName: string | null = null;
      let projectRoot: string | null = null;
      const commitsFile = files.find((f) => f.endsWith("_commits.json"));
      if (commitsFile) {
        try {
          const onDisk = await readCommitTree(path.join(debugDir, commitsFile));
          if (onDisk.meta) {
            appName = onDisk.meta.appName ?? null;
            deviceName = onDisk.meta.deviceName ?? null;
            projectRoot = onDisk.meta.projectRoot ?? null;
          }
        } catch {
          // older or corrupted file — leave the "—" placeholders
        }
      }
      const project = projectRoot ? path.basename(projectRoot) : null;
      lines.push(`| \`${sid}\` | ${appName ?? "—"} | ${deviceName ?? "—"} | ${project ?? "—"} |`);
    }
    lines.push("");
  }

  if (iosSessions.size > 0) {
    lines.push("### Native Profiler Sessions (iOS)", "");
    lines.push("| Session ID | Files |");
    lines.push("|---|---|");
    for (const [sid, files] of [...iosSessions.entries()].sort().reverse()) {
      const hasCpu = files.some((f) => f.includes("_raw_cpu.xml"));
      const hasHangs = files.some((f) => f.includes("_raw_hangs.xml"));
      const hasLeaks = files.some((f) => f.includes("_raw_leaks.xml"));
      const hasReport = files.some((f) => f.includes("-report.md"));
      const parts: string[] = [];
      if (hasCpu) parts.push("CPU");
      if (hasHangs) parts.push("hangs");
      if (hasLeaks) parts.push("leaks");
      if (hasReport) parts.push("report");
      lines.push(`| \`${sid}\` | ${parts.join(", ")} |`);
    }
    lines.push("");
  }

  if (androidSessions.size > 0) {
    lines.push("### Native Profiler Sessions (Android)", "");
    lines.push("| Session ID | Files |");
    lines.push("|---|---|");
    for (const [sid, files] of [...androidSessions.entries()].sort().reverse()) {
      const parts: string[] = [];
      if (files.some((f) => f.endsWith(".pftrace"))) parts.push("pftrace");
      if (files.some((f) => f.includes("-report.md"))) parts.push("report");
      lines.push(`| \`${sid}\` | ${parts.join(", ")} |`);
    }
    lines.push("");
  }

  lines.push(
    "_Use `load_react` or `load_native` with the session_id to load data for query tools._"
  );

  return lines.join("\n");
}

async function loadReactSession(
  debugDir: string,
  sessionId: string,
  port: number,
  deviceId: string
): Promise<string> {
  assertSafeSessionId(sessionId);
  const cpuPath = path.join(debugDir, `react-profiler-${sessionId}_cpu.json`);
  const commitsPath = path.join(debugDir, `react-profiler-${sessionId}_commits.json`);
  const cpuIndexPath = path.join(debugDir, `react-profiler-${sessionId}_cpu-index.json`);

  let hasCpu = false;
  let hasCommits = false;
  let hasCpuIndex = false;
  try {
    await fs.access(cpuPath);
    hasCpu = true;
  } catch {
    /* not present */
  }
  try {
    await fs.access(commitsPath);
    hasCommits = true;
  } catch {
    /* not present */
  }
  try {
    await fs.access(cpuIndexPath);
    hasCpuIndex = true;
  } catch {
    /* not present */
  }

  if (!hasCpu && !hasCommits) {
    throw new FailureError(
      `No data found for React session "${sessionId}". ` +
        `Expected files at:\n  ${cpuPath}\n  ${commitsPath}`,
      {
        error_code: FAILURE_CODES.PROFILER_DATA_NOT_LOADED,
        failure_stage: "profiler_load_react_session",
        failure_area: "tool_server",
        error_kind: "validation",
      }
    );
  }

  let detectedArchitecture: "bridge" | "bridgeless" | null = null;
  let anyCompilerOptimized: boolean | null = null;
  let hotCommitIndices: number[] | null = null;
  let totalReactCommits: number | null = null;
  let appName: string | null = null;
  let deviceName: string | null = null;
  let projectRoot: string | null = null;
  let commitCount = 0;
  let renderSummary: RenderSummary | null = null;
  let sampleInfo = "not available";

  if (hasCommits) {
    try {
      const onDisk = await readCommitTree(commitsPath);
      // The file holds one entry per fiber, not per commit.
      commitCount = new Set(onDisk.commits.map((c) => c.commitIndex)).size;
      if (onDisk.meta) {
        detectedArchitecture = onDisk.meta.detectedArchitecture ?? null;
        anyCompilerOptimized = onDisk.meta.anyCompilerOptimized ?? null;
        hotCommitIndices = onDisk.meta.hotCommitIndices ?? null;
        totalReactCommits = onDisk.meta.totalReactCommits ?? null;
        appName = onDisk.meta.appName ?? null;
        deviceName = onDisk.meta.deviceName ?? null;
        projectRoot = onDisk.meta.projectRoot ?? null;
        renderSummary = parseRenderSummary(onDisk.meta.renderSummary);
      }
    } catch {
      // non-fatal — file may be corrupted
    }
  }

  if (hasCpu) {
    try {
      const cpuJson = await fs.readFile(cpuPath, "utf8");
      const parsed = JSON.parse(cpuJson) as { samples?: unknown[] };
      sampleInfo = `${parsed.samples?.length ?? "?"} samples`;
    } catch {
      sampleInfo = "available (could not read sample count)";
    }
  }

  const sessionPaths: ProfilerSessionPaths = {
    sessionId,
    debugDir,
    cpuProfilePath: hasCpu ? cpuPath : null,
    commitsPath: hasCommits ? commitsPath : null,
    cpuSampleIndexPath: hasCpuIndex ? cpuIndexPath : null,
    detectedArchitecture,
    anyCompilerOptimized,
    hotCommitIndices,
    totalReactCommits,
    loadedFromDisk: true,
  };

  cacheProfilerPaths(port, sessionPaths, deviceId);

  const lines: string[] = [
    `Loaded React profiler session \`${sessionId}\` into port ${port}.`,
    "",
    `- Runtime: ${appName ?? "unknown"}`,
    `- Device: ${deviceName ?? "unknown"}`,
    `- Metro bundle: ${projectRoot ? path.basename(projectRoot) : "unknown"}`,
    `- CPU profile: ${sampleInfo}`,
    `- Commits persisted (hot ±1 margin, ≥16ms): ${commitCount}`,
    `- Total React commits: ${totalReactCommits ?? "unknown"}`,
    // Older sessions lack the summary; say so here, before render_counts does.
    renderSummary
      ? `- React render time (all commits): ${formatRenderTime(renderSummary)}`
      : `- Render counts over all commits: not available for this session`,
    `- Architecture: ${detectedArchitecture ?? "unknown"}`,
    "",
    "Query tools (`profiler-cpu-query`, `profiler-commit-query`) are now ready to use against this data.",
  ];

  return lines.join("\n");
}

async function loadNativeSession(
  debugDir: string,
  sessionId: string,
  api: NativeProfilerSessionApi,
  appProcessOverride?: string
): Promise<string> {
  assertSafeSessionId(sessionId);
  // Loading overwrites the session's capture state (traceFile, exportedFiles,
  // parsedData, …), which strands a live or unrecovered capture: stop's export
  // needs traceFile, and only the raw_*.xml that export writes can be loaded
  // back — the .trace bundle cannot.
  if (isCaptureInFlight(api)) {
    throw new FailureError(inFlightGuardMessage(api, "retry profiler-load"), {
      error_code: FAILURE_CODES.NATIVE_PROFILER_SESSION_ALREADY_RUNNING,
      failure_stage: "profiler_load_native_session",
      failure_area: "tool_server",
      error_kind: "validation",
    });
  }
  if (api.platform === "android") {
    const pftrace = path.join(debugDir, `native-profiler-${sessionId}.pftrace`);
    try {
      await fs.access(pftrace);
    } catch {
      throw new FailureError(
        `No native profiler .pftrace found for session "${sessionId}". ` +
          `Expected file at ${pftrace}`,
        {
          error_code: FAILURE_CODES.PROFILER_NATIVE_TRACE_MISSING,
          failure_stage: "profiler_load_android_pftrace",
          failure_area: "tool_server",
          error_kind: "not_found",
        }
      );
    }
    const metadata = await readAndroidNativeProfilerMetadata(pftrace);
    const appProcess = metadata?.appProcess ?? appProcessOverride?.trim();
    if (!appProcess) {
      throw new FailureError(
        `Android profiler session "${sessionId}" is missing its metadata sidecar. ` +
          "Retry profiler-load with app_process set to the Android package name used for the recording.",
        {
          error_code: FAILURE_CODES.PROFILER_NATIVE_METADATA_MISSING,
          failure_stage: "profiler_load_android_metadata",
          failure_area: "tool_server",
          error_kind: "validation",
        }
      );
    }
    api.traceFile = pftrace;
    api.exportedFiles = { pftrace };
    api.appProcess = appProcess;
    api.wallClockStartMs = metadata?.wallClockStartMs ?? null;
    api.parsedData = null;
    return [
      `Loaded Android profiler session \`${sessionId}\`.`,
      "",
      `- Trace file: \`${pftrace}\``,
      `- App package: \`${appProcess}\``,
      "",
      "Query tools (`profiler-stack-query`) will re-query the .pftrace on demand.",
      "Run `native-profiler-analyze` to produce a report from this trace.",
    ].join("\n");
  }

  const cpuXml = path.join(debugDir, `native-profiler-${sessionId}_raw_cpu.xml`);
  const hangsXml = path.join(debugDir, `native-profiler-${sessionId}_raw_hangs.xml`);
  const leaksXml = path.join(debugDir, `native-profiler-${sessionId}_raw_leaks.xml`);

  const files: Record<string, string | null> = {
    cpu: null,
    hangs: null,
    leaks: null,
  };

  try {
    await fs.access(cpuXml);
    files.cpu = cpuXml;
  } catch {
    /* file doesn't exist */
  }

  try {
    await fs.access(hangsXml);
    files.hangs = hangsXml;
  } catch {
    /* file doesn't exist */
  }

  try {
    await fs.access(leaksXml);
    files.leaks = leaksXml;
  } catch {
    /* file doesn't exist */
  }

  if (!files.cpu && !files.hangs && !files.leaks) {
    throw new FailureError(
      `No native profiler XML files found for session "${sessionId}". ` +
        `Expected files matching native-profiler-${sessionId}_raw_*.xml in ${debugDir}`,
      {
        error_code: FAILURE_CODES.PROFILER_NATIVE_TRACE_MISSING,
        failure_stage: "profiler_load_native_session",
        failure_area: "tool_server",
        // A trace missing on disk is not_found; validation stays for the
        // analyze-before-stop guard (NATIVE_PROFILER_NO_EXPORTED_TRACE).
        error_kind: "not_found",
      }
    );
  }

  // A Mac app session's own fields, saved by native-profiler-stop: without them a
  // reloaded short recording reads "All clear" and its hangs lose the suspended part.
  const metadata = await readXctraceSessionMetadata(
    path.join(debugDir, `native-profiler-${sessionId}.trace`)
  );
  const appSuspensions = metadata?.appSuspensions ?? null;
  const { cpuSamples, uiHangs, hangsRecorded, cpuHotspots, memoryLeaks } =
    await runIosProfilerPipeline(files, {
      appSuspensions,
    });

  const leakChecks = await readLeakChecks(api.platform, files.leaks, memoryLeaks);

  // raw_*.xml carry no start time, so the frozen anchor is null and the combined
  // report reports a missing native anchor rather than mis-anchoring to residue.
  api.parsedData = {
    cpuSamples,
    uiHangs,
    hangsRecorded,
    cpuHotspots,
    memoryLeaks,
    leaksRecorded: leakChecks.finished,
    hangsCanBeLeakChecks: leakChecks.instrumented && appSuspensions === null,
    mallocStackLogging: null,
    wallClockStartMs: null,
  };
  api.exportedFiles = files;
  // Clear every per-capture field an earlier live capture left behind, or analyze
  // attributes them to the loaded trace: mislabeled capture mode, samples dropped
  // by a stale CPU filter PID, a stale-trace note, and the report .md written over
  // the old trace's. A Mac app session's own fields come from its metadata file.
  api.mallocStackLogging = null;
  api.cpuFilterPid = null;
  api.appEndedDuringCapture = metadata?.appEndedDuringCapture ?? false;
  api.exportSkipReason = null;
  api.recordedMs = metadata?.recordedMs ?? null;
  api.appSuspensions = appSuspensions;
  api.wallClockStartMs = null;
  api.traceFile = null;

  const lines: string[] = [
    `Loaded native profiler session \`${sessionId}\`.`,
    "",
    `- CPU samples: ${cpuSamples.length}`,
    `- UI hangs: ${hangsRecorded ? uiHangs.length : "not recorded"}`,
    `- CPU hotspots: ${cpuHotspots.length}`,
    `- Memory leaks: ${leakChecks.finished ? memoryLeaks.length : "not recorded"}`,
    "",
    "Query tools (`profiler-stack-query`) are now ready to use against this data.",
  ];

  return lines.join("\n");
}

const profilerLoadAction = {
  list: {
    started: () => "Listing saved profiles",
    completed: () => "Listed saved profiles",
    failure: "list",
  },
  load_react: {
    started: (params: Params) => `Loading React profile ${params.session_id}`,
    completed: (params: Params) => `Loaded React profile ${params.session_id}`,
    failure: "load",
  },
  load_native: {
    started: (params: Params) => `Loading native profile ${params.session_id}`,
    completed: (params: Params) => `Loaded native profile ${params.session_id}`,
    failure: "load",
  },
} satisfies Record<
  Params["mode"],
  {
    started: (params: Params) => string;
    completed: (params: Params) => string;
    failure: string;
  }
>;

const zodSchema = z.object({
  mode: z
    .enum(["list", "load_react", "load_native"])
    .describe("`list`, `load_react`, or `load_native`."),
  session_id: z
    .string()
    .regex(SESSION_ID_PATTERN, "session_id may only contain letters, digits, '_' and '-'")
    .optional()
    .describe("Session ID from `list` (required for `load_*`)."),
  port: metroPortField,
  device_id: metroDeviceIdParam("Device id from `list-devices` to bind the loaded session to."),
  app_process: z
    .string()
    .optional()
    .describe("Android package name for legacy `.pftrace` sessions without metadata."),
});

type Params = z.infer<typeof zodSchema>;

export const profilerLoadTool: ToolDefinition<Params, string> = {
  id: "profiler-load",
  description: `List or restore saved React/native profiling sessions from disk into memory for \`profiler-*-query\` / \`react-profiler-analyze\` (\`load_react\` loads CPU+commits; \`load_native\` loads xctrace on iOS<flag:macos-apps>/Mac apps</flag:macos-apps> or \`.pftrace\` on Android).
Use when revisiting past sessions without re-recording (replaces the in-memory session for \`device_id\` without deleting disk files).
Returns a session list or loaded summary. Fails if \`session_id\` or its files are missing.`,
  zodSchema,
  interaction: {
    startedMsg: ({ params }) => profilerLoadAction[params.mode].started(params),
    completedMsg: ({ params }) => profilerLoadAction[params.mode].completed(params),
    failedMsg: ({ params, failureSignal }) =>
      `Failed to ${profilerLoadAction[params.mode].failure} saved profiles: ${failureSignal.error_code}`,
  },
  // The Hermes, xctrace and perfetto formats this loads have no Chromium
  // equivalent; the gate fails at the call site, not inside the trace parser.
  // Physical iPhones load the xctrace sessions native-profiler-stop and
  // native-profiler-launch-analysis write.
  capability: { ...RN_ONLY_TOOL_CAPABILITY, apple: { simulator: true, device: true } },
  // load_native re-parses the whole export, which can outlast the 30s MCP fetch
  // timeout; an aborted call is replayed, not cancelled.
  longRunning: true,
  services: (params) => {
    const svcs: Record<string, ServiceRef> = {};
    if (params.mode === "load_native") {
      svcs.session = nativeProfilerSessionRef(resolveDevice(params.device_id));
    }
    return svcs;
  },
  async execute(services, params) {
    const debugDir = await getDebugDir();

    switch (params.mode) {
      case "list":
        return listSessions(debugDir);

      case "load_react": {
        if (!params.session_id) {
          throw new FailureError(
            "load_react mode requires the session_id parameter. Use list mode first.",
            {
              error_code: FAILURE_CODES.PROFILER_QUERY_REQUIRED_PARAM_MISSING,
              failure_stage: "profiler_load_params",
              failure_area: "tool_server",
              error_kind: "validation",
            }
          );
        }
        return loadReactSession(debugDir, params.session_id, metroPort(params), params.device_id);
      }

      case "load_native": {
        if (!params.session_id) {
          throw new FailureError(
            "load_native mode requires the session_id parameter. Use list mode first.",
            {
              error_code: FAILURE_CODES.PROFILER_QUERY_REQUIRED_PARAM_MISSING,
              failure_stage: "profiler_load_params",
              failure_area: "tool_server",
              error_kind: "validation",
            }
          );
        }
        const api = services.session as NativeProfilerSessionApi;
        return loadNativeSession(debugDir, params.session_id, api, params.app_process);
      }

      default:
        throw new FailureError(`Unknown mode: ${params.mode}`, {
          error_code: FAILURE_CODES.PROFILER_QUERY_MODE_INVALID,
          failure_stage: "profiler_load_mode",
          failure_area: "tool_server",
          error_kind: "validation",
        });
    }
  },
};
