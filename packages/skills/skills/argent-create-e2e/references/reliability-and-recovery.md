# Reliability and recovery

Read this file for selector warnings, raw coordinates, unavailable trees, swallowed actions, overlays, or replay failures.

- [Coordinate fallback gate](#coordinate-fallback-gate)
- [Tree source recovery](#tree-source-recovery)
- [Strong transition gates](#strong-transition-gates)
- [Obscured targets](#obscured-targets-and-persistent-overlays)
- [Replay diagnosis](#diagnose-a-replay-failure)
- [Corrections](#correct-the-smallest-justified-unit)

## Coordinate fallback gate

Use this target order:

1. A strict stable id.
2. Narrow, stable text or accessibility label.
3. A stable role only when it is unique.
4. `scroll-to` plus one of those selectors for an off-screen target.
5. Raw coordinates only after the checks below.

Convert element-seeking swipes to `scroll-to`. Keep a coordinate swipe only when the gesture itself is the tested action and no directive expresses it.

### Run the gate when capture warns

Work this gate as soon as capture warns that it kept a raw point or recorded a role alone. Keep the source screen available and do these checks:

1. **iOS:** use `describe` first. An id or text that `describe` shows resolves in the e2e test. An unlabelled container that carries an id also resolves, but `describe` does not print it. Try a scope or a different element before coordinates. Never use `native-find-views` or `native-full-hierarchy` for YAML selectors.
2. **Other platforms:** use `describe`; for React Native on Android, also `debugger-component-tree`, for testIDs `describe` omits. Verify Android and Chromium candidates in step 3. Their discovery trees can omit runner elements.
3. Test each candidate in a scratch fragment with `assert: { visible: <candidate> }` on the valid screen. Inspect every failure before trying a better id, label, app, or container.
4. If source is available, inspect its `testID`, `accessibilityIdentifier`, or `resource-id`. If none exists, report the missing stable id as the real fix.

An unavailable tree makes the candidate test void. It proves the tree was absent, not that the selector failed, so it never authorizes coordinates. Relevant failures include an iOS accessibility tree that could not be read, an unreachable Android helper, an unreachable Chromium CDP session, or missing Vega page source. The recorder quotes the same reason back in its `selector capture failed` warning, so read that warning before treating it as a verdict about the element. On iOS, the reason names the remedy. Restore the tree and repeat the test.

Keep coordinates only for a genuinely unlabeled target or after all plausible labeled candidates fail against a working runner tree. Add an echo naming the target and a hard check on the action's outcome. Report the point, discovery results, and candidate failures. Re-record every uncleared point.

QA e2e tests are stricter. They can keep a coordinate only for a genuinely unlabeled target. Failed selector candidates alone are insufficient.

## Tree source recovery

While the required source is down, selector failures and raw-point capture are void. Restore the source and re-record affected taps.

| Platform      | Symptom                                         | Recovery                                                                         |
| ------------- | ----------------------------------------------- | -------------------------------------------------------------------------------- |
| iOS simulator | A step fails because the tree could not be read | Do what the reason says, then rerun                                              |
| Android       | Cannot reach the argent android helper          | Argent reinstalls it once; if it persists, read the device's reason in the error |
| Chromium      | No reachable CDP session                        | Boot again with `electronAppPath` and remote debugging                           |
| Vega          | Toolkit returns no page source                  | Relaunch an app built with automation support                                    |

On an iOS simulator, the runner tree is the `describe` tree. When a tree read fails, the step reason ends with the fix. The fix is to update argent, boot the simulator again, wait for the app or relaunch it, or add a `tool: launch-app` step when another app is in front. Do that fix, then rerun. System apps (`com.apple.*`) record and replay like any other app.

On Android, healthy `describe` output does not prove the runner tree is available. It can fall back to legacy `uiautomator`, while the runner refuses that trimmed fallback.

## Strong transition gates

Every navigation needs destination identity followed by readiness. Do not identify a screen with a shared header, persistent tab bar, source element, positional id, counter, username, timestamp, or other data-derived value.

Prefer navigation with a fixed destination. A back button or swipe pops one stack entry, so repeated visits can change its destination. Use back only when back navigation is under test, and gate its result like any other screen change.

## Obscured targets and persistent overlays

When an overlay covers the target, the step fails, and the reason names the overlay. Record the dismissal of the overlay before the step.

When an overlay intersects the next target:

1. Record the overlay as `visible` while it exists.
2. Record its real dismissal action.
3. Record the same selector as `hidden`.
4. Only then touch the covered region.

Do not rely on auto-dismiss timers. Prefer an app e2e affordance that disables transient overlays.

Keep a dismissal swipe only when the UI supports it. Pass it through the coordinate gate and hard-check that the overlay disappeared.

## Diagnose a replay failure

Classify before editing:

| Outcome            | Meaning                                        | Response                                                                                                                                               |
| ------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hard failure       | A step fails and later steps skip              | Inspect that step and actual state                                                                                                                     |
| Environment error  | The reason says the check could not run        | Repair the environment and rerun; it is no verdict about the app. A failed `launch:` is `errored` too but **is** a verdict; treat it as a hard failure |
| Silent misfire     | The run passes but final state is wrong        | Restore the first wrong screen and record a stronger gate                                                                                              |
| Partial divergence | An intermediate result disagrees with its echo | Find the first divergent transition                                                                                                                    |
| Acceptance failure | Actions pass but a requested check fails       | Preserve the check and investigate behavior                                                                                                            |
| Idle warning       | A readiness step passes without settling       | Read [which of the six warnings](e2e-yaml.md#idle-readiness) it is, then gate the next action on a stable element                                      |
| Unsettled gesture  | A selector-less gesture passes unsettled       | Do what the warning's quoted error says; the green says [only that the gesture was sent](e2e-yaml.md#directives)                                       |

An iOS step that errors because the Argent library in the app is not connected is an environment error: do what the reason says, then rerun.

Then:

1. Record the first failure or divergence index and message.
2. Look at the failed step's `screen` capture, then `describe` the current screen. Use React Native discovery when needed. After a `{{secret:…}}` step there is no capture: move off the field that holds the secret before you `describe` or take a `screenshot`.
3. Compare actual state with the preceding echo and expected destination.
4. Classify the cause: selector, screen, missing element, readiness, stale data, optional interstitial, or product behavior.
5. State the diagnosis in one sentence before correcting it.

## Correct the smallest justified unit

- For one parameter or selector error, edit the YAML and prefer a stable selector.
- For readiness or identity failure, repair that gate and audit every transition with the same shape.
- For one missing transition or two to three structural steps, copy the working prefix and re-record the affected span live.
- For four or more broken steps, unclear state, or a comparison or profiling test, fully re-record.
- Treat manual recovery as diagnosis only. It never counts as a replay pass.

Starting again under the same name truncates the YAML. Copy any working prefix before re-recording.

### Make every replacement gate stronger

| Weak gate                     | Do not use     | Add the missing proof                     |
| ----------------------------- | -------------- | ----------------------------------------- |
| Shared or positional identity | Longer timeout | Destination-only root or control          |
| Tap lost during motion        | Fixed wait     | `idle` after destination identity         |
| Toast absorbs tap             | Retry          | Verified overlay dismissal                |
| `hidden` never established    | Longer timeout | Same-selector `visible`, action, `hidden` |
| Typed value is wrong          | Retype         | Assert the committed value                |

State the added proof before rerunning.

### Correction limit

After each correction, audit and replay from the declared start. Stop after two unsuccessful correction cycles and report the remaining blocker. If failures move while the test grows, re-record the affected span instead of adding more patches.

Never weaken, remove, or hide a requested check to obtain a pass. Keep a failing product check and report the test as an unproven regression artifact. QA remains incomplete until its two-pass gate succeeds.
