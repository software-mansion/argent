# Live authoring

Read this file before creating or changing an e2e test. Send each step through the recorder in its final form.

- [Live authoring](#live-authoring)
  - [Recorder contract](#recorder-contract)
  - [Start in the correct order](#start-in-the-correct-order)
    - [iOS, Android, and Vega standalone tests](#ios-android-and-vega-standalone-tests)
    - [Chromium standalone tests](#chromium-standalone-tests)
    - [Fragments](#fragments)
  - [Record the first walkthrough](#record-the-first-walkthrough)
    - [Record identity, then readiness, after every navigation](#record-identity-then-readiness-after-every-navigation)
    - [Record absence in three steps](#record-absence-in-three-steps)
    - [Taps](#taps)
    - [Typing](#typing)
    - [Scrolling and swiping](#scrolling-and-swiping)
    - [Live waits and checks](#live-waits-and-checks)
    - [Network capture](#network-capture)
    - [Wrong turns](#wrong-turns)
  - [Finish](#finish)
  - [Worked example](#worked-example)
  - [Blocking audit](#blocking-audit)
  - [Replay](#replay)

## Recorder contract

In `e2e-add-step`, the top-level `name` identifies the recording. A `run: <name>.yaml` step names a sibling test in the same folder.

Over a link, `e2e-add-step` refuses a call whose step a replay over the same link rejects, and runs nothing. It also refuses an `e2e-execute` call whose test does not pass. That test can have changed the device before it stopped. In both cases the recorder records no step. See [Replay](#replay) for the steps that a replay over a link rejects.

Obey these lifecycle rules:

1. Give each concurrent recording its own device and a name unique to the task. A start on a device that another live recording holds is refused. Another caller can also take over the same `name` + `project_root` pair without an ownership check. The pair is keyed by the file the filesystem resolves to, not the spelling you passed, so a differently-cased name or a symlinked `.argent/e2e` collides too. That collision is reported: the second start says `restarted`, and the first recording's next call fails naming both spellings.
2. Treat `e2e-start-recording` as destructive. It truncates the named YAML even when it holds a finished or committed test. `restarted` reports only a displaced live take.
3. If a call says the recording is inactive, do not restart under that name. The completed take can still be on disk. Copy it aside or record under a fresh name.
4. Send each step as YAML: `e2e-add-step { name, project_root, udid, step: "tap: { id: save }" }`. The step runs on `udid` with the code of a replay and is saved only when it passes. Read `recorded`, `resolved`, `warning`, and `tree` after each step. Send `tree: false` to skip the tree. If `recorded` is absent, nothing was saved and the file did not change: read `message`, correct the step, and send it again. If the message says that the step changed the screen before it failed, read the `tree` in the answer. Then bring the screen back with direct tool calls, not `e2e-add-step`, before the next step. The `command` form is removed. To see the whole file mid-recording, read it at `savedTo`. A `null` `savedTo` means only the write on your side failed: the step is still in the recording, the next step rewrites the whole file, and `e2e-finish-recording` returns `e2eTestFile` regardless.
5. Edit the YAML only after `e2e-finish-recording`.
6. Set vars with `e2e-start-recording.vars` or call `e2e-set-vars` directly before recording steps that use them. For a fragment that expects a caller's var, set a recording default or add a fallback. See [Vars](e2e-yaml.md#vars) before adding references to the YAML.

## Record cleanup after the main steps

Pass `shutdown: true` to `e2e-add-step` or `e2e-add-script` for cleanup. Use the same flag on `e2e-add-echo` to label it. Actions and scripts run during the call. Check the `recorded` line for the `shutdown` prefix before continuing.

A fragment recorded as `run:` in the main list usually defers cleanup until the first shutdown action or script, or until `e2e-finish-recording`. Over a link, its cleanup runs at the end of the same call, so later steps cannot use the state that the cleanup undid. Read `fragmentShutdown` and the call message before assuming cleanup passed. If the call was cancelled, finish the recording or retry the shutdown call to run queued cleanup.

Save `toolResult.restore` from the recorded `system-settings` change. Check `toolResult.notes` for side effects and values the tool cannot restore. If the map has entries, record a `system-settings:` step with the saved map and `shutdown: true` after the last main step. If you abandon the recording, apply the map with a direct `system-settings` call.

If a `run:` step fails, its fragment's cleanup runs in the call: read the message. See [Shutdown](e2e-yaml.md#shutdown) for replay order.

## Start in the correct order

### iOS, Android, and Vega standalone tests

1. Call `e2e-start-recording` with the device `udid` before launching or touching the app. The recording holds the device until `e2e-finish-recording`; send every step to it.
2. If the test needs a device setting, record a `system-settings:` step before the launch. Use a local iOS simulator or an Android emulator or device, excluding TVs. Read settings outside the recorder and [record cleanup after the main steps](#record-cleanup-after-the-main-steps).
3. Record `launch: <app id>`. Follow the [rules for setup before launch](e2e-yaml.md#file-shape-and-test-type).
4. Record an `await:` step for the real first screen immediately after the launch.

A launch that needs an Android `activity` is a raw `tool: restart-app` step, and therefore makes a fragment. On iOS, pass launch arguments as `launch: { native: <app id>, ios: { app, args } }`.

Do not use splash content as a selector or landmark. Wait for the first real screen.

On iOS, direct `launch-app` and `restart-app` calls both give a runner tree.

### Chromium standalone tests

**The app sets the window size; no boot argument overrides it.** Electron ignores `--window-size`: the size comes from the app's own `BrowserWindow` options, and Argent never resizes the window. Boot a fresh target with `boot-device` and `electronAppPath`, then take one `screenshot` and record its pixel dimensions: that capture size is the snapshot device class ([E2E YAML: Snapshots](e2e-yaml.md#snapshots-and-cli-runs)) and must match when CI replays. If the app sizes its window from host or session state, say so in the report.

After boot, start the recorder before the first in-app action. Send the launch as the first step line, then the first-screen wait:

```text
launch: { chromium: { path: ../../app, args: ["--enable-feature-flag"] } }
```

The step attaches to the window you booted. It does not restart the app, and it does not check the path or the arguments. A replay boots the app from them, so copy the boot path and arguments exactly. Omit `args` when the boot passed none. A relative path resolves from the folder of the test.

### Fragments

Stage the entry state before recording. Then start with a precise `executionPrerequisite` that names UI, account, and platform state. Do not store a device id. Start recording before the fragment's first interaction.

## Record the first walkthrough

For Vega, first read [E2E YAML: Composition and platform limits](e2e-yaml.md#composition-and-platform-limits). Vega is remote-driven and does not use touch gestures.

Reach each screen through the app's UI. Do not replace tested navigation with `open-url`. Starting the app is not navigation.

For every action:

1. **Discover without mutation.** Read `e2e-tree`: it is the tree that the runner uses. Copy ids and texts from it. Use `screenshot` to see the screen. Use `describe` only to find the frame of a control that is not in `e2e-tree`, for a point tap. Do not record discovery or `debugger-*` calls: `port` is not a device-bind key, so a recorded one replays against whatever Metro owns that port.
2. **Choose a durable target.** Prefer a stable id, then stable text or an accessibility label. On Android React Native, use `debugger-component-tree` for ids that trimmed accessibility output omits.
3. **Add an echo.** Name the current state, action, and expected outcome before the action can fail.
4. **Send the step through `e2e-add-step`** as YAML in `step`. Read `recorded`, `resolved`, and `warning` immediately.
5. **Check immediately.** Record outcome checks when their states first appear. After navigation, record identity, then readiness.

### Record identity, then readiness, after every navigation

1. Record `await: { visible: ... }` on an element unique to the destination.
2. If a specific control marks application readiness, record another visible wait on that control before the next action.
3. Record `await: { idle: true }` after the identity check.

A shared tab bar, source element, or positional id does not prove navigation. `idle` cannot identify the screen or prove application data is ready. Keep the control wait because asynchronous loading can continue after stillness. If the screen intentionally moves, disclose it and gate the next action on a stable element. Read [E2E YAML: Prove a navigation](e2e-yaml.md#prove-a-navigation-identity-then-readiness) for the directive semantics.

### Record absence in three steps

Use the same stable selector for both checks:

1. Record it as `visible`.
2. Record the action that removes it.
3. Record it as `hidden`.

Without step 1, `hidden` also passes for a typo or an element that never existed. A role-only or regex-only first locator does not establish a specific element.

### Taps

Read the element's id or text from `e2e-tree`, then record `tap: { id: ... }` or `tap: { text: ... }`. When other elements match the text as exactly, the step is not recorded and the answer lists them: add a scope, such as `tap: { text: Edit, within: { id: card-grace } }` or `tap: { text: Follow, next: { text: alice.bsky } }`. `resolved` in the answer shows the element each selector matched: check it is the one you meant. A `role` alone matches as a case-insensitive substring, so a replay screen with a second control of that role can win the [ranking](e2e-yaml.md#the-runner-tree-and-e2e-tree). A point tap (`tap: { x: 0.5, y: 0.82 }`) is the last choice: use it only through the [coordinate fallback gate](reliability-and-recovery.md#coordinate-fallback-gate). A tap on an element under a sheet, a scrim, or the on-screen keyboard fails with the cover's name: record the dismissal of the cover first. Do not anchor on data, such as a username: choose a stable anchor before you send the step.

Record text with a `type:` step, never with taps on the letter keys of the on-screen keyboard. Some platforms expose the keyboard as one large node, so a key tap can replay on the wrong key while reporting success.

### Typing

Record `type: { into: <selector>, text: ... }`. It taps the field, types the text, and presses Enter unless `submit: false`. Record a check of the complete value, such as `assert: { text: { in: <field>, equals: ... } }`, or an app validation marker.

**Never call `describe`, `e2e-tree`, or `screenshot` on a non-secure field you just filled from `{{secret:…}}`.** Only a password field is redacted; a plain text input hands the resolved value back into your context, and an API key or token typed into one is the ordinary case. Submit or navigate away first, then verify the resulting screen.

If characters are lost, restore the field with direct calls. Do not record a duplicate typing step. The `type:` focus wait never fails the step, so keep the committed-value check. Store credentials as `{{secret:NAME}}`. Never record a literal credential.

### Scrolling and swiping

- To bring an element into view, send `scroll-to:` with a selector.
- For a swipe that is the gesture under test - swipe-to-dismiss, paging a carousel, revealing a row action - send `swipe:`. Put `from` on the gesture's **subject** (the card being dismissed, the row being revealed), not on the content under the finger.
- Send a raw gesture as a `tool:` step only for what `swipe` does not express: an edge swipe (system back), a multi-touch `gesture-custom`, or exotic velocity control.

For every raw gesture step, add an echo and a recorded result check.

### Live waits and checks

Record each wait and check as an `await:` or `assert:` step. The step reads the runner tree, as a replay does. A wait that does not hold is not saved: the message gives the reason, and the file does not change. Do not use a direct `await-ui-element` call as a check of the test: it reads the `describe` tree.

A stale `hidden` whose selector matches nothing replays as a silent pass: the unfalsifiable gate that [Record absence in three steps](#record-absence-in-three-steps) exists to prevent. Never proceed as though the gate passed.

### Network capture

On iOS simulators, Android, Mac apps, and Chromium, use `e2e-add-step` to record `network-capture-start`, the action, `await-network-request`, and `network-capture-stop` in that order. Put capture start after launch and the first-screen wait. A start before `launch:` makes the test a fragment. Use [Inspect network requests](../../argent-metro-debugger/SKILL.md#inspect-network-requests) for platform setup.

- Use `absent: true` for a check that should fail on a match. Keep start before the action to catch requests the action sends. For later traffic only, record the action first and allow any earlier native requests to reach capture before starting a new window.
- When recording a URL, body, or header comparison against a secret, use `{{secret:NAME}}` in the step.
- Keep the wait as a raw `tool:` step. A log listing can pass with an empty log. On Android, capture can slow the app: start just before the action and stop right after the wait. When collecting several related requests, stop after the last check.
- If the recorder reports `NETWORK_CAPTURE_NOT_STARTED`, record the missing start, then repeat and record the action and the wait. Replay only uses recorded steps.
- If a wait step is not recorded because it is `unmet`, inspect `toolResult.nearMisses` for a missing match or `toolResult.match` for a forbidden request. For `unreadable`, restore capture from the result's notes and record a new window with the action and wait. Record a new wait if cancelled. Remove superseded steps after `e2e-finish-recording`.
- On replay, verify the relevant layer's `armed` and `reason` in the start and stop results. On Chromium, stop can report `armed: false` even when there was no window. If a failed step skips the stop, stop capture before replaying.

On Vega, call `view-network-logs` before the action to start JavaScript capture. Read the log again after the action to inspect the requests. `await-network-request` is unavailable on Vega.

A recorded `tool:` step keeps its `bundleId` on every platform. If app IDs differ, restrict the test with [`requires:`](e2e-yaml.md#file-shape-and-test-type) and record a test for each platform.

### Wrong turns

If a saved step did the wrong thing, stop immediately. Restore the last valid screen with direct MCP calls, not `e2e-add-step`. Continue only from verified state. Remove the bad step after finishing. If recovery changed or skipped meaningful behavior, re-record that portion live.

## Finish

Call `e2e-finish-recording`, then read the saved YAML. It holds the steps as you sent them. Before the first replay, change it only to remove wrong or superseded steps, or to reword an echo. If a step or check is missing, record the affected span again as [Correct the smallest justified unit](reliability-and-recovery.md#correct-the-smallest-justified-unit) says. Do not add remembered behavior directly to YAML.

Send a raw `tool:` step only when no directive expresses the action. Examples include a point-anchored or panning pinch, an edge swipe or one with exotic velocity control, or a rotation with a tested start angle, radius, pivot, duration, or speed. Keep screenshots for human evidence. Use `snapshot:` for automated visual comparison. Read [E2E YAML](e2e-yaml.md) for syntax.

## Worked example

`TEST` below abbreviates `name: "open-settings", project_root: "/Users/dev/AcmeNotes"`. Repeat both fields in every call.

```text
e2e-start-recording { TEST, udid: "ABC" }
e2e-add-echo { TEST, message: "Restart Acme Notes. Expect Home" }
e2e-add-step { TEST, udid: "ABC", step: "launch: com.acme.notes" }
e2e-add-step { TEST, udid: "ABC", step: "await: { visible: { id: home-screen } }" }
e2e-add-step { TEST, udid: "ABC", step: "await: { idle: true }" }
e2e-add-echo { TEST, message: "On Home. Open Settings" }
e2e-tree { udid: "ABC" }
# the tab bar lists: Button "Settings" id=settings-tab
e2e-add-step { TEST, udid: "ABC", step: "tap: { id: settings-tab }" }
e2e-add-step { TEST, udid: "ABC", step: "await: { visible: { id: settings-screen } }" }
e2e-add-step { TEST, udid: "ABC", step: "await: { idle: true }" }
e2e-finish-recording { TEST }
```

The saved file holds the same steps (shown here in flow style):

```yaml
version: 2
steps:
  - echo: Restart Acme Notes. Expect Home
  - launch: com.acme.notes
  - await: { visible: { id: home-screen } }
  - await: { idle: true }
  - echo: On Home. Open Settings
  - tap: { id: settings-tab }
  - await: { visible: { id: settings-screen } }
  - await: { idle: true }
```

## Blocking audit

Run these checks before replay:

```text
# Weak targets: coordinates, raw gestures, role-only selectors
rg -n '(\{ *x:|^ +(x|centerX|fromX|toX):|gesture-(tap|swipe|scroll|drag|pinch|rotate|custom))' .argent/e2e/<name>.yaml
rg -n -B2 '^ +role:' .argent/e2e/<name>.yaml
# Stored device ids
rg -n '(udid|device_id)' .argent/e2e/<name>.yaml
# Positional ids and loose condition selectors
rg -n '(-selector-\d+|selector-\d+\b)' .argent/e2e/<name>.yaml
rg -n '(visible|hidden|exists) *: *["'"'"'A-Za-z0-9]' .argent/e2e/<name>.yaml
# Fixed waits and skipped navigation
rg -n '^\s*- wait:|open-url' .argent/e2e/<name>.yaml
```

The condition grep matches a condition key with a scalar after it (`visible: Save`) and not `visible:` opening a map. Recorder output is always block style, so both forms are one line below their `await:`/`assert:`. It covers `when:` guards too, which take the same loose fallback.

Resolve every hit and confirm:

- Every element action uses a stable selector unless the fallback gate cleared and documented it.
- **No `role:` stands as the only key under a `tap:`/`long-press:`.** Add an id, a text, or a scope. A `role:` beside another field or a scope (`has`, `within`, `after`, `next`) needs no defence.
- No raw gesture seeks an element. Use `scroll-to` for that.
- No device id or literal credential remains.
- Every selector-bearing condition uses an explicit selector map without positional or data-derived values.
- Every fixed wait has an echo and a following hard check. Prefer a condition or `idle`.
- No `open-url` replaces tested navigation.
- Every snapshot is intentional, deterministic, and non-mutating, and you examined its baseline.
- The standalone launch and real first-screen gate are present.
- Every screen change has a destination-only identity check and an `idle` readiness check (`await: { idle: true }`). Record a missing one live on the restored screen.
- Every `hidden` check follows a `visible` check on the same stable selector and the removing action. A proven containing screen is not a substitute, because it is no evidence the selector itself ever resolved.

## Replay

Run `e2e-execute` on the complete YAML with the absolute project root. For a fragment, verify its prerequisite before setting `prerequisiteAcknowledged: true`.

Over `argent link` or `ARGENT_TOOLS_URL`, the client uploads the test and the files its steps need. `e2e-execute`'s description lists what travels and which steps a linked run rejects (`script:`, recording tools, directory, app or output-directory arguments such as `reinstall-app`'s, relative or non-`.png`/`.yaml` file arguments, file paths built from several arguments). Beyond that list:

- Keep every file a step needs (`run:` fragments, tests named by `tool: e2e-execute`, `.png`/`.yaml` arguments such as `screenshot-diff`'s `baselinePath`) as a real file under `project_root`, its `.argent/e2e/` or `.argent/flows/`, or beside the test file, not behind a symlink to another place. Otherwise the step reports `error` when it runs, after the earlier steps acted.
- A `tool: e2e-execute` step works over a link only with `name` and an absolute `project_root` without a `..` segment. Spell `name` in the letter case of its file.
- A `baseline not written` line in the report means that the client did not save that baseline: fix the reason in the line and run again.
- The tool-server rejects unsupported steps before the first step, listing each with the reason; a fragment or test that does not exist fails only when its step runs. Run a test that needs a rejected step with no link and no `ARGENT_TOOLS_URL`, on the computer that runs the tool-server.

Manual rescue invalidates the pass. An `errored` step was never evaluated: an `idle` wait whose tree source could not be read, a step that threw, an unresolvable `run:` target, or a `launch:` that did not start the app. Read the reason: most name the environment, but a failed `launch:` is a verdict about the app. Unconfirmed focus is not in this class at all: the replay focus poll has no failure return, so a `type:` step whose focus was never confirmed is scored a **pass**, and only the value check after typing catches it.

**A passing step that carries a `warning` is a finding, not noise.** `await: { idle: true }` raises [six different warnings](e2e-yaml.md#idle-readiness) and they do not share one meaning or one repair. No report separates intended motion from a load that never finished. Read which one it is, look at that screen, disclose what you found, and confirm the following step targets a stable element rather than stillness.

A [selector-less gesture](e2e-yaml.md#directives) warns in a different shape: it dispatched blind during a tree-source outage, so the green says only that the gesture was sent. Restore the source. On iOS, do what the quoted error says. Accept it only where the app serves no tree at all.
