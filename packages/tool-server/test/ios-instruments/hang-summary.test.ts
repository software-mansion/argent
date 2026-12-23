import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderHangStacksIos } from "../../src/tools/profiler/query/profiler-stack-query";
import { correlateHangsWithCpu } from "../../src/utils/ios-profiler/pipeline/01-correlate";
import { renderNativeProfilerReport } from "../../src/utils/ios-profiler/render";
import type {
  CpuHotspot,
  CpuSample,
  RawHang,
  StackFrame,
  UiHang,
} from "../../src/utils/ios-profiler/types";

const MS = 1_000_000;
const MAIN = "Main Thread 0x7f11ae9 (HangLab, pid: 94531)";
const WORKER = "HangLab 0x7f15dd8 (HangLab, pid: 94531)";

const app = (name: string): StackFrame => ({ name, isSystemLibrary: false });
const argent = (name: string): StackFrame => ({ name, isSystemLibrary: false, tooling: "argent" });
const PRIMES = [app("ReportBuilder.countPrimesNaively()"), app("ViewController.runRound()")];
const DECODE = [app("ThumbnailDecoder.decodeAll()")];

function samples(count: number, startMs: number, stack: StackFrame[], thread: string): CpuSample[] {
  return Array.from({ length: count }, (_, i) => ({
    timestampNs: (startMs + i) * MS,
    threadFmt: thread,
    weightNs: MS,
    stack,
  }));
}

function rawHang(startMs: number, durationMs: number): RawHang {
  return {
    startNs: startMs * MS,
    durationNs: durationMs * MS,
    hangType: durationMs >= 2_000 ? "Severe Hang" : "Hang",
    threadFmt: "Main Thread (0x7f11ae9) (HangLab, pid: 94531)",
  };
}

describe("hangs in the native-profiler-analyze summary", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "argent-hang-summary-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function render(bottlenecks: (UiHang | CpuHotspot)[]) {
    const traceFile = join(dir, "native-profiler-x.trace");
    const { report, reportFile } = await renderNativeProfilerReport({
      payload: {
        metadata: { traceFile, platform: "iOS", timestamp: "2026-12-22T00:00:00Z" },
        bottlenecks,
      },
      traceFile,
    });
    return { summary: report, file: await readFile(reportFile!, "utf8") };
  }

  const closingNote = (summary: string) => summary.split("\n").at(-1)!;

  it("names the main thread's function when a background thread was busier", async () => {
    const { uiHangs } = correlateHangsWithCpu(
      [rawHang(3_000, 935)],
      [...samples(700, 3_010, PRIMES, MAIN), ...samples(900, 3_010, DECODE, WORKER)]
    );
    const { summary, file } = await render(uiHangs);
    for (const report of [summary, file]) {
      expect(report).toContain("Likely caused by: `ReportBuilder.countPrimesNaively()`.");
      expect(report).not.toContain("Likely caused by: `ThumbnailDecoder.decodeAll()`");
    }
  });

  it("names no cause when only background threads have samples in the hang", async () => {
    const { uiHangs } = correlateHangsWithCpu(
      [rawHang(3_000, 935)],
      [...samples(20, 1_000, PRIMES, MAIN), ...samples(900, 3_010, DECODE, WORKER)]
    );
    const { summary } = await render(uiHangs);
    expect(summary).not.toContain("Likely caused by");
    expect(summary).toContain("No CPU samples of the main thread were found in this hang");
  });

  it("numbers hangs by hang_index and suggests the longest one", async () => {
    const { uiHangs } = correlateHangsWithCpu(
      [rawHang(3_000, 935), rawHang(6_000, 2_007), rawHang(9_000, 910)],
      []
    );
    const { summary, file } = await render(uiHangs);
    for (const report of [summary, file]) {
      expect(report).toContain("| hang_index | Type | Start | Duration | Severity |");
      expect(report).toContain("| 1 | Severe Hang | 00:06.000 | 2007ms | 🔴 |");
      expect(report).toContain("mode=`hang_stacks` hang_index=1:");
    }
    expect(renderHangStacksIos([], uiHangs, 1, 5)).toContain(
      "## Hang #1 — Severe Hang (2007ms at 00:06.000)"
    );
  });

  it("says what only the report file has", async () => {
    const { uiHangs } = correlateHangsWithCpu(
      [rawHang(3_000, 935)],
      [...samples(700, 3_010, PRIMES, MAIN), ...samples(90, 3_010, [argent("MacAXCopy")], WORKER)]
    );
    const hotspot: CpuHotspot = {
      type: "cpu_hotspot",
      platform: "ios",
      dominantFunction: "ReportBuilder.countPrimesNaively()",
      totalWeightMs: 700,
      weightPercentage: 80,
      sampleCount: 700,
      thread: "Main Thread",
      severity: "RED",
      topCallChain: [],
      topCallChains: [],
      duringHang: true,
      timeRangeMs: { first: 3_010, last: 3_710 },
      burstWindows: [],
    };
    const { summary, file } = await render([hotspot, ...uiHangs]);
    expect(file).toContain("**Active range:** 3.0s → 3.7s");
    expect(file).toContain("MacAXCopy (argent's own library)");
    expect(summary).not.toContain("Active range");
    expect(summary).not.toContain("argent's own library");

    const note = closingNote(summary);
    expect(note).toContain("active times");
    expect(note).toContain("Argent or Instruments");
    expect(note).toContain(
      "If `reportFile` is null, its download failed: use `profiler-stack-query`"
    );

    expect(closingNote((await render([hotspot])).summary)).not.toContain("hang");
  });

  it("labels Argent and Instruments functions among the hang_stacks suspects", () => {
    const { uiHangs } = correlateHangsWithCpu(
      [rawHang(3_000, 935)],
      [...samples(700, 3_010, PRIMES, MAIN), ...samples(90, 3_010, [argent("MacAXCopy")], WORKER)]
    );
    const stacks = renderHangStacksIos([], uiHangs, 0, 5);
    expect(stacks).toContain("1. `ReportBuilder.countPrimesNaively()`\n");
    expect(stacks).toContain("2. `MacAXCopy` (argent's own library)\n");
  });
});
