# iOS Instruments pipeline design

Living document tracking the reasoning behind pipeline architecture decisions.

## Architecture overview

**3-tool flow**: `native-profiler-start` → `native-profiler-stop` → `native-profiler-analyze`

1. **Start:** Find the running app process on the simulator and spawn `xctrace record` attached to it. With `malloc_stack_logging: true` it instead terminates any running instance and cold-launches the `.app` under `xctrace --device --launch` with `MallocStackLogging=1`, so leaks carry allocation backtraces (see IOS_PROFILER_REFERENCE.md).
2. **Stop:** Send SIGINT to xctrace, wait for the process to exit, and export the `.trace` bundle to 3 XML files (CPU time-profile, potential-hangs, leaks).
3. **Analyze:** Parse the three XML files, run the two-stage pipeline, and render a Markdown report.

**2-stage processing** (after XML parsing):

- **Stage 1 (correlation):** Hang–CPU time-window correlation, leak aggregation by (object type, attribution-normalized responsible frame).
- **Stage 2 (aggregation):** CPU hotspot grouping by dominant function + normalized thread, min-weight filtering, hang-overlap flagging.

---

## Key decisions

### XML parser: id/ref deduplication

xctrace XML uses an id/ref scheme for deduplication. A `<backtrace id="42">` element defines a backtrace once, then later rows reference it with `<backtrace ref="42"/>`. Same for `<binary>`, `<frame>`, and hang field values. Xcode 26 and later wrap each sample’s stack in a `<tagged-backtrace>`, which 26.x fills with a `<backtrace>` and 27 fills with the frames themselves; later rows then reference the `<tagged-backtrace>`. The parser maintains registries for each element type and resolves refs on the fly. Without this, most rows would have empty fields since xctrace only emits the full definition once.

### Regex-based XML extraction

Parsing the full xctrace XML into a DOM is impractical because files can be tens of MB with deeply nested structures. The parser uses targeted regex extraction (`/<row>[\s\S]*?<\/row>/g`, attribute-level patterns) to pull only the fields we need. This keeps memory usage bounded and avoids depending on an XML library for what is effectively a flat table with ref indirection.

### Dominant function detection

Stacks are leaf-first (deepest frame at index 0). To find the most actionable frame, a 3-tier priority is used:

1. **First pass**: First non-system, non-hex frame that does **not** match `RN_FRAMEWORK_SIGNATURES`. This prioritizes user code and third-party libraries (FullStory, Firebase, Sentry, etc.) as these are directly actionable by the developer.
2. **Second pass**: First non-system, non-hex-address frame (including RN framework internals like `RCT`, `Yoga`, `Hermes`, `JSI`, `React`, etc.). Use this pass only if the first finds no user or third-party code.
3. **Fallback**: First named frame, then `stack[0]`.

This ensures third-party libraries and user code are surfaced over RN framework internals, while system frames (`/usr/lib/`, `/System/Library/`, `/Library/Developer/CoreSimulator/`) are skipped entirely.

### System library filtering

Frames from binaries whose paths start with `/usr/lib/`, `/System/Library/`, or `/Library/Developer/CoreSimulator/` are marked as system frames. These are excluded from app call chains and deprioritized in dominant function detection. The goal is to focus the report on app code, not framework internals the developer cannot change.

### Hang–CPU correlation via time windows

Each hang has a `startNs` and `durationNs`. The correlator filters CPU samples whose timestamps fall within `[startNs, startNs + durationNs]`, then aggregates dominant functions and app call chains from those samples. This answers the question “What was the app doing while the UI was frozen?”

Top 5 suspected functions and top 3 call chains (ranked by sample frequency within the window) are attached to each hang. They cover all threads, so `hangThreadFunction` separately keeps the function with the most samples on the hang’s own thread. The report names only that function as the likely cause.

The correlator sets `hangThreadRanMs` when the hang thread ran for less than 10% of the hang after subtracting suspended time and the trace contains samples from that thread. When a report shows this wait alongside activity from Argent or Instruments, it presents that activity as context for the wait.

### Mac app suspensions

At stop, Argent aligns suspension intervals to the trace using the trace’s start date. In `app-suspensions.ts`, overlaps under 20 ms are ignored because the watcher polls every 10 ms. Each hang keeps its recorded duration, label, and severity. The report uses `suspendedMs` to show the overlap because a pause can delay work in the app, while an external wait can continue through it.

### Call chain extraction

App call chains are the non-system, non-hex-address frames from a stack, preserved in stack order. They form readable paths like `MyComponent > render > measureText`. Chains are aggregated by frequency within each CPU hotspot group so the report shows the most common execution path, not a random sample.

### Leaks can't correlate with CPU

The xctrace leak summary gives the total count and size by object type, with a responsible frame and library. Unlike hangs, leaks have no timestamps and no stack samples at specific points in time. There is no way to determine when allocations occurred, so time-window correlation with CPU samples is impossible. Leaks are reported independently; severity depends on attribution (see below).

### Severity thresholds

| Category    | Condition                                                           | Severity     |
| ----------- | ------------------------------------------------------------------- | ------------ |
| CPU Hotspot | weight > 15% of total                                               | RED          |
| CPU Hotspot | weight 3–15%                                                        | YELLOW       |
| CPU Hotspot | weight < 3%                                                         | filtered out |
| UI Hang     | type contains "severe" or equals "hang"                             | RED          |
| UI Hang     | type is "microhang"                                                 | YELLOW       |
| Memory Leak | attributed (resolved responsible frame)                             | RED          |
| Memory Leak | unattributed (no recorded frame, e.g. `<Call stack limit reached>`) | YELLOW       |

The 3% minimum weight threshold filters out noise because xctrace captures thousands of samples and most functions appear briefly. The 15% RED threshold flags functions consuming significant wall time. Leak severity follows attribution: A leak with a resolved responsible frame is a confident RED, but under `xctrace --attach` (Argent’s default capture mode) most simulator leaks have no malloc-stack history and come back with the `<Call stack limit reached>` sentinel and an empty library. The report marks these leaks as low-confidence YELLOW rather than as confirmed app bugs. The opt-in `malloc_stack_logging` cold launch records allocation backtraces from process start, so those leaks come back attributed (RED, with a real frame + library).

### Thread normalization

Raw thread names from xctrace are inconsistent (`"main thread"`, `"Main Thread"`, `"com.apple.main-thread"`). The normalizer:

- Maps main thread variants → `"Main Thread"`
- Maps Hermes/JS thread variants → `"JS/Hermes"`
- Strips hex PID suffixes (`"AppName 0x1e4715 (…)"` → `"AppName"`)

This ensures CPU hotspots from the same logical thread group together rather than fragmenting across name variants.

### Markdown output over JSON

Same rationale as the React profiler pipeline: LLM context efficiency. JSON field names consume tokens without adding value. Structured Markdown with severity indicators and tables is more scannable. The report is also written to `${traceFile}-report.md` so the agent can re-read it without re-running profiling.

### All-clear path

If zero bottlenecks survive filtering, the report says "All clear" rather than manufacturing findings. Prevents false alarms on well-performing apps.

A trace with no leaks export (the `all-processes` fallback records the Time Profiler template, which has no Leaks instrument) is not all clear for memory. The analyze report and `leak_stacks` say that no leak data was recorded (`LEAKS_NOT_RECORDED` in `render.ts`), and the report adds that the app must not be reported as leak-free. The combined report prints `leaks not recorded` and `profiler-load` prints `Memory leaks: not recorded`, without that warning. A template with the Leaks instrument exports an empty table when nothing leaked, so a missing export always means the leaks were not checked.

---

## Stage summary

| Stage | File                       | Purpose                                                                                     |
| ----- | -------------------------- | ------------------------------------------------------------------------------------------- |
| 0     | `pipeline/xml-parser.ts`   | Parse three XML files in parallel, deduplicate IDs, and resolve frame and binary references |
| 1     | `pipeline/01-correlate.ts` | Hang–CPU time-window correlation, leak aggregation by (type, attribution-normalized frame)  |
| 2     | `pipeline/02-aggregate.ts` | CPU hotspot grouping by dominant function + thread, min-weight filter, hang-overlap flags   |
| —     | `render.ts`                | Render bottlenecks to Markdown with a summary table, per-category sections, and suggestions |
