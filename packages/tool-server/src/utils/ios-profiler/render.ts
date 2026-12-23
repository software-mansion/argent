import { promises as fs } from "fs";
import * as path from "path";
import bytesUtil from "bytes";
import type { TraceProcessorUnavailableError } from "@argent/native-devtools-android";
import { demangleSymbol } from "../profiler-shared/demangle";
import { escapeMarkdownTableCell } from "../profiler-shared/format";
import type {
  ProfilerPayload,
  Bottleneck,
  CpuHotspot,
  UiHang,
  MemoryLeak,
  MemoryRssGrowth,
  NativeProfilerAnalyzeResult,
} from "./types";
import { summarizeHangBlocking } from "../profiler-shared/native-frame-class";

const FILE_DETAIL: InlineCap = { hotspotLimit: Infinity, hangLimit: Infinity };
const SUMMARY_DETAIL: InlineCap = { hotspotLimit: 0, hangLimit: 0 };
const NO_FILE_INLINE_DETAIL: InlineCap = { hotspotLimit: 5, hangLimit: 3 };

/** A function of a hang as the report shows it, marked when a tool's library holds it. */
function hangFunctionName(hang: UiHang, fn: string): string {
  const label = hang.toolingLabels?.[fn];
  return label ? `${demangleSymbol(fn)} (${label})` : demangleSymbol(fn);
}

/**
 * Said of a hang whose main thread ran for less than 10% of it (`hangThreadRanMs`) when
 * a function of argent's or Instruments' library ran in it: the tool's work ran while
 * the main thread waited, so the report must not name it as the cause. Empty otherwise.
 */
function waitedToolHangNote(hang: UiHang): string {
  if (hang.hangThreadRanMs === undefined || !hang.toolingLabels) return "";
  return (
    `The main thread ran for only ${hang.hangThreadRanMs} ms of this hang, so it very ` +
    `possibly waited, for example in a sleep, for a lock, for I/O or for another thread.`
  );
}

export function longestHangIndex(hangs: UiHang[]): number {
  const longestMs = Math.max(...hangs.map((hang) => hang.durationMs));
  return hangs.findIndex((hang) => hang.durationMs === longestMs);
}

function fileOnlyDetail({ bottlenecks }: ProfilerPayload): string {
  const hangs = bottlenecks.filter((b): b is UiHang => b.type === "ui_hang");
  const details: string[] = [];
  if (bottlenecks.some((b) => b.type === "cpu_hotspot")) {
    details.push("the call chains and active times of each hotspot");
  }
  if (hangs.length > 0) details.push("the call chains and details of each hang");
  if (hangs.some((hang) => hang.toolingLabels)) {
    details.push("which hang functions belong to Argent or Instruments");
  }
  return new Intl.ListFormat("en").format(details);
}

function likelyCauseNote(hang: UiHang): string {
  if (hang.hangThreadFunction) {
    return ` Likely caused by: \`${hangFunctionName(hang, hang.hangThreadFunction)}\`.`;
  }
  return hang.suspectedFunctions.length > 0
    ? " No CPU samples of the main thread were found in this hang, so its cause is not known."
    : "";
}

/**
 * Follows a hang's recorded duration when macOS held the app suspended during the
 * hang: the suspended part, and the range of the app's own hang (app-suspensions.ts).
 * Empty otherwise.
 */
export function hangSuspendedNote(hang: UiHang): string {
  if (hang.suspendedMs === undefined || !(hang.suspendedMs > 0)) return "";
  const ownMs = Math.max(0, hang.durationMs - hang.suspendedMs);
  return (
    `, ${hang.suspendedMs}ms of it while the app was suspended ` +
    `(the app's own hang: ${ownMs} to ${hang.durationMs}ms)`
  );
}

/**
 * Said where an iOS capture with no Leaks table would otherwise read as "0 leaks":
 * the analyze report (with a warning not to report the app as leak-free) and
 * leak_stacks. The combined report and profiler-load print their own shorter
 * "not recorded" instead. It states the outcome, not the cause (a template without
 * the Leaks instrument, or a failed leaks export), so it stays true whichever
 * capture produced the trace.
 */
export const LEAKS_NOT_RECORDED = "No leak data was recorded, so memory leaks were not checked.";

interface RenderInput {
  payload: ProfilerPayload;
  traceFile: string | null;
  exportErrors?: Record<string, string>;
  /** Markdown warning shown in the header when the trace is stale. */
  freshnessNote?: string;
  /**
   * Markdown warning about the CPU data itself (e.g. samples with no call
   * stacks). Kept out of exportErrors because nothing errored and the
   * all-clear banner counts exportErrors entries as failed queries.
   */
  cpuDiagnostic?: string;
  /**
   * Whether the capture cold-launched the app with MallocStackLogging=1
   * (native-profiler-start's malloc_stack_logging flag). Null/undefined when
   * unknown — a session restored from disk has no capture-mode sidecar — in
   * which case the unattributed-leaks note infers it from the attributed-leak
   * count.
   */
  mallocStackLogging?: boolean | null;
  /**
   * iOS: false when the trace had no leaks export, so the report must not read as
   * leak-free. Undefined (Android) leaves the report unchanged.
   */
  leaksRecorded?: boolean;
  /**
   * Mac apps: true when a note in freshnessNote says that the trace can miss
   * findings (the app ended during the recording, or no leak check finished), so
   * a report with no finding must not read as all clear.
   */
  mayMissFindings?: boolean;
}

interface InlineCap {
  hotspotLimit: number;
  hangLimit: number;
}

/**
 * Renders both iOS and Android payloads despite the ios-profiler/ home,
 * branching on `b.platform`/`b.type` for Android-only rows (jank reason,
 * state breakdown, RSS growth).
 */
export async function renderNativeProfilerReport(
  input: RenderInput
): Promise<NativeProfilerAnalyzeResult> {
  const {
    payload,
    traceFile,
    freshnessNote,
    cpuDiagnostic,
    mallocStackLogging,
    leaksRecorded,
    mayMissFindings,
  } = input;
  const exportErrors = input.exportErrors ?? {};
  const bottlenecksTotal = payload.bottlenecks.length;
  const status: "ok" | "analysis_failed" =
    Object.keys(exportErrors).length > 0 ? "analysis_failed" : "ok";

  const cpuHotspotsCount = payload.bottlenecks.filter((b) => b.type === "cpu_hotspot").length;
  const uiHangsCount = payload.bottlenecks.filter((b) => b.type === "ui_hang").length;

  const renderWithDetail = (detail: InlineCap) =>
    bottlenecksTotal === 0
      ? renderAllClear(
          payload,
          exportErrors,
          freshnessNote,
          cpuDiagnostic,
          leaksRecorded,
          mayMissFindings
        )
      : renderFullReport(
          payload,
          exportErrors,
          detail,
          freshnessNote,
          mallocStackLogging,
          cpuDiagnostic,
          leaksRecorded
        );

  const fullReport = renderWithDetail(FILE_DETAIL);
  const reportFile = traceFile ? deriveReportPath(traceFile) : null;
  const wroteFile = reportFile ? await writeReport(reportFile, fullReport) : false;

  if (!wroteFile || bottlenecksTotal === 0) {
    return {
      report: wroteFile ? fullReport : renderWithDetail(NO_FILE_INLINE_DETAIL),
      reportFile: wroteFile ? reportFile : null,
      bottlenecksTotal,
      status,
      exportErrors,
    };
  }

  // Name only the categories actually shown — "top 0 hangs" reads as a report
  // artifact. Both can be 0 at once (an RSS-growth-only trace still has
  // bottlenecks), hence the fallback.
  const shownParts = [
    ...(cpuHotspotsCount > 0 ? [`top ${cpuHotspotsCount} CPU hotspots`] : []),
    ...(uiHangsCount > 0 ? [`top ${uiHangsCount} hangs`] : []),
  ];
  const shownSummary =
    shownParts.length > 0 ? `showing ${shownParts.join(" and ")} inline` : `summary inline`;
  const summary = renderWithDetail(SUMMARY_DETAIL);
  // Point at the result field, not the host path: `reportFile` is registered
  // as an artifact the client materializes locally, so the server path would
  // dangle when the tool-server runs remotely.
  const detailNote =
    summary === fullReport
      ? ""
      : ` Use the Read tool on the \`reportFile\` path in this result for ${fileOnlyDetail(payload)}. ` +
        "If `reportFile` is null, its download failed: use `profiler-stack-query` instead.";
  const report =
    summary +
    `\n\n> Full report saved: ${bottlenecksTotal} bottleneck(s) total, ${shownSummary}.${detailNote}`;

  return {
    report,
    reportFile,
    bottlenecksTotal,
    status,
    exportErrors,
  };
}

/**
 * Shown when Android analysis cannot run because the bundled Perfetto
 * trace-processor WASM failed to load. A *top-level* report body, not a
 * "> Export warnings" line, so the recovery steps are front and centre. The
 * caller pairs it with an empty `exportErrors` and `status: "analysis_failed"`.
 */
export function renderTraceProcessorUnavailable(err: TraceProcessorUnavailableError): string {
  const lines = [
    `# Android Perfetto Analysis — Cannot Run`,
    ``,
    `> ⚠️ **The bundled Perfetto trace-processor WASM engine needed to analyze ` +
      `Android traces failed to load on this machine.**`,
    ``,
    err.message,
    ``,
    `---`,
    ``,
    `## How to fix`,
    ``,
    `The engine ships as a single \`trace_processor.wasm\` bundled inside Argent — ` +
      `there's nothing to download. A load failure almost always means the bundled ` +
      `file is missing or corrupt, so reinstall Argent:`,
    ``,
    "```bash",
    `npm install -g @swmansion/argent`,
    "```",
    ``,
    `**Air-gapped, or want to pin a known-good engine?** Point Argent at a ` +
      `\`trace_processor.wasm\` you stage yourself:`,
    ``,
    "```bash",
    `export ARGENT_TRACE_PROCESSOR_WASM=/absolute/path/to/trace_processor.wasm`,
    "```",
    ``,
    `Then re-run \`native-profiler-analyze\`.`,
  ];
  return lines.join("\n");
}

function reportTitle(payload: ProfilerPayload): string {
  const platform = payload.metadata.platform.toLowerCase();
  if (platform === "android") return "Android Perfetto Analysis";
  return platform === "macos" ? "macOS Instruments Analysis" : "iOS Instruments Analysis";
}

function renderAllClear(
  payload: ProfilerPayload,
  exportErrors?: Record<string, string>,
  freshnessNote?: string,
  cpuDiagnostic?: string,
  leaksRecorded?: boolean,
  mayMissFindings?: boolean
): string {
  const traceName = payload.metadata.traceFile
    ? `\`${path.basename(payload.metadata.traceFile)}\``
    : "unknown";
  const lines = [
    `# ${reportTitle(payload)}`,
    ``,
    `**Trace:** ${traceName}  |  **Platform:** ${payload.metadata.platform}  |  **Analyzed:** ${payload.metadata.timestamp}`,
    ``,
  ];

  if (freshnessNote) lines.push(freshnessNote, ``);
  if (cpuDiagnostic) lines.push(`> ⚠️ **CPU sampling:** ${cpuDiagnostic}`, ``);
  if (leaksRecorded === false) lines.push(renderLeaksNotRecordedNote(), ``);

  const errorLines = renderExportErrors(exportErrors);
  if (errorLines.length > 0) {
    lines.push(...errorLines, ``);
  }

  lines.push(`---`, ``);

  const failedCount = exportErrors ? Object.keys(exportErrors).length : 0;
  if (failedCount > 0) {
    // Zero bottlenecks + a failed exporter is NOT "all clear" — the analysis
    // itself could not run.
    lines.push(
      `⚠️ **Analysis failed** — ${failedCount} of 3 ${
        failedCount === 1 ? "query" : "queries"
      } errored. See the **Export warnings** block above. No findings could be produced from this trace.`
    );
  } else {
    lines.push(
      leaksRecorded === false
        ? `No CPU hotspots or UI hangs detected. Memory leaks were not checked (see above).`
        : mayMissFindings
          ? `No CPU hotspots, UI hangs, or memory issues detected, but this trace can miss them (see above).`
          : `All clear — no CPU hotspots, UI hangs, or memory issues detected.`,
      ``,
      `Consider re-profiling under heavier load or longer duration to catch issues that don't appear in short sessions.`
    );
  }
  return lines.join("\n");
}

function hasHiddenDetail(limit: number, count: number): boolean {
  return limit > 0 && count > limit;
}

function gcOverlapNote(hang: UiHang): string {
  return hang.gcOverlapMs && hang.gcOverlapMs > 0 ? `+${Math.round(hang.gcOverlapMs)}ms in GC` : "";
}

function renderFullReport(
  payload: ProfilerPayload,
  exportErrors?: Record<string, string>,
  cap: InlineCap = { hotspotLimit: Infinity, hangLimit: Infinity },
  freshnessNote?: string,
  mallocStackLogging?: boolean | null,
  cpuDiagnostic?: string,
  leaksRecorded?: boolean
): string {
  const traceName = payload.metadata.traceFile
    ? `\`${path.basename(payload.metadata.traceFile)}\``
    : "unknown";

  const cpuHotspots = payload.bottlenecks.filter((b): b is CpuHotspot => b.type === "cpu_hotspot");
  const uiHangs = payload.bottlenecks.filter((b): b is UiHang => b.type === "ui_hang");
  const memoryLeaks = payload.bottlenecks.filter((b): b is MemoryLeak => b.type === "memory_leak");
  const rssGrowths = payload.bottlenecks.filter(
    (b): b is MemoryRssGrowth => b.type === "memory_rss_growth"
  );

  const lines: string[] = [
    `# ${reportTitle(payload)}`,
    ``,
    `**Trace:** ${traceName}  |  **Platform:** ${payload.metadata.platform}  |  **Analyzed:** ${payload.metadata.timestamp}`,
    ``,
  ];

  if (freshnessNote) lines.push(freshnessNote, ``);
  if (cpuDiagnostic) lines.push(`> ⚠️ **CPU sampling:** ${cpuDiagnostic}`, ``);
  if (leaksRecorded === false) lines.push(renderLeaksNotRecordedNote(), ``);

  const errorLines = renderExportErrors(exportErrors);
  if (errorLines.length > 0) {
    lines.push(...errorLines, ``);
  }

  lines.push(`---`, ``, `## Summary`, ``, `| Category | Count | Severity |`, `|---|---|---|`);

  if (cpuHotspots.length > 0) {
    lines.push(`| CPU Hotspots | ${cpuHotspots.length} | ${severitySummary(cpuHotspots)} |`);
  }
  if (uiHangs.length > 0) {
    lines.push(`| UI Hangs | ${uiHangs.length} | ${severitySummary(uiHangs)} |`);
  }
  if (memoryLeaks.length > 0) {
    lines.push(`| Memory Leaks | ${memoryLeaks.length} | ${severitySummary(memoryLeaks)} |`);
  } else if (leaksRecorded === false) {
    lines.push(`| Memory Leaks | not recorded | — |`);
  }
  if (rssGrowths.length > 0) {
    lines.push(
      `| RSS Growth (weak signal) | ${rssGrowths.length} | ${severitySummary(rssGrowths)} |`
    );
  }

  if (cpuHotspots.length > 0) {
    lines.push(``, `---`, ``, `## CPU Hotspots`, ``);
    lines.push(
      `| # | Function | Thread | Weight (ms) | Weight % | Samples | During Hang? | Severity |`,
      `|---|---|---|---|---|---|---|---|`
    );
    cpuHotspots.forEach((b, i) => {
      const hangFlag = b.duringHang ? "Yes" : "—";
      lines.push(
        `| ${i + 1} | \`${escapeMarkdownTableCell(demangleSymbol(b.dominantFunction))}\` | ${escapeMarkdownTableCell(b.thread)} | ${b.totalWeightMs} | ${b.weightPercentage}% | ${b.sampleCount} | ${hangFlag} | ${severityEmoji(b.severity)} |`
      );
    });

    const systemFrameCount = cpuHotspots.filter((b) => b.frameClass === "system").length;
    if (systemFrameCount > 0) {
      lines.push(
        ``,
        `> **Note:** ${systemFrameCount} of these ${systemFrameCount === 1 ? "hotspots is an emulator/kernel frame" : "hotspots are emulator/kernel frames"} ` +
          `(e.g. \`goldfish_*\`, \`do_syscall_64\`, \`gup_*\`) — the QEMU GPU-transport pipe and Linux syscall paths, ` +
          `not app code. They dominate RenderThread on the emulator and do not appear on physical devices. ` +
          `Re-profile on a real device for representative app CPU numbers.`
      );
    }

    const hotspotDetailSlice = isFinite(cap.hotspotLimit)
      ? cpuHotspots.slice(0, cap.hotspotLimit)
      : cpuHotspots;
    for (const b of hotspotDetailSlice) {
      lines.push(``);
      lines.push(`### \`${demangleSymbol(b.dominantFunction)}\` (${b.thread})`);
      lines.push(``);

      if (b.topCallChains && b.topCallChains.length > 0) {
        lines.push(`**Call chains:**`);
        for (const { chain, count } of b.topCallChains) {
          lines.push(`- (${count}×) \`${chain.map(demangleSymbol).join(" > ")}\``);
        }
        lines.push(``);
      } else if (b.topCallChain.length > 0) {
        lines.push(`**Call chain:** \`${b.topCallChain.map(demangleSymbol).join(" > ")}\``);
        lines.push(``);
      }

      if (b.burstWindows && b.burstWindows.length > 1) {
        lines.push(`**Activity bursts:** ${b.burstWindows.length} clusters`);
        for (const burst of b.burstWindows) {
          const startSec = (burst.startMs / 1000).toFixed(1);
          const endSec = (burst.endMs / 1000).toFixed(1);
          lines.push(`- ${startSec}s → ${endSec}s (${burst.sampleCount} samples)`);
        }
        lines.push(``);
      } else if (b.timeRangeMs) {
        const startSec = (b.timeRangeMs.first / 1000).toFixed(1);
        const endSec = (b.timeRangeMs.last / 1000).toFixed(1);
        lines.push(`**Active range:** ${startSec}s → ${endSec}s`);
        lines.push(``);
      }
    }
    if (hasHiddenDetail(cap.hotspotLimit, cpuHotspots.length)) {
      lines.push(
        `> ... and ${cpuHotspots.length - cap.hotspotLimit} more hotspot(s). See full report for details.`,
        ``
      );
    }
  }

  if (uiHangs.length > 0) {
    lines.push(``, `---`, ``, `## UI Hangs`, ``);
    const hangDuration = (hang: UiHang, i: number) => {
      const gcNote = i < cap.hangLimit ? "" : gcOverlapNote(hang);
      return `${hang.durationMs}ms${hangSuspendedNote(hang)}${gcNote ? `, ${gcNote}` : ""}`;
    };
    const headerHasJank = uiHangs.some((h) => h.jankReason);
    if (headerHasJank) {
      lines.push(
        `| hang_index | Type | Reason | Start | Duration | Severity |`,
        `|---|---|---|---|---|---|`
      );
      uiHangs.forEach((b, i) => {
        lines.push(
          `| ${i} | ${b.hangType} | ${b.jankReason ?? "—"} | ${b.startTimeFormatted} | ${hangDuration(b, i)} | ${severityEmoji(b.severity)} |`
        );
      });
    } else {
      lines.push(`| hang_index | Type | Start | Duration | Severity |`, `|---|---|---|---|---|`);
      uiHangs.forEach((b, i) => {
        lines.push(
          `| ${i} | ${b.hangType} | ${b.startTimeFormatted} | ${hangDuration(b, i)} | ${severityEmoji(b.severity)} |`
        );
      });
    }

    const hangDetailSlice = isFinite(cap.hangLimit) ? uiHangs.slice(0, cap.hangLimit) : uiHangs;
    for (const hang of hangDetailSlice) {
      const waitedNote = waitedToolHangNote(hang);
      const gcNote = gcOverlapNote(hang);
      const header =
        `**${hang.hangType} at ${hang.startTimeFormatted} (${hang.durationMs}ms${hangSuspendedNote(hang)})**` +
        (hang.jankReason ? ` — reason: \`${hang.jankReason}\`` : "") +
        (gcNote ? ` — ${gcNote}` : "");

      if (hang.platform === "android" && hang.stateBreakdown && hang.stateBreakdown.length > 0) {
        lines.push(``);
        lines.push(`${header} — main-thread state breakdown:`);
        lines.push(``, `| State | Blocked on | Duration |`, `|---|---|---|`);
        for (const entry of hang.stateBreakdown) {
          lines.push(
            `| ${entry.state} | ${entry.blockedFunction ? `\`${entry.blockedFunction}\`` : "—"} | ${entry.durationMs}ms |`
          );
        }
        if (hang.appCallChains.length > 0) {
          lines.push(``);
          lines.push(`App call chains during this hang:`);
          hang.appCallChains.forEach((entry, i) => {
            lines.push(
              `${i + 1}. \`${entry.chain.map((fn) => hangFunctionName(hang, fn)).join(" > ")}\` (${entry.sampleCount} samples)`
            );
          });
        }
      } else if (hang.appCallChains.length > 0) {
        lines.push(``);
        lines.push(`${header} — app call chains during this hang:`);
        hang.appCallChains.forEach((entry, i) => {
          lines.push(
            `${i + 1}. \`${entry.chain.map((fn) => hangFunctionName(hang, fn)).join(" > ")}\` (${entry.sampleCount} samples)`
          );
        });
        if (waitedNote) lines.push(``, waitedNote);
      } else if (hang.suspectedFunctions.length > 0) {
        lines.push(``);
        lines.push(`${header} — during this hang, the most active functions were:`);
        for (const fn of hang.suspectedFunctions) {
          lines.push(`- \`${hangFunctionName(hang, fn)}\``);
        }
        if (waitedNote) lines.push(``, waitedNote);
      } else {
        lines.push(``);
        lines.push(header);
      }
    }
    if (hasHiddenDetail(cap.hangLimit, uiHangs.length)) {
      lines.push(
        ``,
        `> ... and ${uiHangs.length - cap.hangLimit} more hang(s). See full report for details.`
      );
    }
  }

  // Attributed leaks (a resolved responsible frame) are shown in full;
  // unattributed ones collapse into one low-confidence line so the noise can't
  // masquerade as a wall of RED findings. See isLeakAttributed in
  // pipeline/01-correlate.ts.
  if (memoryLeaks.length > 0) {
    const attributedLeaks = memoryLeaks.filter((b) => b.attributed);
    const unattributedLeaks = memoryLeaks.filter((b) => !b.attributed);

    lines.push(``, `---`, ``, `## Memory Leaks`, ``);

    if (attributedLeaks.length > 0) {
      lines.push(
        `| # | Object Type | Count | Total Size | Responsible Frame | Library | Severity |`,
        `|---|---|---|---|---|---|---|`
      );
      attributedLeaks.forEach((b, i) => {
        lines.push(
          `| ${i + 1} | \`${escapeMarkdownTableCell(b.objectType)}\` | ${b.count} | ${formatBytes(b.totalSizeBytes)} | \`${escapeMarkdownTableCell(demangleSymbol(b.responsibleFrame))}\` | ${escapeMarkdownTableCell(b.responsibleLibrary) || "—"} | ${severityEmoji(b.severity)} |`
        );
      });
    } else {
      lines.push(`_No attributed leaks — nothing with a resolved responsible frame._`);
    }

    if (unattributedLeaks.length > 0) {
      lines.push(
        ``,
        renderUnattributedLeaksNote(
          unattributedLeaks,
          attributedLeaks.length,
          mallocStackLogging,
          payload.metadata.platform.toLowerCase() === "macos"
        )
      );
    }
  }

  if (rssGrowths.length > 0) {
    lines.push(``, `---`, ``, `## RSS Growth — Weak Signal`, ``);
    lines.push(
      `> **Manual confirmation needed.** Resident-set size grew during the recording, ` +
        `but RSS growth is a weak proxy — it can be normal warm-up behaviour (JIT compilation, ` +
        `texture caches). Real Android leak detection lands in a later phase via heap-dump analysis.`,
      ``
    );
    lines.push(`| Start (MB) | Peak (MB) | Growth (MB) | Severity |`, `|---|---|---|---|`);
    for (const g of rssGrowths) {
      lines.push(
        `| ${g.startMb.toFixed(1)} | ${g.peakMb.toFixed(1)} | ${g.growthMb.toFixed(1)} | ${severityEmoji(g.severity)} |`
      );
    }
  }

  lines.push(``, `---`, ``, `## Suggested Improvements`, ``);

  if (cpuHotspots.length > 0) {
    lines.push(`### CPU Hotspots`, ``);
    for (const b of cpuHotspots) {
      const advice =
        b.frameClass === "system"
          ? `Emulator/kernel overhead (GPU-transport pipe or syscall), not app code — it does not appear on a physical device, so it is not directly actionable. Re-profile on a real device to see the app's own CPU cost.`
          : `High CPU in this function — inspect what calls it with \`function_callers\`, then move the heavy work off the main thread or memoize/throttle it.`;
      lines.push(
        `- ${severityEmoji(b.severity)} \`${demangleSymbol(b.dominantFunction)}\` on ${b.thread} (${b.weightPercentage}%): ${advice}`
      );
    }
    lines.push(``);
  }

  if (uiHangs.length > 0) {
    lines.push(`### UI Hangs`, ``);
    for (const b of uiHangs) {
      const waitedNote = waitedToolHangNote(b);
      const funcNote = waitedNote ? ` ${waitedNote}` : likelyCauseNote(b);
      const reasonNote = b.jankReason ? ` Reason: \`${b.jankReason}\`.` : "";
      lines.push(
        `- ${severityEmoji(b.severity)} ${b.hangType} at ${b.startTimeFormatted} (${b.durationMs}ms${hangSuspendedNote(b)}): ${hangCoreAdvice(b)}${reasonNote}${funcNote}`
      );
    }
    lines.push(``);
  }

  const attributedLeaks = memoryLeaks.filter((b) => b.attributed);
  if (attributedLeaks.length > 0) {
    lines.push(`### Memory Leaks`, ``);
    for (const b of attributedLeaks) {
      lines.push(
        `- ${severityEmoji(b.severity)} \`${b.objectType}\` x${b.count} (${formatBytes(b.totalSizeBytes)}) via \`${demangleSymbol(b.responsibleFrame)}\`: Check for retain cycles or strong delegate references.`
      );
    }
    lines.push(``);
  }

  lines.push(`---`, ``, `## Next Steps`, ``);
  lines.push(`Ask the user which path to take:`, ``);
  lines.push(
    `1. **Investigate further** — use \`profiler-stack-query\` to drill into specific findings:`
  );
  if (uiHangs.length > 0) {
    lines.push(
      `   - mode=\`hang_stacks\` hang_index=${longestHangIndex(uiHangs)}: main-thread state + any on-CPU stacks for the longest hang`
    );
  }
  if (cpuHotspots.length > 0) {
    // Prefer the top *app* hotspot: on Android the leading hotspot is often a
    // `system` (emulator/kernel) frame the report already flags as not
    // actionable. iOS hotspots have no `frameClass`, so this picks their first.
    const callerHotspot = cpuHotspots.find((b) => b.frameClass !== "system");
    if (callerHotspot) {
      // Keep the RAW (possibly mangled) name: function_callers matches against
      // raw frame names, so a demangled one would find nothing.
      lines.push(
        `   - mode=\`function_callers\` function_name=\`${callerHotspot.dominantFunction}\` — who calls this hot function`
      );
    }
    lines.push(`   - mode=\`thread_breakdown\` — CPU distribution across threads`);
  }
  const topAttributedLeak = memoryLeaks.find((b) => b.attributed);
  if (topAttributedLeak) {
    lines.push(
      `   - mode=\`leak_stacks\` object_type=\`${topAttributedLeak.objectType}\` — detailed leak analysis`
    );
  }
  lines.push(
    `2. **Implement fixes** — apply changes to address the findings above, then re-profile to measure improvement.`
  );
  lines.push(`3. **Done for now** — save the report for reference.`);

  return lines.join("\n");
}

/** Why a leak of a Mac app has no allocation backtrace without malloc stack logging. */
export const MAC_UNATTRIBUTED_LEAKS =
  "On a Mac app without malloc stack logging, only an object allocated after the start of the " +
  "recording has an allocation backtrace. These are most likely older objects or benign system " +
  "allocations, not confirmed app leaks. To attribute them, record again with " +
  "`malloc_stack_logging: true`.";

function renderLeaksNotRecordedNote(): string {
  return `> ⚠️ **Memory leaks:** ${LEAKS_NOT_RECORDED} Do not report the app as leak-free.`;
}

/**
 * The single low-confidence caveat line for unattributed leaks, shared with the
 * combined React × native report so the wording can't diverge.
 *
 * `mallocStackLogging` is the capture mode when known (stamped at stop, frozen
 * into parsedData); null/undefined when unknown. It only disambiguates the
 * zero-attributed case: explicit `true` names the malloc capture that recorded
 * nothing, anything else gets the `--attach` framing.
 *
 * On a Mac app, attributed leaks do not prove malloc stack logging: without it,
 * Instruments still records a backtrace for each object allocated after the start.
 */
export function renderUnattributedLeaksNote(
  unattributedLeaks: MemoryLeak[],
  attributedCount: number,
  mallocStackLogging?: boolean | null,
  macApp = false
): string {
  const objs = unattributedLeaks.reduce((s, b) => s + b.count, 0);
  const bytes = unattributedLeaks.reduce((s, b) => s + b.totalSizeBytes, 0);
  if (macApp && mallocStackLogging !== true) {
    return (
      `> ${severityEmoji("YELLOW")} **${unattributedLeaks.length} unattributed leak group(s)** ` +
      `(${objs} object(s), ${formatBytes(bytes)}): responsible frame \`<Call stack limit reached>\`, no library. ` +
      MAC_UNATTRIBUTED_LEAKS
    );
  }
  // Attribution evidence decides first: a responsible frame exists only if the
  // target ran under malloc stack logging — possible even under `--attach`, if
  // the app was launched with the diagnostic externally — so an explicit
  // `false` must not claim "no malloc-stack history" above an attributed table.
  const hint =
    attributedCount > 0
      ? `Some leaks here were attributed, so malloc stack logging was active — these remaining ` +
        `groups carry no allocation backtrace (freed-region reuse, truncated stack logs, or ` +
        `allocations outside the instrumented malloc zones) and are most likely benign system ` +
        `allocations rather than confirmed app leaks.`
      : mallocStackLogging === true
        ? `This capture ran with malloc stack logging enabled, yet none of these leaks carry an allocation ` +
          `backtrace — the allocator recorded no usable stack for them (freed-region reuse, truncated stack ` +
          `logs, or allocations outside the instrumented malloc zones). Most likely benign system allocations ` +
          `rather than confirmed app leaks; re-running with malloc stack logging again is unlikely to attribute them.`
        : `Argent records via \`xctrace --attach\`, which has no malloc-stack history, so these are most likely ` +
          `benign system allocations rather than confirmed app leaks. For attributed stacks, capture with malloc ` +
          `stack logging enabled at launch.`;
  return (
    `> ${severityEmoji("YELLOW")} **${unattributedLeaks.length} unattributed leak group(s)** ` +
    `(${objs} object(s), ${formatBytes(bytes)}): responsible frame \`<Call stack limit reached>\`, no library. ` +
    hint
  );
}

function renderExportErrors(exportErrors?: Record<string, string>): string[] {
  if (!exportErrors || Object.keys(exportErrors).length === 0) return [];
  const lines: string[] = [`> **Export warnings:**`];
  for (const [key, msg] of Object.entries(exportErrors)) {
    lines.push(`> - **${key}**: ${msg}`);
  }
  return lines;
}

/**
 * The advice must match the Android main-thread state breakdown: "move heavy
 * work off the main thread" is misleading when the thread was asleep waiting on
 * the GPU. iOS hangs carry no breakdown and get the generic line.
 */
function hangCoreAdvice(hang: UiHang): string {
  const blocking = summarizeHangBlocking(hang.stateBreakdown);
  if (!blocking) {
    return "Main thread stalled past the frame budget — move heavy work off the main thread.";
  }
  switch (blocking.kind) {
    case "blocked":
      return (
        `Main thread was off-CPU (state \`${blocking.dominantState}\`) for most of the hang — it was *waiting*, ` +
        `not doing CPU work. Investigate what it is blocked on (GPU/vsync, a lock, binder IPC, or I/O) via ` +
        "`hang_stacks`, rather than moving work off-thread."
      );
    case "runnable":
      return (
        `Main thread was runnable but not scheduled (state \`${blocking.dominantState}\`) for most of the hang — ` +
        `ready to run but starved of CPU. Look for other busy threads or background work contending for cores.`
      );
    case "executing":
      return (
        "Main thread was executing (on-CPU) for most of the hang — genuine main-thread CPU work. " +
        "Move heavy work off the main thread or reduce its cost."
      );
  }
}

function severityEmoji(severity: string): string {
  switch (severity) {
    case "RED":
      return "🔴";
    case "YELLOW":
      return "🟡";
    default:
      return "⚪";
  }
}

function severitySummary(bottlenecks: Bottleneck[]): string {
  const red = bottlenecks.filter((b) => b.severity === "RED").length;
  const yellow = bottlenecks.filter((b) => b.severity === "YELLOW").length;
  const parts: string[] = [];
  if (red > 0) parts.push(`🔴 ${red}`);
  if (yellow > 0) parts.push(`🟡 ${yellow}`);
  return parts.join("  ");
}

// `bytes` picks the unit, so leak totals above 1 GB render as `2.1 GB` rather
// than four digits of MB.
function formatBytes(sizeBytes: number): string {
  return bytesUtil(sizeBytes, { decimalPlaces: 1, unitSeparator: " " }) ?? `${sizeBytes} B`;
}

function deriveReportPath(traceFile: string): string {
  const dir = path.dirname(traceFile);
  const ext = path.extname(traceFile);
  const baseName = path.basename(traceFile, ext);
  return path.join(dir, `${baseName}-report.md`);
}

async function writeReport(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, "utf8");
    return true;
  } catch {
    // non-fatal — report is still returned inline
    return false;
  }
}
