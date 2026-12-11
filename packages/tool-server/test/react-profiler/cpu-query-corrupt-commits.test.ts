import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import {
  cacheProfilerPaths,
  clearCachedProfilerPaths,
} from "../../src/blueprints/react-profiler-session";
import { profilerCpuQueryTool } from "../../src/tools/profiler/query/profiler-cpu-query";
import {
  buildCpuSampleIndex,
  serializeCpuSampleIndex,
} from "../../src/utils/react-profiler/pipeline/00-cpu-correlate";
import type { HermesCpuProfile } from "../../src/utils/react-profiler/types/input";

const PORT = 18_082;
const DEVICE = "cpu-query-corrupt-commits";

const PROFILE: HermesCpuProfile = {
  nodes: [
    { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2] },
    { id: 2, callFrame: { functionName: "work", url: "app.js", lineNumber: 10 }, children: [] },
  ],
  samples: [2, 2, 2],
  timeDeltas: [0, 1000, 1000],
  startTime: 0,
  endTime: 2000,
} as never;

let dir = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-cpu-query-corrupt-commits-"));
});

afterEach(async () => {
  clearCachedProfilerPaths(PORT, DEVICE);
  await fs.rm(dir, { recursive: true, force: true });
});

interface SessionFiles {
  /** Contents of the CPU sample index react-profiler-analyze caches; omitted = none cached. */
  cpuIndex?: string;
  /** Contents of the raw CPU profile; omitted = the file does not exist. */
  cpuProfile?: string;
  commits: string;
}

async function cacheSession(files: SessionFiles): Promise<void> {
  const write = async (name: string, contents: string | undefined) => {
    if (contents === undefined) return null;
    const file = path.join(dir, name);
    await fs.writeFile(file, contents);
    return file;
  };
  const commitsPath = await write("commits.json", files.commits);
  cacheProfilerPaths(
    PORT,
    {
      sessionId: "s",
      debugDir: dir,
      cpuProfilePath:
        (await write("cpu.json", files.cpuProfile)) ?? path.join(dir, "missing-cpu.json"),
      commitsPath,
      cpuSampleIndexPath: await write("cpu-index.json", files.cpuIndex),
      detectedArchitecture: null,
      anyCompilerOptimized: null,
      hotCommitIndices: null,
      totalReactCommits: null,
    },
    DEVICE
  );
}

type Params = Parameters<typeof profilerCpuQueryTool.execute>[1];

/** Parsed like an HTTP call, so the schema defaults apply. */
async function query(args: Record<string, unknown>): Promise<string> {
  const params = profilerCpuQueryTool.zodSchema!.parse({
    port: PORT,
    device_id: DEVICE,
    ...args,
  }) as Params;
  return (await profilerCpuQueryTool.execute({}, params)) as string;
}

const CACHED_INDEX = JSON.stringify(serializeCpuSampleIndex(buildCpuSampleIndex(PROFILE)));
const TRUNCATED_COMMITS = '{"commits":[{"commitIndex":0';

describe("profiler-cpu-query with a corrupt commits file", () => {
  it.each([
    ["a cached index", { cpuIndex: CACHED_INDEX }],
    ["only the raw profile", { cpuProfile: JSON.stringify(PROFILE) }],
  ])("answers the CPU-only modes from %s", async (_label, cpu) => {
    await cacheSession({ ...cpu, commits: TRUNCATED_COMMITS });

    for (const mode of [
      { mode: "top_functions" },
      { mode: "time_window", time_window_ms: { start: 0, end: 2 } },
      { mode: "call_tree", function_name: "work" },
    ]) {
      await expect(query(mode)).resolves.toContain("`work`");
    }
  });

  it("reports the corrupt file in component_cpu, the mode that reads it", async () => {
    await cacheSession({ cpuIndex: CACHED_INDEX, commits: TRUNCATED_COMMITS });

    const error = await query({ mode: "component_cpu", component_name: "Row" }).catch(
      (e: unknown) => e
    );
    expect(getFailureSignal(error)?.error_code).toBe(FAILURE_CODES.PROFILER_REACT_DUMP_INVALID);
    expect((error as Error).message).toContain("On-disk commit tree");
  });
});

describe("profiler-cpu-query with an unreadable cached index", () => {
  it("rebuilds the index from the raw profile", async () => {
    await cacheSession({
      cpuIndex: '{"version":',
      cpuProfile: JSON.stringify(PROFILE),
      commits: JSON.stringify({ commits: [] }),
    });

    await expect(query({ mode: "top_functions" })).resolves.toContain("`work`");
  });
});
