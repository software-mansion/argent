# Reliability and recovery

## Coordinate fallback

Use coordinates for a genuinely unlabeled control or when the action depends on the exact point, such as a slider position. Check a working `e2e-tree` for the control, an equivalent labeled parent, and a stable ID. For Android React Native, `debugger-component-tree` or app source can help discover a test ID. Verify it against the runner tree.

If the tree is unavailable, restore it using the tool's diagnostic before evaluating selectors. Android `describe` can still show its fallback tree during a runner-tree outage. To locate a point, inspect frames or a screenshot and use the normalized coordinates of the upright screen. Record the reason in an echo and add a check that proves the action landed. Report the fallback.

## Obscured targets and persistent overlays

A toast can intercept a tap even when `resolved` names the right control. If the screen doesn't change, check the tap point against the covers in `e2e-tree` and a screenshot while the overlay is up. On an iOS simulator, `native-view-at-point` with `hitTest: true` identifies the receiving view in supported apps. Use raw screen points.

Record the overlay, its supported dismissal, and its disappearance before tapping underneath. If the toast can only expire, omit the close action and wait for `hidden`.

```yaml
- await: { visible: { id: toast } }
- tap: { id: toast-close }
- await: { hidden: { id: toast }, timeout: 15000 }
- tap: { text: Go back }
- await: { visible: { id: feed-screen } }
```

If the overlay is optional or stays dismissed across launches, replace the first `await` with `"when": "visible: { id: toast }"` on the dismissal and `hidden` calls. Keep the underlying tap and destination check outside. If dismissal itself is under test, reset the overlay for each replay and require the full sequence.

## Diagnose a replay failure

Find the first divergence. Compare the expected state with the step's reason, failure screenshot if available, and a fresh `e2e-tree`. Move off a non-secure field that holds a secret before inspecting the screen. Classify the failure before editing:

- **Wrong screen or control:** use a destination-specific check and a stable selector. For repeated controls, scope to the intended row or container.
- **Unconfirmed readiness:** wait for the control or value the next step needs. Review an `idle` warning before treating that screen as settled.
- **Wrong committed value:** verify the value or app validation marker after `type:`. Its focus wait can time out without failing the step.
- **Unreadable source or unavailable dependency:** use the remedy in the tool's reason and rerun. Read launch errors carefully. A launch failure can be the regression itself.
- **Product behavior fails:** preserve the check and report the failure.

Correct the smallest part that explains the divergence. Fix one selector or parameter for an isolated error. Repair the transition check if the next step starts too early. If steps depend on a different starting state, re-record the affected span live. Run from the declared start after each correction. After two unsuccessful correction cycles, report the remaining blocker and the last verified state.

## Repair or update an existing test

If a linked step was recorded but `savedTo` is null, the client write failed. The step is already in the open recording. Recover the file from `e2e-finish-recording.e2eTestFile` if finishing still cannot write it.

Keep the original while you validate a candidate. Use a copy in the same directory where practical so relative paths retain their meaning. A fresh recording name protects the original from truncation. The host requires `overwrite: true` to replace a saved test with steps. A linked client can overwrite it without that check.

Fix a narrow selector or parameter error in the candidate. When a step's outcome or target is uncertain, restore the entry state and record the affected actions and checks live. Reuse working steps and rebuild under the fresh name if the path has broadly diverged or the entry state is unclear. Finish recording before hand edits.

When upgrading, set `version: 3` in the candidate. On iOS simulators, the upgrade changes the selector tree for the test and its `run:` fragments. Recheck selectors against `e2e-tree`, especially ambiguous actions and `hidden` checks that could pass on a missing target. On rotated iOS layouts, recheck point gestures against the upright screen. Review affected snapshot baselines.

Run `argent e2e check <file>` with the intended vars, then verify the complete candidate with two consecutive replays. Preserve relative `run:` paths and review snapshot baseline locations when renaming the candidate. If the final path changes dependency resolution or baseline lookup, verify again from that path. Replace the original only after the candidate passes.
