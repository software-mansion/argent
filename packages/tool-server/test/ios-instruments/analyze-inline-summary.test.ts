import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderFunctionCallersIos } from "../../src/tools/profiler/query/profiler-stack-query";
import { renderNativeProfilerReport } from "../../src/utils/ios-profiler/render";
import type {
  CpuHotspot,
  CpuSample,
  MemoryLeak,
  ProfilerPayload,
  UiHang,
} from "../../src/utils/ios-profiler/types";

// Frame names as xctrace exported them from a React Native Release build on an iOS 27
// simulator: full C++ signatures, recursion, and names that stay mangled because LLVM's
// demangler rejects them too.
const CLIP_UIVIEW =
  "-[UIView(ComponentViewProtocol) updateClippedSubviewsWithClipRect:relativeToView:]";
const CLIP_RCT = "-[RCTViewComponentView updateClippedSubviewsWithClipRect:relativeToView:]";
const PERFORM_OPS = "reanimated::ReanimatedModuleProxy::performOperations(bool)";
const YOGA_ROUND =
  "facebook::yoga::roundLayoutResultsToPixelGrid(facebook::yoga::Node*, double, double)";
const YOGA_LAYOUT_IMPL =
  "facebook::yoga::calculateLayoutImpl(facebook::yoga::Node*, float, float, facebook::yoga::Direction, facebook::yoga::SizingMode, facebook::yoga::SizingMode, float, float, bool, facebook::yoga::LayoutPassReason, facebook::yoga::LayoutData&, unsigned int, unsigned int)";
const YOGA_LAYOUT_INTERNAL =
  "facebook::yoga::calculateLayoutInternal(facebook::yoga::Node*, float, float, facebook::yoga::Direction, facebook::yoga::SizingMode, facebook::yoga::SizingMode, float, float, bool, facebook::yoga::LayoutPassReason, facebook::yoga::LayoutData&, unsigned int, unsigned int)";
const SHADOW_COMMIT =
  "facebook::react::ShadowTree::commit(std::__1::function<std::__1::shared_ptr<facebook::react::RootShadowNode> (facebook::react::RootShadowNode const&)> const&, facebook::react::ShadowTreeCommitOptions const&) const";
const COMMIT_UPDATES =
  "reanimated::ReanimatedModuleProxy::commitUpdates(facebook::jsi::Runtime&, std::__1::vector<std::__1::pair<std::__1::shared_ptr<facebook::react::ShadowNode const>, folly::dynamic>, std::__1::allocator<std::__1::pair<std::__1::shared_ptr<facebook::react::ShadowNode const>, folly::dynamic>>> const&)";
const HOST_FUNCTION_INVOKE =
  "std::__1::__invoke_result_impl<void, std::__1::function<facebook::jsi::Value (facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)> worklets::jsi_utils::createHostFunction<std::__1::function<void ()>>(std::__1::function<void ()>)::'lambda'(facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)&, facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long>::type std::__1::__invoke[abi:nqe220106]<std::__1::function<facebook::jsi::Value (facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)> worklets::jsi_utils::createHostFunction<std::__1::function<void ()>>(std::__1::function<void ()>)::'lambda'(facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)&, facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long>(std::__1::function<facebook::jsi::Value (facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)> worklets::jsi_utils::createHostFunction<std::__1::function<void ()>>(std::__1::function<void ()>)::'lambda'(facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)&, facebook::jsi::Runtime&, facebook::jsi::Value const&, facebook::jsi::Value const*&&, unsigned long&&)";
const INTERPRET =
  "hermes::vm::CallResult<hermes::vm::HermesValue, (hermes::vm::detail::CallResultSpecialize)2> hermes::vm::Interpreter::interpretFunction<false, false>(hermes::vm::Runtime&, hermes::vm::InterpreterState&)";
const INTERPRET_IMPL = "hermes::vm::Runtime::interpretFunctionImpl(hermes::vm::CodeBlock*)";
const HERMES_CALL =
  "facebook::hermes::(anonymous namespace)::HermesRuntimeImpl::call(facebook::jsi::Function const&, facebook::jsi::Value const&, facebook::jsi::Value const*, unsigned long)";
const FRAME_FLUSH =
  "std::__1::__function::__func<worklets::AnimationFrameBatchinator::flush()::$_0, void (double)>::operator()(double&&)";
const RUN_EVENT_LOOP =
  "facebook::react::RuntimeScheduler_Modern::runEventLoop(facebook::jsi::Runtime&)";
const REACT_INSTANCE_LAMBDA =
  "_ZZZN8facebook5react13ReactInstanceC1ENSt3__110unique_ptrINS0_9JSRuntimeENS2_14default_deleteIS4_EEEENS2_10shared_ptrINS0_18MessageQueueThreadEEENS8_INS0_12TimerManagerEEENS2_8functionIFvRNS_3jsi7RuntimeERKNS0_14JsErrorHandler14ProcessedErrorEEEEPNS0_18jsinspector_modern10HostTargetEENK3$_0clINSD_IFvSG_EEEEEDaT_ENKUlvE_clEv";
const REACT_INSTANCE_FUNC =
  "_ZNSt3__110__function6__funcIZZN8facebook5react13ReactInstanceC1ENS_10unique_ptrINS3_9JSRuntimeENS_14default_deleteIS6_EEEENS_10shared_ptrINS3_18MessageQueueThreadEEENSA_INS3_12TimerManagerEEENS_8functionIFvRNS2_3jsi7RuntimeERKNS3_14JsErrorHandler14ProcessedErrorEEEEPNS3_18jsinspector_modern10HostTargetEENK3$_0clINSF_IFvSI_EEEEEDaT_EUlvE_NS_9allocatorISY_EEFvvEEclEv";
const RUN_ASYNC =
  "invocation function for block in facebook::react::RCTMessageThread::runAsync(std::__1::function<void ()>)";
const JS_THREAD = "com.facebook.react.runtime.JavaScript (0xcbe71d4) (testapp, pid: 89584)";

const repeat = (frames: string[], times: number) =>
  Array.from({ length: times }, () => frames).flat();

const JS_TAIL = [
  HOST_FUNCTION_INVOKE,
  INTERPRET,
  INTERPRET_IMPL,
  HERMES_CALL,
  RUN_EVENT_LOOP,
  REACT_INSTANCE_LAMBDA,
  REACT_INSTANCE_FUNC,
  RUN_ASYNC,
  "+[RCTJSThreadManager runRunLoop]",
];
const LAYOUT_CHAIN = [
  ...repeat([YOGA_LAYOUT_IMPL, YOGA_LAYOUT_INTERNAL], 5),
  SHADOW_COMMIT,
  COMMIT_UPDATES,
  PERFORM_OPS,
  ...JS_TAIL,
];

function hotspot(
  dominantFunction: string,
  weightPercentage: number,
  chains: string[][],
  thread = "Main Thread"
): CpuHotspot {
  const topCallChains = chains.map((chain, i) => ({ chain, count: 600 - i * 200 }));
  return {
    type: "cpu_hotspot",
    platform: "ios",
    dominantFunction,
    totalWeightMs: weightPercentage * 40,
    weightPercentage,
    sampleCount: weightPercentage * 40,
    thread,
    severity: weightPercentage >= 20 ? "RED" : "YELLOW",
    topCallChain: topCallChains[0]?.chain ?? [],
    topCallChains,
    duringHang: false,
    timeRangeMs: { first: 300, last: 59_800 },
    burstWindows: [],
  };
}

const hotspots = [
  hotspot(CLIP_UIVIEW, 32.07, [
    [...repeat([CLIP_UIVIEW, CLIP_RCT], 12), SHADOW_COMMIT, COMMIT_UPDATES, PERFORM_OPS, "main"],
    [...repeat([CLIP_UIVIEW], 8), "main"],
  ]),
  hotspot(PERFORM_OPS, 24.98, [
    [...repeat([YOGA_ROUND], 30), SHADOW_COMMIT, COMMIT_UPDATES, PERFORM_OPS, ...JS_TAIL],
    [...repeat([YOGA_ROUND], 20), SHADOW_COMMIT, COMMIT_UPDATES, PERFORM_OPS, ...JS_TAIL],
    LAYOUT_CHAIN,
  ]),
  hotspot("main", 13.92, [["main"]]),
  hotspot(FRAME_FLUSH, 4.69, [[INTERPRET, INTERPRET_IMPL, HERMES_CALL, FRAME_FLUSH, "main"]]),
  hotspot(INTERPRET, 3.4, [[INTERPRET, INTERPRET_IMPL, ...JS_TAIL]], JS_THREAD),
];

const hang: UiHang = {
  type: "ui_hang",
  platform: "ios",
  hangType: "Severe Hang",
  durationMs: 650,
  startTimeFormatted: "00:12.345",
  startNs: 12_345_000_000,
  endNs: 12_995_000_000,
  suspectedFunctions: [REACT_INSTANCE_LAMBDA, YOGA_LAYOUT_IMPL],
  hangThreadFunction: REACT_INSTANCE_LAMBDA,
  appCallChains: [
    { chain: LAYOUT_CHAIN, sampleCount: 40 },
    { chain: [...repeat([YOGA_ROUND], 25), PERFORM_OPS, ...JS_TAIL], sampleCount: 22 },
  ],
  severity: "RED",
};

const leak: MemoryLeak = {
  type: "memory_leak",
  platform: "ios",
  objectType: "Malloc 64 Bytes",
  totalSizeBytes: 6_400,
  count: 100,
  responsibleFrame: "_ZN8facebook5react10ShadowNodeC2ERKS1_",
  responsibleLibrary: "testapp",
  attributed: true,
  severity: "RED",
};

const allChains = [
  ...hotspots.flatMap((h) => h.topCallChains.map((c) => c.chain)),
  ...hang.appCallChains.map((c) => c.chain),
];

const samples: CpuSample[] = allChains.map((chain) => ({
  timestampNs: 0,
  threadFmt: "Main Thread",
  weightNs: 1_000_000,
  stack: chain.map((name) => ({ name, isSystemLibrary: false })),
}));

const findingRows = (report: string) => report.split("\n").filter((l) => /^\| \d+ \| /.test(l));

describe("native-profiler-analyze inline report", () => {
  let dir: string;
  let traceFile: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "argent-inline-summary-"));
    traceFile = join(dir, "native-profiler-20261220-205324.trace");
    await writeFile(traceFile, "", "utf8");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function iosPayload(file: string | null, bottlenecks: ProfilerPayload["bottlenecks"]) {
    return {
      metadata: { traceFile: file, platform: "iOS", timestamp: "2026-12-20T20:53:24Z" },
      bottlenecks,
    };
  }

  it("lists every finding with its exact name, and the report file keeps the call chains", async () => {
    const payload = iosPayload(traceFile, [...hotspots, hang, leak]);
    const result = await renderNativeProfilerReport({ payload, traceFile });
    expect(result.reportFile).not.toBeNull();
    const file = await readFile(result.reportFile!, "utf8");
    const inline = result.report;

    for (const chain of allChains) {
      expect(file).toContain(chain.join(" > "));
      if (chain.length > 1) expect(inline).not.toContain(chain.join(" > "));
    }
    expect(Buffer.byteLength(inline)).toBeLessThan(Buffer.byteLength(file) / 4);
    expect(inline).not.toContain("more hotspot(s)");
    expect(inline).not.toContain("more hang(s)");

    const rows = findingRows(inline);
    expect(rows).toEqual(findingRows(file));
    const hotspotRows = rows.slice(0, hotspots.length);
    hotspots.forEach((h, i) => {
      const shown = /^\| \d+ \| `(.+?)` \|/.exec(hotspotRows[i]!)![1]!;
      expect(shown).toBe(h.dominantFunction);
      expect(renderFunctionCallersIos(samples, shown, 5)).not.toContain("not found");
    });
    expect(inline).toContain("| 1 | Severe Hang | 00:12.345 | 650ms | 🔴 |");
    expect(inline).toContain(`Likely caused by: \`${REACT_INSTANCE_LAMBDA}\``);
    expect(inline).toContain(`via \`${leak.responsibleFrame}\``);
    expect(inline).toContain("`reportFile`");
  });

  const extraHotspots = [
    hotspot(YOGA_ROUND, 3.2, [[YOGA_ROUND, ...JS_TAIL]]),
    hotspot(COMMIT_UPDATES, 3.1, [[COMMIT_UPDATES, PERFORM_OPS, ...JS_TAIL]]),
  ];
  const hangs = [0, 1, 2, 3].map((i) => ({ ...hang, startTimeFormatted: `00:1${i}.000` }));

  it.each([
    ["the session was reloaded with profiler-load", null],
    ["the report file cannot be written", join("missing", "native-profiler-x.trace")],
  ])("returns the capped report inline when %s", async (_case, relativeTrace) => {
    const trace = relativeTrace === null ? null : join(dir, relativeTrace);
    const payload = iosPayload(trace, [...hotspots, ...extraHotspots, ...hangs]);
    const result = await renderNativeProfilerReport({ payload, traceFile: trace });

    expect(result.reportFile).toBeNull();
    const hotspotSections = result.report.split("\n").filter((l) => l.startsWith("### `"));
    expect(hotspotSections).toHaveLength(5);
    expect(result.report).toContain("> ... and 2 more hotspot(s).");
    expect(result.report.match(/— app call chains during this hang:/g)).toHaveLength(3);
    expect(result.report).toContain("> ... and 1 more hang(s).");
  });

  it("keeps a hang's garbage collection overlap in its row on Android", async () => {
    const jank: UiHang = {
      type: "ui_hang",
      platform: "android",
      hangType: "Janky frame",
      jankReason: "App Deadline Missed",
      durationMs: 48,
      startTimeFormatted: "00:03.210",
      startNs: 3_210_000_000,
      endNs: 3_258_000_000,
      suspectedFunctions: [],
      appCallChains: [],
      stateBreakdown: [{ state: "S", blockedFunction: "futex_wait", durationMs: 30 }],
      gcOverlapMs: 21.6,
      severity: "YELLOW",
    };
    const payload = {
      metadata: { traceFile, platform: "Android", timestamp: "2026-12-20T20:53:24Z" },
      bottlenecks: [jank],
    };
    const result = await renderNativeProfilerReport({ payload, traceFile });
    const file = await readFile(result.reportFile!, "utf8");

    expect(file).toContain("— +22ms in GC");
    expect(file).toContain("| 1 | Janky frame | App Deadline Missed | 00:03.210 | 48ms | 🟡 |");
    expect(result.report).toContain(
      "| 1 | Janky frame | App Deadline Missed | 00:03.210 | 48ms, +22ms in GC | 🟡 |"
    );
  });

  it("returns the report file's text with no closing note when nothing was found", async () => {
    const payload = iosPayload(traceFile, []);
    const result = await renderNativeProfilerReport({ payload, traceFile });
    const file = await readFile(result.reportFile!, "utf8");

    expect(result.report).toBe(file);
  });

  it("points to the report file only for detail the summary leaves out", async () => {
    const payload = iosPayload(traceFile, [leak]);
    const result = await renderNativeProfilerReport({ payload, traceFile });
    const file = await readFile(result.reportFile!, "utf8");

    expect(result.report).toBe(
      `${file}\n\n> Full report saved: 1 bottleneck(s) total, summary inline.`
    );
  });
});
