/**
 * A trace with no leaks export must not read as leak-free.
 *
 * The all-processes capture fallback records the built-in Time Profiler template,
 * which has no Leaks instrument, so stop exports no leaks file. The reports used to
 * treat that like a capture with zero leaks: analyze said "All clear — no CPU
 * hotspots, UI hangs, or memory issues detected", leak_stacks said "No memory leaks
 * detected" and the combined report said "0 leaks". A capture whose template has
 * the Leaks instrument exports an empty table when nothing leaked, so a missing
 * export always means the leaks were not checked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import {
  nativeProfilerSessionBlueprint,
  type NativeProfilerSessionApi,
} from "../../src/blueprints/native-profiler-session";
import {
  cacheProfilerPaths,
  clearCachedProfilerPaths,
} from "../../src/blueprints/react-profiler-session";
import {
  LEAK_CHECK_HANG_NOTE,
  LEAKS_NOT_RECORDED,
  renderNativeProfilerReport,
} from "../../src/utils/ios-profiler/render";
import type { ProfilerPayload, UiHang } from "../../src/utils/ios-profiler/types";

// profiler-load reads saved sessions from getDebugDir(); point it at the test dir.
// The rest of the module stays real: the combined report reads commits with it.
vi.mock("../../src/utils/react-profiler/debug/dump", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/react-profiler/debug/dump")>()),
  getDebugDir: vi.fn(),
}));

// The Android combined report re-queries the .pftrace through trace processor.
vi.mock("../../src/utils/android-profiler/pipeline/index", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/android-profiler/pipeline/index")>()),
  loadAndroidCombinedData: vi.fn(),
}));

import { getDebugDir } from "../../src/utils/react-profiler/debug/dump";
import { loadAndroidCombinedData } from "../../src/utils/android-profiler/pipeline/index";
import { analyzeNativeProfilerIos } from "../../src/tools/profiler/native-profiler/platforms/ios";
import {
  profilerStackQueryTool,
  renderLeakStacksIos,
} from "../../src/tools/profiler/query/profiler-stack-query";
import { profilerLoadTool } from "../../src/tools/profiler/query/profiler-load";
import { profilerCombinedReportTool } from "../../src/tools/profiler/combined/profiler-combined-report";

const DEVICE = "ios-sim";
const ANDROID_DEVICE = "emulator-5554";
const PORT = 8081;

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-leaks-not-recorded-"));
  vi.mocked(getDebugDir).mockResolvedValue(dir);
});

afterEach(async () => {
  clearCachedProfilerPaths(PORT, DEVICE);
  clearCachedProfilerPaths(PORT, ANDROID_DEVICE);
  await fs.rm(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

const SESSION_ID = "20261030-120000";
const EMPTY_HANGS_TABLE =
  '<trace-query-result><node><schema name="potential-hangs"/></node></trace-query-result>';
const EMPTY_LEAKS_TABLE = "<trace-query-result><node></node></trace-query-result>";

function leakStacks(api: NativeProfilerSessionApi): Promise<string> {
  return profilerStackQueryTool.execute({ session: api } as never, {
    device_id: DEVICE,
    mode: "leak_stacks",
    top_n: 15,
  });
}

function loadNative(api: NativeProfilerSessionApi): Promise<string> {
  return profilerLoadTool.execute({ session: api } as never, {
    mode: "load_native",
    session_id: SESSION_ID,
    port: PORT,
    device_id: DEVICE,
  });
}

// The .md report analyze writes next to the trace, built separately from the
// inline report.
async function readReportFile(reportFile: string | null): Promise<string> {
  expect(reportFile).not.toBeNull();
  return fs.readFile(reportFile!, "utf8");
}

// Writes a saved iOS session to the debug dir the way stop leaves it on disk.
async function writeSavedIosSession(sessionId: string): Promise<void> {
  const base = path.join(dir, `native-profiler-${sessionId}`);
  await fs.writeFile(`${base}_raw_cpu.xml`, "");
  await fs.writeFile(`${base}_raw_hangs.xml`, EMPTY_HANGS_TABLE);
}

// The run data of the Leaks instrument is from recordings of an app without leaks on an
// iOS 27.0 simulator with Xcode 27.3: 4 s ("unfinished") and 25 s ("finished").
async function writeEmptyLeaksTable(check: "finished" | "unfinished"): Promise<string> {
  const base = path.join(dir, `native-profiler-${SESSION_ID}`);
  const runData = path.join(`${base}.trace`, "instrument_data", "INSTRUMENT", "run_data");
  await fs.mkdir(runData, { recursive: true });
  await fs.copyFile(
    path.join(__dirname, "..", "fixtures", "xctrace", `leaks-check-${check}.run.zip`),
    path.join(runData, "1.run.zip")
  );
  await fs.writeFile(`${base}_raw_leaks.xml`, EMPTY_LEAKS_TABLE);
  return `${base}_raw_leaks.xml`;
}

// Seeds a React session so the combined report has commits to correlate.
async function cacheReactSession(deviceId: string): Promise<void> {
  const commitsPath = path.join(dir, "commits.json");
  const commit = {
    commitIndex: 0,
    timestamp: 1000,
    componentName: "MyComp",
    actualDuration: 500,
    selfDuration: 500,
    commitDuration: 500,
    didRender: true,
    changeDescription: null,
  };
  await fs.writeFile(
    commitsPath,
    JSON.stringify({ commits: [commit], meta: { profileStartWallMs: 1_000_000 } })
  );
  cacheProfilerPaths(
    PORT,
    {
      sessionId: "s",
      debugDir: dir,
      cpuProfilePath: null,
      commitsPath,
      cpuSampleIndexPath: null,
      detectedArchitecture: null,
      anyCompilerOptimized: null,
      hotCommitIndices: [0],
      totalReactCommits: 1,
    },
    deviceId
  );
}

async function freshIosSession(): Promise<NativeProfilerSessionApi> {
  const device = { id: DEVICE, platform: "ios" as const, kind: "simulator" as const };
  const { api } = await nativeProfilerSessionBlueprint.factory({}, device, { device });
  return api;
}

async function buildIosSession(leaksFile: string | null): Promise<NativeProfilerSessionApi> {
  const api = await freshIosSession();
  api.traceFile = path.join(dir, "native-profiler-ios.trace");
  const cpu = path.join(dir, "raw_cpu.xml");
  const hangs = path.join(dir, "raw_hangs.xml");
  await fs.writeFile(cpu, "");
  await fs.writeFile(hangs, EMPTY_HANGS_TABLE);
  api.exportedFiles = { cpu, hangs, leaks: leaksFile };
  return api;
}

const hang: UiHang = {
  type: "ui_hang",
  platform: "ios",
  hangType: "Hang",
  startNs: 1_000_000,
  endNs: 2_000_000,
  durationMs: 1,
  startTimeFormatted: "0:01",
  severity: "RED",
  suspectedFunctions: [],
  appCallChains: [],
};

describe("iOS reports when no leak data was recorded", () => {
  it("analyze says leaks were not checked instead of all clear", async () => {
    const api = await buildIosSession(null);
    const res = await analyzeNativeProfilerIos(api);

    expect(res.report).toContain(LEAKS_NOT_RECORDED);
    expect(res.report).not.toContain("memory issues detected");
    expect(res.report).toContain("No CPU hotspots or UI hangs detected.");
    // Not an export failure: CPU and hangs were analyzed.
    expect(res.status).toBe("ok");
    expect(res.exportErrors).toEqual({});
    expect(api.parsedData?.leaksRecorded).toBe(false);

    const file = await readReportFile(res.reportFile);
    expect(file).toContain(LEAKS_NOT_RECORDED);
    expect(file).not.toContain("memory issues detected");
  });

  it("analyze keeps the all-clear wording when a leak check finished", async () => {
    const api = await buildIosSession(await writeEmptyLeaksTable("finished"));
    const res = await analyzeNativeProfilerIos(api);

    expect(res.report).toContain("All clear — no CPU hotspots, UI hangs, or memory issues");
    expect(res.report).not.toContain(LEAKS_NOT_RECORDED);
    expect(api.parsedData?.leaksRecorded).toBe(true);
  });

  it("does not read as leak-free, analyzed or loaded, when no leak check finished", async () => {
    const analyzed = await buildIosSession(await writeEmptyLeaksTable("unfinished"));
    const { report } = await analyzeNativeProfilerIos(analyzed);
    expect(report).toContain(LEAKS_NOT_RECORDED);
    expect(report).toContain("The trace holds no finished leak check");
    expect(report).not.toContain("memory issues detected");
    expect(await leakStacks(analyzed)).toContain(LEAKS_NOT_RECORDED);

    await writeSavedIosSession(SESSION_ID);
    const loaded = await freshIosSession();
    expect(await loadNative(loaded)).toContain("- Memory leaks: not recorded");
    expect(await leakStacks(loaded)).toContain(LEAKS_NOT_RECORDED);
  });

  it("analyze treats a leaks export that vanished before analyze as not recorded", async () => {
    // Stop reported the file, but it is gone by the time analyze runs.
    const api = await buildIosSession(path.join(dir, "raw_leaks.xml"));
    const res = await analyzeNativeProfilerIos(api);

    expect(api.parsedData?.leaksRecorded).toBe(false);
    expect(res.exportErrors.leaks).toContain("no leak data could be analyzed");
    expect(res.report).toContain(LEAKS_NOT_RECORDED);
    expect(res.report).not.toContain("memory issues detected");
  });

  it("the full report flags leaks as not recorded in the header and summary", async () => {
    const payload: ProfilerPayload = {
      metadata: { traceFile: null, platform: "iOS", timestamp: "2026-10-30T00:00:00Z" },
      bottlenecks: [hang],
    };
    const res = await renderNativeProfilerReport({
      payload,
      traceFile: path.join(dir, "native-profiler-ios.trace"),
      leaksRecorded: false,
    });

    expect(res.report).toContain(LEAKS_NOT_RECORDED);
    expect(res.report).toContain("| Memory Leaks | not recorded | — |");

    const file = await readReportFile(res.reportFile);
    expect(file).toContain(LEAKS_NOT_RECORDED);
    expect(file).toContain("| Memory Leaks | not recorded | — |");
  });

  it("leaves reports without the flag (Android) unchanged", async () => {
    const payload: ProfilerPayload = {
      metadata: { traceFile: null, platform: "Android", timestamp: "2026-10-30T00:00:00Z" },
      bottlenecks: [],
    };
    const res = await renderNativeProfilerReport({ payload, traceFile: null });

    expect(res.report).toContain("All clear — no CPU hotspots, UI hangs, or memory issues");
    expect(res.report).not.toContain(LEAKS_NOT_RECORDED);
  });

  it("leak_stacks says leaks were not checked instead of none detected", () => {
    const out = renderLeakStacksIos([], undefined, 10, null, false);
    expect(out).toContain(LEAKS_NOT_RECORDED);
    expect(out).not.toContain("No memory leaks detected");

    expect(renderLeakStacksIos([], undefined, 10, null, true)).toContain(
      "No memory leaks detected"
    );
  });

  it("leak_stacks through the tool reads the flag analyze stored", async () => {
    const notRecorded = await buildIosSession(null);
    await analyzeNativeProfilerIos(notRecorded);
    const out = await leakStacks(notRecorded);
    expect(out).toContain(LEAKS_NOT_RECORDED);
    expect(out).not.toContain("No memory leaks detected");

    const recorded = await buildIosSession(await writeEmptyLeaksTable("finished"));
    await analyzeNativeProfilerIos(recorded);
    expect(await leakStacks(recorded)).toContain("No memory leaks detected");
  });

  it.each([
    ["no leaks export", null],
    ["a leaks export with no Leaks table", "<trace-query-result></trace-query-result>"],
  ])("profiler-load of a session with %s says leaks were not recorded", async (_, leaksXml) => {
    await writeSavedIosSession(SESSION_ID);
    if (leaksXml) {
      await fs.writeFile(path.join(dir, `native-profiler-${SESSION_ID}_raw_leaks.xml`), leaksXml);
    }
    const api = await freshIosSession();
    const out = await loadNative(api);

    expect(out).toContain("- Memory leaks: not recorded");
    expect(api.parsedData?.leaksRecorded).toBe(false);
    expect(await leakStacks(api)).toContain(LEAKS_NOT_RECORDED);
  });

  it("profiler-load of a session with a finished leak check keeps the leak count", async () => {
    await writeSavedIosSession(SESSION_ID);
    await writeEmptyLeaksTable("finished");
    const api = await freshIosSession();
    const out = await loadNative(api);

    expect(out).toContain("- Memory leaks: 0");
    expect(api.parsedData?.leaksRecorded).toBe(true);
    expect(await leakStacks(api)).toContain("No memory leaks detected");
  });

  it("the combined report says leaks were not recorded instead of 0 leaks", async () => {
    await cacheReactSession(DEVICE);

    const api = await buildIosSession(null);
    api.parsedData = {
      cpuSamples: [],
      uiHangs: [hang],
      cpuHotspots: [],
      memoryLeaks: [],
      hangsRecorded: true,
      leaksRecorded: false,
      hangsCanBeLeakChecks: false,
      mallocStackLogging: null,
      wallClockStartMs: 1_000_000,
    };
    const out = (await profilerCombinedReportTool.execute({ nativeSession: api } as never, {
      port: PORT,
      device_id: DEVICE,
    })) as string;

    expect(out).toContain("**Native Profiler:** 1 hangs, leaks not recorded");
    expect(out).not.toContain("0 leaks");
    expect(out).toContain("likely pure native work");

    api.parsedData.hangsCanBeLeakChecks = true;
    const withLeakChecks = await profilerCombinedReportTool.execute(
      { nativeSession: api } as never,
      { port: PORT, device_id: DEVICE }
    );
    expect(withLeakChecks).toContain(LEAK_CHECK_HANG_NOTE);
    expect(withLeakChecks).toContain("likely native work or a leak check's pause");
  });
});

describe("Android reports no leak data", () => {
  it("the combined report says leaks were not recorded instead of 0 leaks", async () => {
    await cacheReactSession(ANDROID_DEVICE);
    vi.mocked(loadAndroidCombinedData).mockResolvedValue({
      uiHangs: [{ ...hang, platform: "android", hangType: "jank" }],
    });

    const device = { id: ANDROID_DEVICE, platform: "android" as const, kind: "emulator" as const };
    const { api } = await nativeProfilerSessionBlueprint.factory({}, device, { device });
    const pftrace = path.join(dir, "native-profiler-android.pftrace");
    api.traceFile = pftrace;
    api.exportedFiles = { pftrace };
    api.appProcess = "com.example.app";
    api.wallClockStartMs = 1_000_000;

    const out = (await profilerCombinedReportTool.execute({ nativeSession: api } as never, {
      port: PORT,
      device_id: ANDROID_DEVICE,
    })) as string;

    expect(out).toContain("**Native Profiler:** 1 hangs, leaks not recorded");
    expect(out).not.toContain("0 leaks");
  });
});

describe("iOS reports when no UI hang data was recorded", () => {
  function hangStacks(api: NativeProfilerSessionApi): Promise<string> {
    return profilerStackQueryTool.execute({ session: api } as never, {
      device_id: DEVICE,
      mode: "hang_stacks",
      hang_index: 0,
      top_n: 15,
    });
  }

  it.each(["missing file", "unreadable file", "missing table", "empty table"] as const)(
    "reports hang availability after load and analyze (%s)",
    async (scenario) => {
      await writeSavedIosSession(SESSION_ID);
      const hangsPath = path.join(dir, `native-profiler-${SESSION_ID}_raw_hangs.xml`);
      if (scenario === "missing table") {
        await fs.writeFile(hangsPath, "<trace-query-result></trace-query-result>");
      } else if (scenario !== "empty table") {
        await fs.unlink(hangsPath);
        // Reading a directory as a file fails even when the test runs as root.
        if (scenario === "unreadable file") await fs.mkdir(hangsPath);
      }

      const api = await freshIosSession();
      const recorded = scenario === "empty table";
      const queryResult = recorded ? "There are 0 hangs" : "No UI hang data was recorded";
      expect(await loadNative(api)).toContain(`UI hangs: ${recorded ? "0" : "not recorded"}`);
      expect(await hangStacks(api)).toContain(queryResult);

      const analysis = await analyzeNativeProfilerIos(api);
      expect(Boolean(analysis.exportErrors.hangs)).toBe(!recorded);
      expect(await hangStacks(api)).toContain(queryResult);
    }
  );

  it("marks thread hotspots when no hang data is available", async () => {
    await writeSavedIosSession(SESSION_ID);
    await fs.unlink(path.join(dir, `native-profiler-${SESSION_ID}_raw_hangs.xml`));
    const api = await freshIosSession();
    await loadNative(api);
    const parsedData = api.parsedData!;
    parsedData.cpuSamples.push({
      timestampNs: 0,
      weightNs: 1_000_000,
      threadFmt: "Main Thread",
      stack: [],
    });
    parsedData.cpuHotspots.push({
      type: "cpu_hotspot",
      platform: "ios",
      dominantFunction: "example",
      totalWeightMs: 1,
      weightPercentage: 100,
      sampleCount: 1,
      thread: "Main Thread",
      severity: "RED",
      topCallChain: [],
      topCallChains: [],
      duringHang: false,
      timeRangeMs: { first: 0, last: 1 },
      burstWindows: [],
    });
    const breakdown = await profilerStackQueryTool.execute({ session: api } as never, {
      device_id: DEVICE,
      mode: "thread_breakdown",
      thread: "Main",
      top_n: 15,
    });
    expect(breakdown).toContain("| `example` | 1 | 100% | Not recorded |");
  });

  it("reports missing hangs in the combined report after analyzing a capture", async () => {
    await cacheReactSession(DEVICE);
    const api = await buildIosSession(null);
    api.exportedFiles!.hangs = null;
    api.wallClockStartMs = 1_000_000;
    await analyzeNativeProfilerIos(api);

    expect(await hangStacks(api)).toContain("No UI hang data was recorded");
    const out = await profilerCombinedReportTool.execute({ nativeSession: api } as never, {
      port: PORT,
      device_id: DEVICE,
    });
    expect(out).toContain("**Native Profiler:** hangs not recorded, leaks not recorded");
  });
});
