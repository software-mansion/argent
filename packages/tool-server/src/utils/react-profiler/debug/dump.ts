import { promises as fs } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { randomBytes } from "crypto";
import { writeFileAtomicSync } from "@argent/configuration-core";
import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { HermesCpuProfile, DevToolsFiberCommit } from "../types/input";

const DEBUG_DIR_NAME = "argent-profiler-cwd";

export async function getDebugDir(): Promise<string> {
  const dir = join(tmpdir(), DEBUG_DIR_NAME);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

const jsonReplacer = (_key: string, value: unknown): unknown => {
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
};

/**
 * Replaces the file whole, so a crash or a full disk mid-write never leaves a
 * truncated dump for a later reader. Non-fatal — returns null on error.
 */
function writeJsonFile(path: string, data: unknown, indent?: number): string | null {
  try {
    writeFileAtomicSync(path, JSON.stringify(data, jsonReplacer, indent));
    return path;
  } catch {
    return null;
  }
}

/** Pretty-printed JSON dump. Non-fatal — returns null on error. */
export async function writeDump(
  dir: string,
  filename: string,
  data: unknown
): Promise<string | null> {
  return writeJsonFile(join(dir, filename), data, 2);
}

/** Unindented JSON dump, for large profiling data. Non-fatal — returns null on error. */
export async function writeDumpCompact(
  dir: string,
  filename: string,
  data: unknown
): Promise<string | null> {
  return writeJsonFile(join(dir, filename), data);
}

export interface SessionDumps {
  sessionId: string;
  cpuProfilePath: string | null;
  commitsPath: string | null;
}

const MAX_SESSIONS_PER_SECOND = 100;

/** Writes `data` to a new hidden temp file in `dir`; null if it cannot be written. */
async function writeTempJson(dir: string, data: unknown): Promise<string | null> {
  const tmp = join(dir, `.react-profiler-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(data, jsonReplacer), { flag: "wx" });
    return tmp;
  } catch {
    await fs.rm(tmp, { force: true });
    return null;
  }
}

/**
 * Hard-links each temp file to its name. Fails without leaving any of the names
 * behind: "taken" if one already exists, "failed" on any other error.
 */
async function linkAll(links: [tmp: string, dest: string][]): Promise<"ok" | "taken" | "failed"> {
  const done: string[] = [];
  for (const [tmp, dest] of links) {
    try {
      await fs.link(tmp, dest);
      done.push(dest);
    } catch (err) {
      await Promise.all(done.map((d) => fs.rm(d, { force: true })));
      return (err as NodeJS.ErrnoException).code === "EEXIST" ? "taken" : "failed";
    }
  }
  return "ok";
}

/**
 * Saves a stopped session's CPU profile and commit tree under an id no other
 * session holds: `timestamp` (the stop time to the second), or `timestamp-2`,
 * `timestamp-3`, ... when another stop already took that second. The directory
 * is shared by every device and every tool-server on the host, and writing over
 * another session's files would leave its cached paths reading this session's
 * data. Each dump is written in full to a temp file and then linked to its name,
 * which fails if the name exists, so a name never holds a partial dump.
 * Non-fatal — a dump that cannot be written gets a null path and no file.
 */
export async function writeSessionDumps(
  dir: string,
  timestamp: string,
  cpuProfile: unknown,
  commitTree: unknown
): Promise<SessionDumps> {
  const cpuTmp = await writeTempJson(dir, cpuProfile);
  const commitsTmp = await writeTempJson(dir, commitTree);
  try {
    for (let n = 1; n <= MAX_SESSIONS_PER_SECOND; n++) {
      const sessionId = n === 1 ? timestamp : `${timestamp}-${n}`;
      const cpuProfilePath = cpuTmp && join(dir, `react-profiler-${sessionId}_cpu.json`);
      const commitsPath = commitsTmp && join(dir, `react-profiler-${sessionId}_commits.json`);
      const links: [string, string][] = [];
      if (cpuTmp && cpuProfilePath) links.push([cpuTmp, cpuProfilePath]);
      if (commitsTmp && commitsPath) links.push([commitsTmp, commitsPath]);
      const result = await linkAll(links);
      if (result === "taken") continue;
      if (result === "failed") break;
      return { sessionId, cpuProfilePath, commitsPath };
    }
    return { sessionId: timestamp, cpuProfilePath: null, commitsPath: null };
  } finally {
    for (const tmp of [cpuTmp, commitsTmp]) if (tmp) await fs.rm(tmp, { force: true });
  }
}

const RERUN = "Rerun react-profiler-start/stop to capture a fresh session.";

function dumpInvalid(message: string, stage: "parse" | "validate", cause?: unknown): FailureError {
  return new FailureError(
    message,
    {
      error_code: FAILURE_CODES.PROFILER_REACT_DUMP_INVALID,
      failure_stage: `react_profiler_dump_${stage}`,
      failure_area: "tool_server",
      error_kind: "validation",
    },
    cause instanceof Error ? { cause } : undefined
  );
}

/** Reads a session dump, failing with an actionable error when it is not JSON. */
async function readDumpJson(path: string, label: string): Promise<unknown> {
  const json = await fs.readFile(path, "utf8");
  try {
    return JSON.parse(json);
  } catch (err) {
    throw dumpInvalid(
      `${label} at ${path} is not valid JSON: the session dump is truncated or corrupt. ${RERUN}`,
      "parse",
      err
    );
  }
}

/**
 * Validates the shape so an old or partial dump fails here with an actionable
 * error rather than deep inside `buildCpuSampleIndex`.
 */
export async function readCpuProfile(path: string): Promise<HermesCpuProfile> {
  const parsed = (await readDumpJson(path, "On-disk CPU profile")) as Partial<HermesCpuProfile>;
  if (!parsed || typeof parsed !== "object") {
    throw dumpInvalid(
      `On-disk CPU profile at ${path} is missing or not an object. The session dump is corrupt. ${RERUN}`,
      "validate"
    );
  }
  if (
    !Array.isArray(parsed.samples) ||
    !Array.isArray(parsed.nodes) ||
    !Array.isArray(parsed.timeDeltas)
  ) {
    throw dumpInvalid(
      `On-disk CPU profile at ${path} is malformed (missing samples/nodes/timeDeltas). ` +
        `The session was likely recorded against a release build where Hermes CPU sampling never started, or the dump was truncated. ` +
        `Rerun react-profiler-start on a dev build and retry.`,
      "validate"
    );
  }
  if (typeof parsed.startTime !== "number" || typeof parsed.endTime !== "number") {
    throw dumpInvalid(
      `On-disk CPU profile at ${path} is missing startTime/endTime timestamps; the recording is incomplete and cannot be analysed.`,
      "validate"
    );
  }
  return parsed as HermesCpuProfile;
}

interface CommitTreeOnDisk {
  commits: DevToolsFiberCommit[];
  meta?: {
    detectedArchitecture?: "bridge" | "bridgeless" | null;
    anyCompilerOptimized?: boolean | null;
    hotCommitIndices?: number[] | null;
    totalReactCommits?: number | null;
    profileStartWallMs?: number | null;
    projectRoot?: string | null;
    deviceId?: string | null;
    port?: number | null;
    appName?: string | null;
    deviceName?: string | null;
    // [commitIndex, droppedFiberCount, droppedActualDurationMs] for fibers whose
    // display name could not be resolved at stop time (transient/unmounted).
    unattributedByCommit?: Array<[number, number, number]> | null;
    // Per-component counts over all commits (render-summary.ts). Absent on
    // sessions saved before it existed; read it through parseRenderSummary.
    renderSummary?: unknown;
  };
}

/**
 * Checks that the dump holds a `commits` list, so a hand-edited or damaged file
 * fails here with an actionable error instead of a later `TypeError`.
 */
export async function readCommitTree(path: string): Promise<CommitTreeOnDisk> {
  const parsed = (await readDumpJson(path, "On-disk commit tree")) as Partial<CommitTreeOnDisk>;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.commits)) {
    throw dumpInvalid(
      `On-disk commit tree at ${path} has no commits list: the session dump is corrupt. ${RERUN}`,
      "validate"
    );
  }
  return parsed as CommitTreeOnDisk;
}
