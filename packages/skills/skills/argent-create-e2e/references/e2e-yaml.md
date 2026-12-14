# e2e YAML

- [File shape and launch](#file-shape-and-launch)
- [Selectors](#selectors)
- [Directives](#directives)
- [Checks and waits](#checks-and-waits)
- [Conditional steps](#conditional-steps)
- [Cleanup and composition](#cleanup-and-composition)
- [Vars](#vars)

## File shape and launch

`e2e-start-recording` creates the YAML with `version: 3` and `steps: []`. Pass `requires` in that call to constrain the platform or runtime kind. Send each YAML entry in `e2e-add-step.step`.

For a standalone test, record a leading `launch:`. Put `system-settings` before `launch:` when the app must start with those settings. An `echo`, script, output assertion, or a platform or output guard containing only allowed setup steps can also precede launch. For a fragment that assumes an entry state, pass `executionPrerequisite` to `e2e-start-recording`. An outer test whose leading `run:` chain reaches a launch typically cannot declare that prerequisite either.

```yaml
- launch: { native: com.example.notes, chromium: ../../app }
- launch: { ios: { app: com.example.notes, args: ["--demo"] } }
- launch:
    {
      ios: { app: com.example.notes, url: "notes://note/{{var:noteId}}" },
      android: { app: com.example.notes, url: "notes://note/{{var:noteId}}" },
    }
- launch: { chromium: { path: ../../app, args: ["--enable-feature-flag"] } }
```

The launch map accepts `native`, `ios`, `android`, `chromium`, `vega`, and `macos`. A platform entry overrides the whole `native` entry.

To start the test on a deep-linked screen, add `url` to an `ios`, `android`, or `native` entry, then `await` the target screen. The app gets it as its launch link, with no system prompt. `url` needs a scheme and takes vars, outputs, and `{{secret:NAME}}`; `app` and `args` stay literal. A run resolves and requires only the `url` of the entry its platform reads, so a var only another entry uses can stay unset; `e2e check` flags a `url` var as unset only when every entry uses it. Not on Mac apps, Vega, HarmonyOS, or Argent Cloud simulators. On an iOS simulator `args` combine with a custom-scheme `url`, not with an `http(s)` one. On Android an `https` link reaches the app without App Links verification. To send a link to the app while it runs (for example, the `Linking` `url` event instead of `getInitialURL()`), use a `tool: open-url` step after the launch. With no `bundleId`, it goes to the app the run launched (also by `tool: launch-app` or `tool: restart-app`) with no prompt and no restart when the app accepts the custom scheme (on an iOS simulator, only in a `version: 3` file); an `http(s)` link, an iOS `mailto`/`tel`/`sms`/`facetime`/`facetime-audio`/`maps` link, or a scheme the app does not accept, goes through the system. A physical iPhone cannot check the scheme, so any other custom scheme goes to the launched app. A fragment's step goes to the app the calling test launched, so record such a fragment after a launch. Remote iOS simulators use the `ios` entry. If Android needs a non-launcher activity, use `tool: restart-app` with `activity` in a fragment.

During Chromium or Electron recording, launch attaches to the window you booted. Replay can boot from the saved path and arguments. Copy them as used at boot. Relative paths resolve from the YAML file's directory. The app controls its window dimensions, which affect snapshot matching. On replay, a leading Chromium launch attaches when a device is explicitly selected. Later launches can start a fresh window.

For Vega, use `tool: tv-remote` and `tool: keyboard`, with focus or navigation checks. For a physical iPhone, name the connected phone explicitly at replay. For native Mac apps and HarmonyOS, read the matching `argent-targets` reference.

## Selectors

Use explicit maps. All supplied fields must match. `id` is an exact, case-insensitive match. Plain `text` and `role` match substrings without regard to case. Whitespace runs fold to one space in IDs and text. An unqualified Android ID can match a qualified resource ID. Prefer stable app IDs or labels that identify the control across the test's data and locales.

Use `text: { equals: <text> }` to match the element's whole label or value, ignoring case. It requires `version: 3` and accepts vars. `text: { matches: '<regex>' }` is case-sensitive, preserves whitespace, and rejects vars.

```yaml
- tap: { id: save-button }
- tap: { text: Delete, within: { id: profile-card } }
- tap: { id: row-delete, within: { id: task-row, has: { text: Fix login } } }
- assert: { visible: { role: Button, after: { text: Danger zone } } }
- tap: { role: Switch, next: { text: Wi-Fi }, checked: false }
```

`within` and `has` use visual frames. `after` matches followers in reading order. `next` selects the nearest matching follower and can reach a later row if the intended row has no match. Prefer `within` a stable row when that must fail. Scopes combine and nest, with at most six scope keys per selector. Use `any: true` only with a scope. A state field (`checked`, `selected`, or `disabled`) needs a target. `checked: false` matches an explicitly unchecked control.

Recorder action ambiguity and replay ranking differ. Check the returned match and narrow a selector when more than one control could take the action. Checks can match any qualifying element, and a text check reads the first visible match in reading order. Use the same specific target when an action and a check need to refer to one control.

The runner tree can include controls that `describe` omits. A cover can leave a node present but hidden. If the runner warns that it cut the tree, verify navigation with a visible element on the destination screen. For an absence check, reduce what the screen shows and repeat the check on a complete tree. Prefer IDs or full labels for the target and its scopes.

An app control wins over a keyboard key when both match. If the app button and the key both say Done, `tap: { text: Done }` targets the app button. Use the key's ID to target the keyboard. Conditions exclude keyboard elements. To check a key itself, use `tool: await-ui-element`. On an iOS simulator, an app element also wins over a notification banner; select a banner by text the app does not show. Unlike keys, conditions see banner text. For typed content, check the field's value using a `text` condition or an app validation marker.

## Directives

Each entry contains one directive. In a file, `when:` includes its child `steps:` in that entry; record its children with the [`when` tag](#conditional-steps). Quote text containing `:` or `#`, and quote numbers and booleans intended as text.

| Directive                 | Example or decision                                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launch`                  | `launch: com.example.notes`; add `url` to start at a deep link. See [launch forms](#file-shape-and-launch).                                                                            |
| `tap`                     | `tap: { on: { id: row }, times: 2 }` sends a double-tap or double-click. Put the selector or point under `on` when adding options.                                                     |
| `long-press`              | `long-press: { on: { id: note }, duration: 700 }`. Duration is in milliseconds.                                                                                                        |
| `swipe`                   | `swipe: { from: { id: note }, direction: left }`. The direction is the finger's travel. Supply exactly one of `direction`, `by`, or `to`.                                              |
| `type`                    | `type: { into: { id: query }, text: Notes, submit: false }`. Types at the caret and keeps the field's text. Enter by default. See [Replace text in a field](#replace-text-in-a-field). |
| `scroll-to`               | `scroll-to: { target: { id: advanced }, direction: down }`. Use `within` for a nested scroller and `from` to choose where its swipes begin.                                            |
| `pinch`                   | `pinch: { on: { id: map }, scale: 1.5 }`. Scale above 1 zooms in.                                                                                                                      |
| `rotate`                  | `rotate: { on: { id: canvas }, by: 90 }`. Positive degrees rotate clockwise. This is a touch gesture.                                                                                  |
| `fold`                    | `fold: half-open` or `fold: 120` on a foldable simulator or emulator. Recheck frames after a panel change.                                                                             |
| `system-settings`         | `system-settings: { appearance: dark }`. See [cleanup](#cleanup-and-composition) for restoring device settings.                                                                        |
| `await`, `assert`, `wait` | See [checks and waits](#checks-and-waits).                                                                                                                                             |
| `snapshot`                | See [Visual checks](visual-checks.md).                                                                                                                                                 |
| `run`                     | `run: login.yaml`. See [composition](#cleanup-and-composition).                                                                                                                        |
| `script`                  | See [Local scripts](local-scripts.md).                                                                                                                                                 |
| `when`                    | See [conditional steps](#conditional-steps).                                                                                                                                           |
| `echo`                    | `echo: Open Settings` adds context to the report.                                                                                                                                      |
| `tool`                    | `{ tool: tv-remote, args: { button: down, repeat: 3 } }`. Use the tool schema for its args.                                                                                            |

`tap`, `long-press`, and `type` do not scroll. `scroll-to` is a no-op if the target is already visible and uncovered. `swipe:` accepts exact `from` and `to` points. Its minimum `duration` is 150 ms, and it settles the UI around the gesture. Use `tool: gesture-swipe` for a touch gesture that needs a shorter duration or must bypass that settling. Record a check for the resulting state. A selector-less gesture can be dispatched with a warning during a tree outage. Its pass confirms dispatch, so check the resulting app state.

### Replace text in a field

Tap the field, send `{ tool: keyboard, args: { clear: true } }`, then `type:`. If `clear` fails, check that the tap focused the intended editable field. On a physical iPhone, `clear` deletes up to 100 characters before the caret. Verify that the field is empty before typing.

## Checks and waits

```yaml
- await: { visible: { id: settings-screen } }
- await: { hidden: { id: loading-spinner }, timeout: 15000 }
- assert: { exists: { id: notifications-toggle } }
- assert: { text: { in: { id: preference-status }, equals: Enabled } }
- await: { idle: true, stableFor: 400, timeout: 9000 }
- wait: 1000
```

`await` defaults to 7500 ms. `assert` has a 1000 ms grace period and accepts no `timeout`. The iOS simulator can wait longer for the Argent library if the check needs it. In a text check, choose exactly one of `contains`, `equals`, and `matches`. The regex form is case-sensitive. Use an anchored pattern for a full match.

`idle` is an `await:` condition that checks stillness using the tree and pixels. Its default budget is 7500 ms, with a default hold of 250 ms. A pass with a warning can mean stillness was unconfirmed. An unreadable tree can error the step. Use a selector to prove the screen's identity or the app's readiness. Use `idle` when the next operation depends on stillness.

## Conditional steps

```yaml
- when: { visible: { id: dismiss-intro } }
  steps:
    - tap: { id: dismiss-intro }
- await: { visible: { id: home-screen } }
```

The guard checks one UI condition, platform, or [output value](local-scripts.md). UI guards use the short assertion grace and accept no `timeout`. There is no `else`. A false guard skips the children on replay. An unreadable guard errors. If a child fails, earlier children may already have acted.

Record each child as its own call with the same `when` tag, `"when": "visible: { id: dismiss-intro }"`. The recorder reads the last entry of the list:

- A tag equal to the last entry's guard joins that block. The guard is not checked again, as on replay.
- Any other tag opens a new block after the last entry. The guard must hold now, or nothing runs and nothing is saved.
- A step without a tag goes after the last entry.
- A list of guards, outermost first, nests blocks: `"when": ["platform: ios", "visible: { text: Allow }"]`. The step goes down the last blocks while their guards match the list, joins the deepest match unchecked, and opens a block for each guard left. Only those new guards are checked. A shorter list leaves the inner blocks.

Guards compare by condition, not spelling. A `when:` block sent whole in `step` is refused when its guard does not hold. A platform guard for another platform saves the step without running it; `e2e-finish-recording` lists those blocks in `notRun`. Replay on that platform before calling the test done.

If the guarded state is hard to bring back, reset it before the call, for example by relaunching with cleared data. Keep required acceptance checks outside optional branches.

## Cleanup and composition

Cleanup steps execute during recording. `system-settings` supports local iOS simulators and Android emulators or devices, excluding TVs. Preserve `toolResult.restore` and review `toolResult.notes`. Use the restore map in a shutdown step. If you abandon the recording, restore the settings directly. Read settings with a direct `system-settings` call.

`run:` runs another YAML file inline and shares vars and output. Resolve relative paths from the containing YAML. A bare name can also resolve in the project's other e2e directory. A separate `tool: e2e-execute` run has its own execution and cleanup. Use a [suite](suites.md) for separate tests with ordered dependencies.

Locally, fragment cleanup recorded in the main list is typically deferred until the first shutdown action or finish. Over a link, it runs before the recorder call returns, so later recording steps cannot depend on state that cleanup undoes. Check the call's cleanup report. During replay, independent shutdown entries run even if an earlier cleanup entry fails. Cancellation can skip remaining cleanup. Inspect `shutdownFailed`.

Over a link, use a current CLI or MCP adapter for file-backed `run:` and `snapshot:` steps. Prefer regular files under `project_root`. The actual destination of a symlink must be in an allowed location and have a supported extension. For declared `tool:` file arguments, use absolute paths to PNG, YAML, or supported audio files such as WAV and MP3.

## Vars

Set ordinary test inputs with `e2e-start-recording.vars` or `e2e-set-vars` before recording steps that use them. Reference them as `"{{var:NAME}}"`. Supply a value or a fallback such as `"{{var:NAME ?? guest}}"`. Override defaults with `e2e-execute.vars` or `--var NAME=value`. For credentials, use secret placeholders and keep them out of selectors, logs, and expected text.
