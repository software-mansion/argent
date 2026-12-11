---
name: argent-profiler
description: Profile and optimize React Native (Hermes/re-renders) and native (Instruments/Perfetto) performance. Use when diagnosing slowness, jank, memory, CPU, or startup time.
---

# Performance profiling and optimization

Measure first with the matching profiler before making performance edits, then re-measure on the same path.

## Read the matching reference

- **React Native optimization workflow (entry point)**: read [React Native optimization](references/react-native-optimization.md) when an app feels slow, you are fixing re-renders/jank, or improving startup/TTI. It links to [Fix reference](references/fix-reference.md), [Lint rules](references/lint-rules.md), and [Semantic checklist](references/semantic-checklist.md).
- **React Native JS / Hermes profiler**: read [React Native profiler](references/react-native-profiler.md) to measure re-renders and JS CPU hotspots and produce a ranked issue report.
- **Native profiler (Instruments / Perfetto)**: read [Native profiler](references/native-profiler.md) to diagnose native CPU hotspots, UI hangs, memory issues, and iOS app launch time on iOS, macOS, or Android.

## Core rules

1. Record an e2e test with `argent-create-e2e` for repeatable before/after comparisons when the scenario takes 3+ interactions.
2. While a profiler is recording, Argent skips automatic post-action screenshots and trees to avoid distorting the capture; do not poll `describe` or `screenshot` during the capture window.
3. Profile in release or production-like builds when measuring native CPU, hangs, or launch time.
