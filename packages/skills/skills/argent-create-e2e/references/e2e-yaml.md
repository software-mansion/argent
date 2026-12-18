# e2e YAML

- [File shape and launch](#file-shape-and-launch)
- [Selectors](#selectors)
- [Directives](#directives)
  - [Gesture targets](#gesture-targets)
  - [Replace text in a field](#replace-text-in-a-field)
- [Checks and waits](#checks-and-waits)
- [Conditional steps](#conditional-steps)
- [Cleanup and composition](#cleanup-and-composition)
- [Vars](#vars)

## File shape and launch

`e2e-start-recording` creates `version: 3` and `steps: []`. Optional `requires: { platform: [ios, android], runtimeKind: mobile }` filters targets by both fields.

For a standalone test, record a leading `launch:`. Startup `system-settings`, echoes, scripts, output assertions, and platform or output guards containing only allowed setup can precede it. For a fragment, pass `executionPrerequisite` at recording start. Omit it if a leading `run:` chain launches the app.

```yaml
- launch: com.example.notes
- launch: { native: com.example.notes, chromium: ../../app }
- launch: { ios: { app: com.example.notes, args: ["--demo"] }, android: com.example.notes }
- launch: { native: { app: com.example.notes, url: "notes://note/{{var:noteId}}" } }
- launch: { chromium: { path: ../../app, args: ["--enable-feature-flag"] } }
```

Platform keys (`ios`, `android`, `chromium`, `vega`, `macos`) override the whole `native` entry. Remote iOS simulators use `ios`. For a non-launcher Android activity, use `tool: restart-app` with `activity` in a fragment.

To test a deep link at startup, set `url` in `ios`, `android`, or `native`. Follow `launch` with `await` for an element unique to the destination screen.

- Include a scheme. Use vars, script outputs, or `{{secret:NAME}}` only in `url`. Keep `app` and `args` literal.
- Supply vars for the selected entry even if `argent e2e check` passes. It flags a missing URL var only when every entry needs it.
- Use a local iOS/tvOS simulator, a physical iPhone, or Android except apksim. On Apple simulators, combine `args` and `url` only with a custom scheme and the Argent launch helper. Android targets the package directly, so the launch cannot verify App Links.

To test a running app, `await` its initial screen, send the link with `tool: open-url` and `args: { url: "notes://note/42" }`, then `await` the destination.

- Set `bundleId` to target an app for this link only. Physical iPhones require it for custom schemes.
- For custom schemes without `bundleId`, Android and local Apple simulators try the app from the last `launch`, `tool: launch-app`, or `tool: restart-app`. Record fragments after launch.
- The system chooses if no app was launched, the app was uninstalled, or it rejects the link. It also handles web links and, on Apple simulators, `sms` and `maps`.
- On Apple simulators, the calling test's version governs routing, even in fragments. Versions 1 and 2 leave app selection to the system when you omit `bundleId`.

On a local iOS simulator, a step can pass while an "Open in …?" prompt blocks the link. Version 3 reports a warning. Check the app name, then add `tap: { text: Open }` to open the link or `tap: { text: Cancel }` to cancel. If the link opens another app, switch to it with `tool: launch-app` before you check it.

Chromium and Electron recordings attach to the booted window. Save its path and arguments for replay. Relative paths resolve from the YAML directory. On replay, a leading launch attaches to an explicit device or boots from the saved path. Later launches can start a fresh window. Keep app window dimensions consistent for snapshots.

- Vega uses `tool: tv-remote` and `tool: keyboard` instead of touch directives. Check focus or navigation after input.
- Select a connected physical iPhone explicitly on replay.
- For native Mac apps, see [Mac e2e](macos-e2e.md). For HarmonyOS, check [supported steps](harmonyos-e2e.md) before recording.

## Selectors

Prefer explicit maps. All fields must match. A bare string (`tap: Save`) tries ID first, then text. `id` matches exactly. Plain `text` and `role` match substrings. All three ignore case. IDs and text collapse whitespace. Android IDs can omit the resource prefix.

```yaml
- tap: { id: save-button }
- tap: { text: { equals: Follow } }
- tap: { text: { matches: '^Order #\d+$' } }
- tap: { text: Delete, within: { id: profile-card } }
- tap: { id: row-delete, within: { id: task-row, has: { text: Fix login } } }
- assert: { visible: { role: Button, after: { text: Danger zone }, disabled: true } }
- tap: { role: Switch, next: { text: Wi-Fi }, checked: false }
- assert: { visible: { id: home-tab, selected: true } }
- assert: { exists: { any: true, next: { id: heading } } }
- tap: { text: Berlin Hauptbahnhof, index: 1 }
```

`equals` matches the whole label or value, ignores case, and accepts vars. `Follow` excludes `Following`. A `matches` regex preserves case and whitespace and rejects vars.

`within` finds a control inside a frame. `has` finds a frame containing a match. `after` matches followers in reading order. `next` picks the nearest matching follower, possibly in a later row. Use `within` to require the same row. Nest up to six scope keys per selector. Pair `any: true` with `within`, `after`, or `next`. Put `checked`, `selected`, or `disabled` inside the selector with a target. `checked: false` requires an explicitly unchecked control.

Narrow ambiguous actions when recording. Replay ranks matches and can choose a different control. A refused action lists its matches from 0. If no ID, text, or scope tells them apart, add `index: <number>` to the map selector. `index` counts on-screen matches in reading order, one per place (a row and the label inside it count once), so it shifts after a scroll or a data change. A scroll stops at a different place from run to run, so after one, count from a unique element: `{ text: Value, after: { text: Section D }, index: 2 }`. It counts what is on screen now, so wait for the list to finish loading before using it. It can't go in a scope or a `scroll-to` target. On an action that matches one element, the recorder drops it with a warning. If the refusal lists a covered or hidden match inside the element the action would press, `index` can't help: use a scope or a role, or first `await` the covered match with a selector that doesn't match the larger element. Without `index`, `visible` and `exists` accept any qualifying match, `hidden` requires no visible match, and a `text` check reads the first visible match in reading order. With `index`, a check judges only the match at that position.

The runner tree can include controls missing from `describe`. A covered control can satisfy `exists` and `hidden` together. On a cut tree, prove navigation with a visible destination control. Reduce what's on screen and repeat absence checks on a complete tree. Prefer IDs or full labels for targets and scopes.

Actions prefer app controls over matching keyboard keys and iOS simulator banners. Target a key by ID or a banner by text unique to it.

Use `await:` for [typed text](#replace-text-in-a-field) or app validation. `await:`, `assert:`, and `when:` see banners but ignore on-screen keys. To wait for a key itself, use its identifier from `describe` in a recorded step.

```yaml
- tool: await-ui-element
  args: { condition: visible, selector: { identifier: Done } }
```

## Directives

Send one entry as a YAML string in `e2e-add-step.step`. The leading dash is optional. Quote text containing `:` or `#` and numbers or booleans intended as text. Times are in milliseconds.

| Directive                 | Example                                                                          | Use                                                                                |
| ------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `launch`                  | `launch: com.example.notes`                                                      | [Start the app](#file-shape-and-launch), optionally with a deep link               |
| `tap`                     | `tap: { on: { id: row }, times: 2 }`                                             | Double-tap or double-click. Use `on` with options.                                 |
| `long-press`              | `long-press: { on: { id: note }, duration: 700 }`                                | Hold up to 10000 ms                                                                |
| `swipe`                   | `swipe: { from: { id: note }, direction: left }`                                 | Finger travel. See [variants](#gesture-targets).                                   |
| `type`                    | `type: { into: { id: query }, text: Notes, clear: true, submit: false }`         | Taps, types, presses Enter unless `submit: false`. `clear: true` replaces old text |
| `scroll-to`               | `scroll-to: { target: { id: advanced }, within: { id: list }, direction: down }` | Reveal a target. Optional `from` sets the swipe start.                             |
| `pinch`                   | `pinch: { on: { id: map }, scale: 1.5 }`                                         | Above 1 zooms in                                                                   |
| `rotate`                  | `rotate: { on: { id: canvas }, by: 90 }`                                         | Two-finger gesture, positive degrees clockwise                                     |
| `fold`                    | `fold: half-open` or `fold: 120`                                                 | Foldable simulator or emulator. Recheck frames.                                    |
| `system-settings`         | `system-settings: { appearance: dark }`                                          | [Restore in cleanup](#cleanup-and-composition)                                     |
| `await`, `assert`, `wait` | [Checks and waits](#checks-and-waits)                                            | Poll, check now, or pause                                                          |
| `snapshot`                | `snapshot: settings`                                                             | [Visual checks](visual-checks.md)                                                  |
| `run`                     | `run: login.yaml`                                                                | [Run inline](#cleanup-and-composition)                                             |
| `script`                  | `script: { path: ../../scripts/seed.mjs }`                                       | [Local scripts](local-scripts.md)                                                  |
| `when`                    | [Conditional steps](#conditional-steps)                                          | Guard a block                                                                      |
| `echo`                    | `echo: Open Settings`                                                            | Label a report step                                                                |
| `tool`                    | `{ tool: tv-remote, args: { button: down, repeat: 3 } }`                         | Put `args` beside the tool name. Omit `udid`.                                      |

### Gesture targets

`tap`, `long-press`, and `type` don't scroll. `scroll-to` does nothing if the target is already visible and uncovered. Use a selector or normalized point (0 to 1) for `tap`, `long-press`, `from`, and `to`. Mac-only click options appear in [Mac e2e](macos-e2e.md#pointer-actions).

```yaml
- tap: { x: 0.25, y: 0.6 }
- swipe: left
- swipe: { by: { y: -0.4 }, duration: 600 }
- swipe: { from: { id: handle }, to: { id: drop-zone }, momentum: false }
- scroll-to: { target: { id: end }, from: { x: 0.5, y: 0.75 } }
```

Specify exactly one of `direction`, `by` (signed screen fractions), or `to`. `momentum: false` suppresses the fling, so a list moves the same distance on each run. `swipe` takes 150 to 10000 ms and settles the UI around the gesture. Use `tool: gesture-swipe` for shorter touch gestures or to bypass settling. On Chromium and Mac, swipes drag and two-finger gestures fail. Verify the resulting state, especially if a point gesture warns that the tree was unavailable.

### Replace text in a field

`clear: true` empties the `into` field after focusing it, then types. The step fails without clearing if another field keeps focus (not checked on a physical iPhone).

```yaml
- type: { into: { id: search }, text: Notes, clear: true, submit: false }
- await: { text: { in: { id: search }, equals: Notes } }
```

Avoid fixed backspace counts. If `clear` fails, check that `into` names the editable field itself. On a physical iPhone, `clear` deletes at most 100 characters before the caret without verification. Verify the value after typing. Check the displayed text including any label, or use app validation for secure fields.

## Checks and waits

```yaml
- await: { visible: { id: settings-screen } }
- await: { hidden: { id: loading-spinner }, timeout: 15000 }
- assert: { exists: { id: notifications-toggle } }
- assert: { text: { in: { id: preference-status }, equals: Enabled } }
- await: { text: { in: { id: summary }, contains: Notes } }
- assert: { text: { in: { id: count }, matches: '^\d+ results$' } }
- await: { idle: true, stableFor: 400, timeout: 9000 }
- wait: 1000
```

`await` defaults to 7500 ms. `assert` has a 1000 ms grace period and rejects `timeout`. An iOS simulator can wait longer for the Argent library. Choose one text comparator. `contains` and `equals` ignore case. `matches` is case-sensitive. Anchor a regex for a full match.

`idle` waits for the tree and pixels to stabilize for 250 ms by default. A warning can mean stillness was unconfirmed. An unreadable tree can fail the step. Prove screen identity and data readiness separately.

## Conditional steps

Record each child with the `when` parameter, for example `{"step":"tap: { id: dismiss-intro }","when":"visible: { id: dismiss-intro }"}` alongside the recording identifiers. In the file, `steps` sits beside `when`.

```yaml
- when: { visible: { id: dismiss-intro } }
  steps:
    - tap: { id: dismiss-intro }
- await: { visible: { id: home-screen } }
```

- A guard checks one UI condition (assertion grace, no `timeout`), platform, or [output value](local-scripts.md). A false guard skips its block on replay. There's no `else`. An unreadable guard fails the step. A failed child leaves earlier actions in effect.
- Consecutive equal guards join the last block without rechecking. The recorder compares parsed conditions. Use distinct guards for independent optional actions. Restore the guarded state before opening a block or the recorder skips the step without saving it. A whole `when` block in `step` also requires a true guard.
- Nest outermost first with `"when": ["platform: ios", "visible: { text: Allow }"]`. Only new guards are checked. Shorten the list to leave inner blocks or omit `when` to exit all.
- A guard for another platform saves steps without running them. Check `e2e-finish-recording.notRun` and replay on that platform before reporting success.

## Cleanup and composition

Cleanup steps execute during recording. `system-settings` supports local iOS simulators and Android emulators or devices, excluding TVs. Preserve `toolResult.restore` and review `toolResult.notes`. Use the restore map in a shutdown step. If you abandon the recording, restore the settings directly. Read settings with a direct `system-settings` call.

`run:` runs another YAML file inline and shares vars and output. Resolve relative paths from the containing YAML. A bare name can also resolve in the project's other e2e directory. A separate `tool: e2e-execute` run has its own execution and cleanup. Use a [suite](suites.md) for separate tests with ordered dependencies.

Locally, fragment cleanup recorded in the main list is typically deferred until the first shutdown action or finish. Over a link, it runs before the recorder call returns, so later recording steps cannot depend on state that cleanup undoes. Check the call's cleanup report. During replay, independent shutdown entries run even if an earlier cleanup entry fails. Cancellation can skip remaining cleanup. Inspect `shutdownFailed`.

Over a link, use a current CLI or MCP adapter for file-backed `run:` and `snapshot:` steps. Prefer regular files under `project_root`. The actual destination of a symlink must be in an allowed location and have a supported extension. For declared `tool:` file arguments, use absolute paths to PNG, YAML, or supported audio files such as WAV and MP3.

## Multi-device tests

For one test across devices (for example two chat users), declare `devices:` with two or more names, each with `requires`-shaped requirements (`{}` for any), and put each device's steps in top-level `device: <name>` blocks. A name can have several blocks. Needs `version: 3`; no top-level `requires`.

```yaml
version: 3
devices:
  alice: { platform: ios }
  bob: { platform: android }
steps:
  - device: alice
    steps:
      - tap: { text: Send }
  - device: bob
    steps:
      - await: { visible: { text: Hello }, timeout: 10000 }
  - device: alice
    steps:
      - await: { visible: { text: Read } }
```

Steps that need no device (`echo`, `wait`, `script`, output checks) may sit outside blocks; a cleanup tool such as `stop-all-simulator-servers` goes in a block. Blocks run in file order; on the receiving device, use `await` with a `timeout`.

The recorder writes one device: record each part, then combine them by hand. Delete the part files after, or a directory run also runs them alone. Run with `--device <name>=<id>` for every name (`device_map` on `e2e-execute`). An unbound name whose first block starts with a Chromium or Mac `launch` gets that app; any other takes the first free booted device that meets its requirements, in `devices:` order. Snapshot keys do not include the device: two devices of one platform and screen size share a snapshot name's key, and the second capture fails. Give each device its own snapshot names.

## Vars

Set ordinary test inputs with `e2e-start-recording.vars` or `e2e-set-vars` before recording steps that use them. Reference them as `"{{var:NAME}}"`. Supply a value or a fallback such as `"{{var:NAME ?? guest}}"`. Override defaults with `e2e-execute.vars` or `--var NAME=value`. For credentials, use secret placeholders and keep them out of selectors, logs, and expected text.
