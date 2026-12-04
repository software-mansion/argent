# Profiler pipeline design

This note explains how the React profiler selects commits and reports findings.

## Original state → current state

The original pipeline combined CPU and React data, used a linear hot-commit threshold (55% of maximum heat), and checked only hot commits for React Compiler activity.

**React Compiler false negative:** Optimized components rendered quickly, so their commits fell below the hot-commit threshold. The pipeline discarded them before detection. As a result, `anyRuntimeCompilerDetected` stayed false and the report printed a spurious “Compiler not found at runtime” warning.

**Verbose JSON output:** The full `IssueReport` included commitTimeline, excluded arrays, the full CPU list, and every field of every finding. Much of that output took up context without helping the agent interpret the profile.

---

## Key decisions

### Drop CPU from react-profiler-analyze

CPU data is too noisy and hard to attribute to specific component issues without a full flamegraph. `profiler-cpu-query` covers raw CPU inspection, but `react-profiler-analyze` focuses entirely on React commit data from `__RN_DEVTOOLS_MCP_COMMITS__`.

### cbrt normalization

Cube-root normalization matches the React DevTools commit bar chart. It makes outliers such as a 100 ms commit easier to see when commit durations vary.

### Absolute floor before cbrt (two-layer threshold)

Cube-root normalization alone can produce false positives: A 2 ms commit can look hot against a 1 ms baseline. The profiler applies a 16 ms floor (one development-mode frame budget at 60 fps) before normalization.

| Category | Absolute threshold |
| -------- | ------------------ |
| No hot   | all commits < 16ms |
| Warm 🟡  | 16–50ms            |
| Hot 🔴   | > 50ms             |

### React Compiler detection moved to react-profiler-stop

Scan ALL commits in react-profiler-stop (before hot filtering) to set `anyCompilerOptimized`. Store in session. Pass via `sessionMeta.anyCompilerOptimized` into pipeline. Stage 1 (reduce) seeds `anyRuntimeCompilerDetected` from this flag so cold commits contribute to detection.

The “compiler not found at runtime” note appears only when static detection is true and `anyCompilerOptimized` is false.

### Markdown output over JSON

LLM context efficiency. Field names in JSON consume tokens without adding value. Structured prose with emoji tier indicators is more scannable. The LLM reasons about commit content directly from the rendered text rather than navigating nested JSON keys.

### Annotations param (optional)

`Array<{offsetMs, label}>` where `offsetMs = Date.now() - profileStartWallMs` at action time. `react-profiler-start` records `profileStartWallMs = Date.now()` on the Node.js side. React commit timestamps are `performance.now()` from the device; commits are displayed with timestamps relative to the first commit (t=0 approximation).

**No time cutoff:** The report shows the most recent prior annotation and how much time has elapsed. For example, a hot commit 2 seconds after “sent message” suggests an asynchronous response handler.

### No-hot-commit path

Prevents the pipeline from always finding "something" in a session with no slow commit. The report states what was measured and gives no verdict: "no commit reached 16ms" does not show that the app is fine.

No share of the recording decides the outcome either. The team dropped a threshold based on this share: The same 5 s burst read 18% in a 10 s recording and 9.8% in an 18.5 s one, and dev builds and Strict Mode inflate it by a varying amount. The Most Frequent Re-renders limits decide a listing only, and a row is not a finding.

### Cap + persist full report

Top 10 hot commits in inline response to stay token-efficient. The pipeline writes the full Markdown report to `/tmp/argent-profiler-cwd/react-profiler-report.md` for agent to re-query without re-running profiling. Agent can use the Read tool directly on the file.

### Findings threshold: renders ≥ 3 OR maxDuration ≥ 30ms

Pure render-count threshold (≥ 3) misses single heavy renders like navigation-triggered list initialization. The OR condition captures:

- **High-frequency cheap re-renders**: renders quickly but constantly (≥ 3 times across hot commits)
- **Low-frequency expensive renders**: fires once but takes ≥ 30ms (e.g., heavy list init on navigation; about 10 ms in production, which is still significant)

---

## Hook name resolution

`fiber._debugHookTypes` is populated automatically in dev builds by React. The capture script already reads it. The pipeline maps changed hook indices to human-readable type names (e.g., `hook[2] → useState`).

Getting hook variable names (e.g., `messages`, `setIsLoading`) is out of scope for now. It would require:

1. Resolving the component source file (AST index already does this)
2. Parsing hook calls in source order via tree-sitter
3. Extracting destructured variable names from each hook call

The AST infrastructure (`06-resolve/ast-index.ts`) exists and this is a natural future enhancement.

---

## Stage summary

| Stage | File                | Purpose                                                              |
| ----- | ------------------- | -------------------------------------------------------------------- |
| 0     | `00-preprocess.ts`  | Trace the parent chain to identify the root cause of cascade commits |
| 00    | `00-hot-commits.ts` | Groups commits by index, marks hot/margin, builds HotCommitSummary[] |
| 1     | `01-reduce.ts`      | One-pass React commit aggregation, n/sum/sumSq accumulators          |
| 2     | `02-enrich.ts`      | Derive stats from accumulators                                       |
| 3     | `03-tag.ts`         | False-positive flags (isAnimated, isRecyclerChild)                   |
| 4     | `04-rank.ts`        | Filter, rank, serialize to ComponentFinding[]                        |
| 5     | `05-render.ts`      | Render HotCommitSummary[] + ComponentFinding[] to Markdown           |
