---
name: argent-create-e2e
description: Record, replay, or repair reusable Argent e2e tests. Use when verifying a regression, recording a profiling path, or repeating three or more interactions. Use argent-ui-testing for one-off UI checks.
---

# Record and replay an Argent e2e test

Use `e2e-execute` to replay an existing test. Select the intended target and establish the entry state of a fragment before setting `prerequisiteAcknowledged: true`. Replay by name from the project root, or by absolute YAML path. From a terminal, use `argent e2e run <name>`.

The syntax of every step is in `references/e2e-yaml.md`. Read its matching section before you send a step that the common steps below do not show. The references are in this skill's `references/` folder, next to this file: open them by that path and do not search the disk for them. If you loaded this skill with `get-skill`, call `get-skill` with `reference: "references/e2e-yaml.md"`.

## Record a test

1. **Define the starting state and the evidence.** A standalone test starts with a leading `launch:`. On native targets, it restarts the app and preserves its data. Record any `system-settings` needed at startup before `launch:`. For a fragment, prepare the entry state and describe it in `executionPrerequisite`.

   After launch, check the first usable screen and any state the test depends on. Use `when:` to reset leftover test state if needed, such as unstarring a test item that is already starred. Verify the reset before testing the action. To test persistence, leave and return or relaunch before checking the saved value.

2. **Start before the first action.** Call `e2e-start-recording` with a fresh `name`, the absolute `project_root`, and the target `udid` from `list-devices`. The recorder replaces any file at `.argent/e2e/<name>.yaml`. Use the same device throughout. For Chromium or Electron, boot the target first. During recording, `launch:` attaches to that window. Save the app path and arguments for replay. Use `argent-targets` for specialized platforms. Vega supports TV e2e tests. Apple TV and Android TV are unsupported.
3. **Target with the runner tree.** Use `e2e-tree` or the fresh `tree` from the last recorded step. Prefer an app-defined ID, then stable text or a label. Scope repeated controls to a stable container. Use `scroll-to` for off-screen targets. For point taps, use fresh normalized coordinates and verify the outcome. For ordinary UI inspection, use `describe` or the element tree returned by an interaction tool.
4. **Send and verify one step at a time.** Use `e2e-add-echo` before key transitions to name the action and expected result. Send a single YAML entry in `e2e-add-step.step`. Review `recorded`, `savedTo`, `resolved`, and warnings. If a step changes the app unexpectedly, use direct MCP calls to restore and verify the last valid state. After typing a secret, move off the field before reading a tree or taking a screenshot.
5. **Record optional steps with the `when` tag.** For optional setup or an interstitial that may not show on replay, send each step of the block with the same `when` tag, the guard as under `when:` (for example `visible: { text: Got it }`). Send the first step while the guarded UI shows: a new block is saved only if its guard holds. Later steps with the same tag join the block unchecked, also after the guarded element is gone. A different tag opens a new block, and a step without the tag leaves it. For a nested block, send a list of guards, outermost first, such as `["platform: ios", "visible: { text: Allow }"]`; a shorter list leaves the inner block. Give two optional steps in a row different guards when each needs its own check. Do not write a `when:` block in `step`. Steps under a platform guard for another platform are saved without running: replay on that platform before calling the test done. Prefer recording again over moving steps in or out of a block by hand.
6. **Record checks where they prove the outcome.** Use a destination-specific `await:` after navigation. Wait for a specific ready control when the app loads data asynchronously. Add `await: { idle: true }` when the next action or snapshot needs stillness. To prove removal, establish the same selector as visible before checking that it is hidden. To prove collection-wide absence, check the collection itself. Keep required checks outside optional branches.
7. **Record cleanup after the main steps.** Use `shutdown: true`, for example to sign out after a sign-in test. Send dependent cleanup steps with the same `when` tag so a failed step stops the rest of the block. Get approval before cleanup that deletes meaningful user data.
8. **Finish and inspect the file.** Call `e2e-finish-recording` before editing the YAML. Remove any saved wrong turn after finishing. If recovery changed or skipped behavior the test depends on, re-record that span live. Check the starting state, selectors, transition checks, cleanup, and any snapshot baselines.

### Example

After recording the launch and first-screen check, read the runner tree and send the tap:

```json
{
  "name": "open-settings",
  "project_root": "/Users/dev/Notes",
  "udid": "DEVICE_ID",
  "step": "tap: { id: settings-tab }"
}
```

Record the destination check as the next call. To return to the home screen during cleanup, send each step with `shutdown: true` and `"when": "visible: { id: settings-screen }"`. The recorder saves the block under top-level `shutdown:`.

```yaml
version: 3
steps:
  - launch: com.example.notes
  - await: { visible: { id: home-screen } }
  - tap: { id: settings-tab }
  - await: { visible: { id: settings-screen } }
shutdown:
  - when: { visible: { id: settings-screen } }
    steps:
      - tap: { id: home-tab }
      - await: { visible: { id: home-screen } }
```

### Common steps

- `scroll-to: { target: { id: notifications } }` brings a control into view. Use `swipe:` when the swipe itself is the behavior under test.
- `tap: { on: { id: row }, times: 2 }` double-taps, or double-clicks on Chromium and Mac apps. When you add `times`, `button`, or `modifiers`, put the target under `on`.
- `type: { into: { id: search }, text: Notes, submit: false }` taps the field and types at the caret, so text already in the field stays. Omit `submit: false` to press Enter. Check the resulting value or app state. Use `{{secret:NAME}}` for credentials.
- To replace a field's text, record `tap:` on the field, then `{ tool: keyboard, args: { clear: true } }`, then `type:`. Do not delete with a fixed number of backspaces: the old text's length can differ on replay. Mac apps, HarmonyOS, TV, and Vega do not support `clear`.
- `await:` polls for an expected change. `assert:` checks a state expected now with a short grace period. Gestures already wait for targets and settle the tree. Use fixed `wait:` for elapsed time the test actually needs.
- Put state fields inside a selector. For example, `assert: { visible: { id: star, checked: false } }` checks that the visible control is unchecked.
- `{ tool: <tool name>, args: { ... } }` calls an Argent tool where a directive does not express the action. Keep the target device ID out of its args. For `stop-all-simulator-servers`, set `args.devices` to confine teardown. Call recording, discovery, and debugger tools directly.

## Verify the recording

Run the final file **twice consecutively**, end to end, with the same runner, inputs, and reviewed baselines. Begin each run from the declared start. Count a pass when the runner reports success, the required checks and cleanup execute, and warnings leave the evidence intact. Confirm execution of any branch the test needs to exercise.

Reset the streak after a failed, errored, or cancelled replay, any change to the recording or its baselines, or manual recovery that changes state. Recording calls, preflight checks, and baseline updates do not count. After editing a file by hand, run `argent e2e check <file>` with the intended vars before replaying. Report the file, replay command, pass count, and any prerequisites or coordinate fallbacks.

## Read the matching reference

Use the tool schemas and diagnostics first.

- Read the matching section of [e2e YAML](references/e2e-yaml.md) for unfamiliar step syntax or selector behavior.
- Read [Visual checks](references/visual-checks.md) when recording, updating, or comparing snapshots.
- Read [Network checks](references/network-checks.md) when a request is part of the expected outcome.
- Read [Local scripts](references/local-scripts.md) for requested scripted setup, cleanup, or checks.
- Read [Suites](references/suites.md) when one test depends on state left by another.
- Read [Reliability and recovery](references/reliability-and-recovery.md) when repairing or upgrading a test, or when the tool's diagnostic leaves a failure unresolved.
