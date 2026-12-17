## Before testing

Resolve the device first: call `list-devices`, use the platform the user named or else prefer a device that is already running, and don't pick a cabled phone without explicit intent. To boot a device, load `argent-targets` and read `references/ios-simulator-setup.md` or `references/android-emulator-setup.md`. The interaction tool names are identical on iOS and Android.

Physical iPhone (`kind: "device"`): load `argent-targets` and read `references/ios-device-interact.md` first. `launch-app` before anything; `describe` fails while the app is backgrounded.

## 1. Workflow

For implementation tasks that modify visible UI, this workflow also serves as a visual acceptance path.

1. **Baseline screenshot**: call `screenshot` to see the current UI state. For visual regression comparison or UI change verification, capture the baseline at `scale: 1.0` with `includeImageInContext: false` and a run-unique absolute `out` path before editing whenever feasible.
2. **Find target**: get element coordinates from a discovery tool before tapping:
   - **App screens (React Native included), in-app modals and system dialogs**: `describe`. Fall back to `screenshot` only if an overlay is not exposed reliably. When the app raises its own permission dialog, answer it here with `alert` (`accept`, `dismiss`, or `press` a label); that's the real flow under test. To take a prompt _out_ of the flow, read [Settings permissions](settings-permissions.md) during setup.
3. **Interact**: perform the action (`gesture-tap`, `gesture-swipe`, `keyboard`, `button`, ...); you receive the element tree automatically (an identical or slightly changed tree references the earlier `Tree id` with a note or `-`/`+` line diff instead of repeating it), plus a screenshot automatically when the screen needs visual inspection (unsettled, sparse/unlabeled, degraded, visual-spatial, or unchanged after an action; an unchanged screenshot references the earlier `Screenshot id`).
4. **Verify**: check the returned element tree (and screenshot when attached; call `screenshot` explicitly when checking pixels on a rich tree). If it shows a loading/transitional state, block with `await-ui-element` (expected element `visible`, or a spinner `hidden`) rather than a guessed delay (its result carries the new element tree, plus a screenshot when needed), but only with a selector you can trust (`text`/`identifier`/`role`) that the screen is known to have or that you saw in a prior `describe`; a guessed one just times out. Otherwise use a short fixed wait. Pick evidence by what's being asserted:
   - **Visual** (layout, spacing, color, typography, image/icon rendering, clipping, overflow, text rendering): prefer `screenshot-diff` against the step 1 baseline: it surfaces pixel-visible changes an auto-screenshot might miss. Fall back to calling `screenshot` (or inspecting an attached auto-screenshot) only when a stable baseline isn't available.
   - **Structural** (navigation state, element existence, accessibility labels/values, selection, hierarchy, route): verify with `describe` or `debugger-component-tree`.
   - **Runtime / log / network** (console errors, API calls, persistence, timing): verify with `debugger-log-registry`, `debugger-evaluate`, or targeted tests. If the debugger reports `not_connected`, follow its `guidance` before drawing conclusions. For a specific API request, start capture before the action. Then call `await-network-request` and finish with `network-capture-stop`. See [Inspect network requests](../../argent-metro-debugger/SKILL.md#inspect-network-requests) for setup.
   - **Mixed**: collect evidence for each relevant class.
   - Report the combined verdict: expected behavior, observed behavior, evidence used, and any blocker for requested visual diffing.
5. **Repeat** for each step in the flow.

## 2. Example: login flow

```
1. describe → login screen
2. gesture-tap email field (frame centre from the tree)
3. keyboard { text: "user@example.com" }
4. gesture-tap password field (from the returned tree)
5. run-sequence: keyboard { text: "{{secret:APP_PASSWORD}}" }, gesture-tap Login button
6. await-ui-element → home screen appeared
```

> **Credentials:** never type plaintext credentials; use a `{{secret:<NAME>}}` placeholder (`keyboard`'s `text` parameter lists where it is read from and what to do when a name is missing). Never invent credentials or echo secret values into reports or saved files.

## 3. Recovery Pattern

- Screen mid-transition or loading: wait with `await-ui-element` as in step 4, then re-check. Fall back to a fixed wait + `screenshot` only when no element reliably marks the transition. Don't poll with repeated screenshots.
- Tap misses the target: re-run `describe` and retry once with new coordinates. If it fails twice, stop and report that the element was not found.
- Permission dialog or alert visible: answer it with `alert`. Other modals: re-run `describe` first. Stay in screenshot-driven navigation only while the overlay is not exposed reliably: tap one visible button at a time, verify with `screenshot` (or the returned screenshot when attached), and switch back to `describe` as soon as it is dismissed.
- A **saved e2e test** fails during `e2e-execute` replay (as opposed to the live steps above): follow `argent-create-e2e`'s [Diagnose a replay failure](../../argent-create-e2e/references/reliability-and-recovery.md#diagnose-a-replay-failure): classify the failure, inspect the actual screen, repair the smallest justified unit, then replay the full e2e test.

**Record for replay**: if a tested flow is likely to be repeated, use the `argent-create-e2e` skill to record it as a `.yaml` test, so it can be replayed later with a single `e2e-execute` call.

## Related Skills

| Skill                                                               | When to use                                              |
| ------------------------------------------------------------------- | -------------------------------------------------------- |
| [Screenshot diff](screenshot-diff.md)                               | Visual regression and before/after screenshot comparison |
| `argent-targets` (`references/ios-simulator-setup.md`)              | Booting and connecting an iOS simulator                  |
| `argent-targets` (`references/android-emulator-setup.md`)           | Booting and connecting an Android emulator               |
| `argent-metro-debugger` (`references/react-native-app-workflow.md`) | Starting the app, Metro, build issues                    |
| `argent-metro-debugger`                                             | Console logs, JS evaluation, component inspection        |
| `argent-create-e2e`                                                 | Record a test sequence as a replayable e2e test          |
