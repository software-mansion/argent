---
name: argent-create-e2e
description: Record, replay, or repair reusable Argent e2e tests. Use when verifying a regression, recording a profiling path, or repeating three or more interactions. Use argent-ui-testing for one-off UI checks.
---

# Record and replay an Argent e2e test

Replay existing recordings as written. When editing or repairing an older recording, [upgrade it to `version: 3`](references/reliability-and-recovery.md#repair-or-update-an-existing-test).

Replay with `e2e-execute` by name from the project root or by absolute `e2e_test_path`. From a terminal, use `argent e2e run <name>`. Select the intended target. For a fragment, establish its entry state before setting `prerequisiteAcknowledged: true`.

For step syntax, see [e2e YAML](references/e2e-yaml.md). Via MCP, call `get-skill` with `{"name":"argent-create-e2e","reference":"references/e2e-yaml.md"}`.

## Record a test

1. **Define the starting state and the evidence.** A standalone test launches its app. For a fragment, prepare the entry state and describe it in `executionPrerequisite`.
2. **Start before the first action.** Call `e2e-start-recording` with a fresh `name`, absolute `project_root`, and `udid` from `list-devices`. Keep the same device throughout. Reusing a name can discard a live recording or overwrite a client file.
   - Boot Chromium or Electron first. Recording attaches to that window. Save its path and arguments for replay. A browser booted with `browser` has no `launch:` form, so a test that starts in it is a fragment; tell the user rather than pointing `launch:` at the browser binary.
   - For a native Mac app, read [Mac e2e](references/macos-e2e.md) before acting. Record both the command and its Open or Save dialog (`tool: file-panel`) through `e2e-add-step`.
   - On HarmonyOS, check [supported steps](references/harmonyos-e2e.md) before recording. The runner has no UI tree.
   - Use `argent-targets` for specialized device setup. Vega supports TV tests. Apple TV and Android TV are unsupported.
3. **Record startup.** For a standalone test, send any startup `system-settings` before `launch:`, which restarts a native app with its data intact. Check the first usable screen. Reset leftover state with `when` if needed and verify the reset. To test persistence, leave and return or relaunch before checking the saved value.
4. **Choose a target** from `e2e-tree` or the last step's fresh `tree`. Prefer an app-defined ID, then stable text or a label, then a scope to a stable container. If nothing tells repeated matches apart, add [`index`](references/e2e-yaml.md#selectors) with the number the refusal lists. A [point tap](references/reliability-and-recovery.md#coordinate-fallback) comes last, with fresh normalized coordinates.
5. **Record one action or check at a time** in `e2e-add-step.step`. Use `e2e-add-echo` to name key transitions and expected results. Review `recorded`, `savedTo`, `resolved`, and warnings. If an unsaved step changes the app, restore and verify the last valid state with direct calls. After typing a secret, move off the field before inspecting the screen.
6. **Verify the outcome.** After navigation, use `await:` for a control unique to the destination. Wait for required data. If a tap resolves but nothing changes, check for a [toast or overlay](references/reliability-and-recovery.md#obscured-targets-and-persistent-overlays) intercepting it before retrying. To prove removal, check the same selector as `visible` before the action and `hidden` afterward. Check the collection itself for collection-wide absence.
7. **Record optional steps live.** Start while the guard holds. Repeat the same `when` tag on consecutive calls to stay in the block without rechecking, even after dismissal. Omit it to exit. See [conditional steps](references/e2e-yaml.md#conditional-steps) for nesting and platform guards. Keep required checks outside optional blocks.
8. **Record cleanup last** with `shutdown: true`. Group dependent steps under one guard so a failure stops that block. Get approval before deleting meaningful user data.
9. **Call `e2e-finish-recording` before editing or replaying.** Remove saved wrong turns and re-record missing actions or checks live. Review the starting state, selectors, transition checks, cleanup, and snapshot baselines.

### Example

After recording launch and the home check, send this `e2e-add-step` call, then change `step` to `"await: { visible: { id: settings-screen } }"` for the next call.

```json
{
  "name": "open-settings",
  "project_root": "/Users/dev/Notes",
  "udid": "DEVICE_ID",
  "step": "tap: { id: settings-tab }"
}
```

To return home during cleanup, send the last two steps below with `"shutdown": true` and `"when": "visible: { id: settings-screen }"`.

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

- `scroll-to: { target: { id: notifications } }` reveals a control. Use `swipe:` to test the gesture itself.
- `tap: { on: { id: row }, times: 2 }` double-taps or double-clicks. Wrap the target in `on` with `times`, `button`, or `modifiers`.
- `type: { into: { id: search }, text: Notes, submit: false }` types at the caret. Omit `submit: false` to press Enter. Use `{{secret:NAME}}` for credentials.
- To [replace text](references/e2e-yaml.md#replace-text-in-a-field), add `clear: true` to `type:`, then verify the value.
- `await:` polls for a change. `assert: { visible: { id: star, checked: false } }` checks current state with a short grace period. Use `await: { idle: true }` for stillness before an action or snapshot, `wait:` for elapsed time.
- For actions without a directive, put `tool` and `args` side by side in `e2e-add-step.step`, e.g. `{ tool: keyboard, args: { key: enter } }`. Omit the device ID from `args`. Scope `stop-all-simulator-servers` with `args.devices`. Call recording, discovery, and debugger tools directly.

## Verify the recording

After hand edits, run `argent e2e check <file>` with the intended vars. Replay the final file **twice consecutively** from the declared start with the same runner, inputs, and reviewed baselines. Count only uninterrupted successful runs where required branches, checks, and cleanup ran and warnings leave the evidence intact.

Restart the count after failure, error, cancellation, changes to the test or baselines, or manual state recovery. Recording, preflight, and baseline updates don't count. Report the file, replay command, pass count, prerequisites, and coordinate fallbacks.

## Read the matching reference

- Read [Visual checks](references/visual-checks.md) when recording, updating, or comparing snapshots.
- Read [Network checks](references/network-checks.md) when a request is part of the expected outcome.
- Read [Local scripts](references/local-scripts.md) for requested scripted setup, cleanup, or checks.
- Read [Suites](references/suites.md) when one test depends on state left by another.
- Read [Multi-device tests](references/multi-device.md) when one test drives two or more devices.
- Read [Reliability and recovery](references/reliability-and-recovery.md) when repairing a test or when the tool's diagnostic leaves a failure unresolved.
