# E2E YAML

Read this reference when polishing, composing, or manually reviewing an e2e test.

- [E2E YAML](#e2e-yaml)
  - [File shape and test type](#file-shape-and-test-type)
    - [Old e2e tests](#old-e2e-tests)
  - [Selectors](#selectors)
    - [The runner tree and `describe`](#the-runner-tree-and-describe)
    - [Relational scopes](#relational-scopes)
  - [Directives](#directives)
    - [`swipe`](#swipe)
  - [Verification conditions](#verification-conditions)
  - [Prove a navigation: identity, then readiness](#prove-a-navigation-identity-then-readiness)
    - [`idle` readiness](#idle-readiness)
  - [Optional divergences](#optional-divergences)
  - [Composition and platform limits](#composition-and-platform-limits)
  - [Local scripts](#local-scripts)
  - [Snapshots and CLI runs](#snapshots-and-cli-runs)
    - [Suites](#suites)
  - [YAML safety](#yaml-safety)

## File shape and test type

```yaml
steps:
  - launch: com.example.app
  - await: { visible: { id: home-screen } }
  - await: { idle: true }
```

A standalone e2e test starts with `launch:`, optionally preceded by `echo`, `script`, output assertions, or `system-settings`. A `when` block with a platform or output guard can also precede launch if all its nested steps qualify. Omit `executionPrerequisite` and put the named start state in a leading echo.

A leading `run:` does not classify the outer test as standalone, but the runner still follows the chain to the launch it reaches, and on Chromium that launch boots the app before step 1. A test whose `run:` chain reaches a launch is refused an `executionPrerequisite` too: parse accepts the file, then the run rejects it. The one exception is a run pinned to a Chromium instance you brought to the required state yourself (`--device chromium-cdp-<port>`), where that leading launch only attaches.

A fragment reaches no leading launch, by its own step or through a `run:` chain, and can declare:

```yaml
executionPrerequisite: User is signed in and viewing Settings
steps: []
```

The recorder also writes `version: 2`, the file format version. Keep it. A file without it is version 1, and a version newer than the installed Argent reads is refused. Do not change the version of an existing file only to replay it: Argent runs each version as it was recorded (see [Old e2e tests](#old-e2e-tests)).

E2E tests never store a device id. The runner binds the device. `launch:` restarts the process but does not clear app, account, or backend data.

The one exception is a device _scope_ rather than a target: `stop-all-simulator-servers`' `devices` list **is** kept in the YAML, because without it the step means the machine-wide sweep and would tear down devices other agents are mid-session on. Replay rebinds a recorded scope only when you pass `device` explicitly: an auto-detected device would retarget the teardown at a device the test never named. So the recorded ids are what run when you replay without `device`; on another host they reap nothing and come back in `unmatched`, so re-record the cleanup test there or pass `device`. A step that recorded no scope is narrowed onto the run's device **only when the run resolved one**. A cleanup test whose only step is that teardown needs no device, so with none or several booted it resolves none, replays as the machine-wide sweep, and still reports a pass. Record the scope, or pass `device` at replay, whenever the sweep must stay confined.

A top-level `requires:` block limits the targets a test runs on: `platform` (`ios`, `android`, `chromium`, `vega`, or a list; `ios` covers a remote simulator) and `runtimeKind` (`tv` or `mobile`). Add it for a platform-specific or TV-specific scenario. A directory run skips a test whose target does not match; a `run:` fragment that does not match fails its step.

### Old e2e tests

A file without `version`, or with `version: 1`, is an old e2e test. On an iOS simulator, an old e2e test resolves its selectors on the view hierarchy of the app, not on the `describe` tree. A selector that you record or copy from `describe` can miss there. With a landscape or upside-down UI, its `tap`, `long-press`, `swipe` and `tool:` coordinates also use the portrait axes of the screen, not the UI as the user sees it. The other rules that came with `version: 2` do not apply to its steps either, also in the `run:` fragments that it runs, for example the whitespace rule for `id` and `text`, the `AXSwitch` role of a toggle, the text-field rules of `matches` and the on-screen keyboard rules. A `tool:` step runs the tool itself, so `tool: await-ui-element` still reads the `describe` tree. As a `run:` fragment of a `version: 2` e2e test, an old e2e test gets the tree and the rules of that test, but keeps its own coordinates.

To replay an old e2e test, do not change it. To change an old e2e test, edit the YAML manually:

1. Set `version: 2` as the first line. Change the `version: 1` line, or add the line if the file has no `version` key. Two `version` lines make the file invalid.
2. Replay the e2e test.
3. Replace each selector that fails with a selector from `describe`. If the test ran in a landscape or upside-down UI, also replace its `tap`, `long-press`, `swipe` and `tool:` coordinates with ones from `describe`. Then replay again.

Do not add recorded steps to an old e2e test that does not have `version: 2`.

## Selectors

Use values that meet the [stable-selector definition](../SKILL.md#stable-selectors). Always write explicit maps:

```yaml
{ id: save-button }
{ text: Save }
{ role: button }
{ id: settings-row, text: Notifications }
```

All provided fields must match. `id` is exact and case-insensitive. `text` and `role` are case-insensitive substrings. A run of whitespace, including a no-break space, matches one space in `id` and `text`. An unqualified Android id also matches its qualified resource id. `identifier` is accepted as an alias, but `id` is canonical. Never author a bare string. It is loose shorthand that tries id before text.

Use single quotes for anchored, case-sensitive regexes:

```yaml
{ text: { matches: '^Order #\d+$' } }
```

### The runner tree and `describe`

YAML selectors resolve against the runner tree. On some platforms, live discovery shows a different view of the screen:

| Platform | Runner tree                                                | `describe` / `await-ui-element` | Important difference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------- | ---------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS      | accessibility tree                                         | same tree                       | The runner tree drops elements out of view. On a simulator it keeps elements under an alert, sheet, popover, or system alert, marked with the cover; `describe` omits them. They count as hidden, `exists` finds them, and a tap on them fails. The runner tree also keeps unlabeled scrolling containers and unlabeled containers that carry an id. On a simulator, a selector does not match a text field by the text in the field, except the `into` of a `type` step. On a simulator the runner tree also has the controls the accessibility tree leaves out (in a view with no size, or inside an element such as a list row), found by the Argent library; `describe` does not show them; select them by id or text |
| Android  | full accessibility hierarchy                               | trimmed interactables           | Discovery can omit testID containers or merge nodes. Elements under a dialog, sheet, or permission window are absent; a miss then says a dialog is on top, and to scroll if the dialog's list scrolls. The runner tree also has a tappable, named control drawn outside a parent with no height or no width (a React Native app's header can be); `describe` omits it. It reads as visible, unless another window covers it, even when the app clipped it or made it transparent, so `hidden` fails on it                                                                                                                                                                                                                 |
| Chromium | filtered DOM nodes with id, label, value, click, or focus  | shorter DOM walk                | Projections and node limits differ (12,000 vs. 5,000)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Vega     | toolkit page source                                        | same source                     | Same elements, different shape                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Mac app  | elements with an id, label, value, clickable role or focus | full app tree, nested           | The runner tree keeps elements under a sheet, popover, alert, or another window of the app, marked with the cover; `describe` omits them. They count as hidden, `exists` finds them, and a tap on them fails                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

On iOS, find selectors with `describe`. An `id`, `text`, or `role` that `describe` shows resolves at replay. On a simulator, the text in a text field is the exception: check it with a `text` condition on the field. An unlabeled container that carries an id also resolves, but `describe` does not print it. So does a control the accessibility tree leaves out (in a view with no size, or a button in a list row): record a tap on it while the app's Argent library is connected. The recorder writes its id or text. Never use `native-full-hierarchy` or `native-find-views` to find or verify a YAML selector.

On Android and Chromium, an id absent from `describe` can still resolve in an e2e test. Find it with `e2e-tree`, which prints the runner tree with frames in reading order. Chromium exposes password fields to the runner as `[password]`; select them by id or role.

For the recorder's cross-tree warning on a recorded wait, see [Live waits and checks](live-authoring.md#live-waits-and-checks). On iOS and Vega both read the same source, so a mismatch usually means the screen changed or a `text` check selected a different element. On iOS and Android it also means the wait matched only a key of the on-screen keyboard, which conditions do not see.

Each runner tree read stops at a size limit (for example 12,000 nodes on Android and Chromium). If a step has the warning "The UI tree was cut", do not trust an absence: add `await: { visible: ... }` for an element of the next screen. In an action and in a scope (`has:`, `within:`, `after:`, `next:`), use the full text or the id. A miss on a cut tree says so in its reason; reduce what the screen shows (close a long list or web page) instead of adding a `scroll-to`.

On an iOS simulator, each tree read after a `launch:` expects the launched app in the foreground. If another app is in front, the step fails and names it. When the switch is intended, add a `tool: launch-app` step before that step. Later reads then expect the app that step started. A `launch:` step restarts the app.

With the on-screen keyboard up, its keys, prediction bar and other buttons are in the runner tree. On iOS the input accessory toolbar above the keys belongs to the app.

- An action takes an app element over any key, also when only the key matches exactly: `{ text: Done }` taps the app's `Done` button, not the return key `done`, and `{ text: Go }` taps a `Google` link, not the return key `go`.
- A key is the target only when no app element matches. Select a key by its id. A bare string tries `text` when its `id` finds only keys, so on iOS `tap: Delete` means the app's `Delete`, not the delete key (id `delete`).
- Conditions (`await`, `assert`, `when:`) do not see the keyboard, and `scroll-to` does not stop on a key: `assert: { hidden: { text: Done } }` passes while the return key shows `done`. To wait for the keyboard itself, use a `tool: await-ui-element` step: it reads the `describe` tree, which has the keys.
- An action never presses an app element whose centre is under the keyboard (gaps between keys included): `tap`, `long-press`, `type`, `pinch`, `rotate` and a swipe's `from` wait for the keyboard to uncover the element, fail when it still covers it at the end of the wait, and never fall back to another match. Close the keyboard in an earlier step, or `scroll-to` the element; `scroll-to` fails when its swipe point is under the keyboard, or when the scroll ends with the element still under it.
- To target a key, select it by id: on iOS `Done`, `Go` or the letter keyboard's `delete` (English in every keyboard language), on Android Gboard's `key_pos_ime_action` or `key_pos_del`. A key without an id, such as a number pad's delete key, needs a scope. Enter text with `type`, not with taps on letter keys.

When several nodes match, the directive decides:

- **Actions** (`tap`, `long-press`, `type`, `scroll-to`, `pinch`, `rotate`) take the most specific visible match: an app element beats a keyboard key, then an element the user sees beats one Android reports as hidden, then exact text/id beats substring, then an uncovered element beats a covered one, then the smallest frame, then reading order. While recording, an action fails and lists the matches when the element it presses matches several: the target of `tap`, `long-press`, `pinch`, and `rotate`, the `into` of `type`, and the `from` or `within` of `swipe` and `scroll-to` (not the `scroll-to` target). Add `within`, `next`, `has`, or a role.
- **Conditions** (`await`, `assert`, `when:`) do not rank, and do not see the keyboard. `exists`/`visible` hold if any match qualifies and `hidden` only if none does; `text` reads the first visible match in reading order. On Android, an element Android reports as hidden from the user (transparent, or behind another window such as the keyboard) exists but is not visible. The runner ignores that mark on a tappable, named control drawn outside a parent with no height or no width (see the table above); another window over it still hides it.

A container that aggregates a child's text therefore splits them: `tap` hits the leaf while `text.in` reads the container, so `equals` fails against correct UI. Use an `id` or a [relational scope](#relational-scopes) when an action and a check must agree, and a stricter selector when ranking can still choose the wrong element.

### Relational scopes

YAML selectors support frame-based `has`, `within`, `after`, and `next` in every selector slot. Live `await-ui-element` does not support them.

```yaml
- tap: { text: Delete, within: { id: profile-card } } # inside a container
- tap: { id: row-delete, within: { id: task-row, has: { text: Fix login } } } # the row that holds a text
- assert: { visible: { role: Button, after: { text: Danger zone } } } # any follower
- tap: { role: Switch, next: { text: Wi-Fi } } # nearest matching follower
```

`within` means visual frame containment, not source-tree ancestry. Overflowing children and anchored popovers can fall outside it. `after` and `next` use top-to-bottom, left-to-right reading order as the user sees the UI. This is also true on a landscape UI, for example a rotated iPhone or an unfolded foldable. A target cannot satisfy its own `has`, `within`, `after`, or `next` anchor. The synthetic root never counts.

`has` keeps an element whose frame holds a distinct match of its anchor. When rows repeat their ids and controls, name the row by a text inside it. Name the row by an id or a label, not a role alone: a role also matches the list around the row. `any: true` does not take `has`. `has` needs `version: 2`.

`next` finds the nearest matching follower and skips non-matches. It can therefore reach the next row when the intended row lacks a control. Prefer a stable row container with `within`, or assert the row-local control first.

Scopes can combine and nest, with at most six scope keys. Use strict selectors for anchors. Scope through a trusted container when a missing control must fail instead of reaching another row.

`any: true` selects any element and needs a scope. It takes no `id`, `text`, or `role`. For example, `{ any: true, within: { id: results-list } }` selects the first element in reading order inside that container, an app element before a keyboard key. While recording, an action with it fails when the container holds more than one element; a `next` scope leaves one.

## Directives

Directives stop the test on failure and skip later steps. The available directives are `launch`, `tap`, `long-press`, `swipe`, `type`, `scroll-to`, `pinch`, `rotate`, `fold`, `system-settings`, `await`, `assert`, `wait`, `snapshot`, `run`, `script`, `when`, `echo`, and `tool`.

`fold` folds or unfolds a foldable iOS simulator or Android emulator. Write a posture (`fold: closed`, `fold: half-open`, `fold: open`) or an angle from 0 to 180 (`fold: 120`). The step waits until the device accepts input again. A recorded `fold` tool call becomes a `fold:` step. After a `fold` step:

- The coordinates change with the panel. Selectors resolve against a new tree.
- A `snapshot` baseline is valid only for the posture that made it.
- iOS: unfolded, the UI is landscape. `swipe` and `scroll-to` directions, the reading order and coordinates stay as the user sees the UI, the space of `describe` frames and screenshots.
- iOS: a fold between two angles that are not `closed` or `open` can keep the current panel. The step passes, and the report names the panel. To change panels, fold to `closed` or `open`.

`system-settings` takes the tool's `settings` map, for example `system-settings: { appearance: dark }`. Put it before `launch:` so the app starts with the requested settings. If a running app needs a change to `language` or `region`, relaunch it. Use a platform guard for platform-specific keys when both targets support the tool. A guard for `ios` also matches physical iPhones and remote simulators, which cannot run `system-settings`. See [how to record cleanup](live-authoring.md#record-cleanup-after-the-main-steps).

Use the launch map for cross-platform tests. A bare launch applies everywhere and becomes an app path on Chromium. The map takes `native:`, `ios:`, `android:`, `vega:`, `macos:`, and `chromium:`. `native:` is one id shared by iOS, Android, Vega, and macOS, and a per-platform key overrides it for that platform. `macos:` takes a Mac app's bundle id. `chromium:` accepts a relative or absolute app path. `ios:` and `macos:` also accept `{ app, args }`; Argent passes `args` to the app at launch. A launch that declares no id for the run's platform is an error, not a cue to switch platforms. A run on a remote simulator uses the `ios:` id, or the `native:` id when the map has no `ios:` key, so no test needs a key for a remote run. On an iOS simulator, `launch:` waits up to 15 s until the app is in the foreground. A permission prompt at launch does not fail it. On timeout, the step fails and names the app that was in front. See [The runner tree and `describe`](#the-runner-tree-and-describe).

```yaml
- launch: { native: com.acme.app, chromium: ../../app }
- launch: { ios: com.acme.app, android: com.acme.app.android, chromium: ../../app }
```

An Android app that needs a non-launcher activity has no `launch:` form. Record `restart-app` with `activity` and keep the test as a fragment.

In a `scroll-to` map, put the selector under `target:`. The map supports `up`, `down`, `left`, and `right` directions. The default is `down`; set it explicitly to reach a target above the viewport or along a horizontal carousel. If the target is already visible, the step is a safe no-op. `tap`, `type`, and `long-press` do not auto-scroll. Add `scroll-to` when the target can be off-screen. A target that its list cuts at the edge is not visible yet, so the step scrolls on inside that list. A target below a tab bar or a sticky header is not visible yet either, so the step scrolls on. A target under a sheet or a dialog fails: dismiss it first. Use `within` for a nested scroller.

An action never presses a covered target (`tap`, `long-press`, `type`, `pinch`, `rotate`, a swipe's `from`). It waits up to 7.5 s for the cover to go, then fails and names the cover, never falling back to another match. Record the dismissal of the cover, or a wait for it to close, before the step. On Chromium a disabled form control fails the same way; `aria-disabled` does not. `scroll-to` scrolls on while a cover is over the target, and fails with no scroll under a sheet, a dialog, or an alert. On an iOS simulator, the covers from the app's own hit test need the Argent library in the app, which connects seconds after launch. Such actions, and conditions with no match or whose result a cover could change, wait up to 15 s for it (a condition at least its own timeout), then report `error` with what to do. So does a `scroll-to` that would stop on its target. A selector with no match on an action still fails after 7.5 s; the reason then says the library is not connected, too old, or did not answer, and what to do.

### `swipe`

`swipe` is one semantic finger flick where the gesture itself is the action: dismiss a card, page a carousel, open a drawer, pull-to-refresh: `- swipe: left`, `- swipe: { from: Card, direction: left }`, `- swipe: { by: { y: -0.4 } }`.

**Never use `swipe` to scroll.** Whenever the goal is "bring X on screen so the next step can act on it", write `scroll-to: <X>` instead: it is goal-seeking (stops exactly when the target appears), momentum-free, and a no-op if the target is already visible. If `scroll-to` fails with "no swipe from 2 start points moved the content" or "nothing scrolls" while the list can move, add `from:`. Give it an element of the list that is not on a nested scroller (`scroll-to: { target: X, from: <element> }`), or a point `{ x, y }` only when no such element exists.

**`direction` is the finger's travel** (the Maestro convention): `swipe: left` flings content leftward and reveals what is to the right, the opposite sense of `scroll-to`'s content direction. Declare exactly one travel:

- `direction` - Maestro-compatible screen geometry, with edge-gesture-safe start and end points.
- `by: { x?, y? }` - signed 0-1 screen fractions, one axis or both for a diagonal.
- `to: <target>` - an explicit endpoint, selector or point.

`from` anchors the start on a selector or `{ x, y }` point. Without it the start is the direction preset, or screen centre for `to` and `by`.

All three must clear a 0.03 minimum travel on the combined start-to-end vector; shorter reads as a tap and will be rejected/fail.

Anchoring decides how a travel that does not fit is resolved:

- `direction` keeps the preset magnitude from where the finger lands (0.8 of the width for `left`/`right`, 0.7 of the height for `down`, 0.4 for `up`), clamped at the screen edge. It fails only when the clamp leaves it under 0.03, so a drawer handle or bottom sheet near the edge still swipes.
- `by` delivers its exact delta or nothing. With `from`, a delta that runs off-screen fails.

Only the direction presets carry OS-edge margins. A resolved `from` point is used verbatim, so use `from` for app-level gestures only and write system-edge gestures such as system back as raw `tool: gesture-swipe` steps.

`momentum: false` removes the fling, so the swipe lands where the finger stops. The default `momentum: true` is a natural flick that flings on. `duration` (ms) is the travel time: default 300, minimum 150. A shorter gesture gives the content too few frames to track the travel, so it overshoots and may fling backwards. Every `swipe` then waits for the tree to settle, best effort, so its momentum does not swallow the next step's touch.

On Chromium a swipe is a mouse drag (`gesture-drag`), so a `from` on an `<img>`, an `<a href>` or a `draggable="true"` node starts the browser's native drag-and-drop: the page gets `pointerdown` then `pointercancel` and sees no travel. On Vega, `swipe` fails upfront like the other touch directives.

`type` presses Enter in a second `keyboard` call unless `submit: false`. A polished focus tap plus one text-only `keyboard` call usually needs `submit: false`. Store external values as `{{secret:NAME}}`; the runner resolves them from the same sources as the `keyboard` tool. The runner redacts every resolved value, so do not use a placeholder for content a report must show.

A **selector-less gesture** (a coordinate `tap`/`long-press`/`swipe`, or a `pinch`/`rotate` with no `on:`) resolves no frame, so a tree source it cannot read does not fail it. It settles best effort, dispatches anyway, and the step **passes carrying a warning** that quotes the source's own error. That green says the gesture was sent, not that it landed: one aimed at a moving element can miss it entirely. Restore the tree source. The quoted error names the fix. Accept the warning only where the app serves no tree at all, and put an explicit `wait:` before a gesture that follows a transition: after the first such gesture, later ones skip the settle window until a tree read succeeds again or the app relaunches.

## Verification conditions

```yaml
- await: { visible: { id: settings-screen } }
- await: { hidden: { id: loading-spinner }, timeout: 15000 }
- assert: { exists: { id: notifications-toggle } }
- assert: { text: { in: { id: preference-status }, equals: Enabled } }
- assert: { text: { in: { id: result-count }, matches: '^\d+ results$' } }
```

`text.in` locates one element. It compares that element's rendered and descendant text with exactly one comparator:

- `contains`: case-insensitive substring.
- `equals`: case-insensitive full match.
- `matches`: case-sensitive JavaScript regex.

Use `equals` or an anchored regex when boundaries matter. For example, `contains: "Taps: 3"` also matches `Taps: 30`.

Use `await` for an outcome that can take time. Its default is 7500 ms. Add a larger timeout only after the default expires. Use `assert` for settled state. It has a fixed 1000 ms grace and rejects `timeout`.

A negative condition proves only that the current tree has no visible match. It also passes before the element appears, for a typo, or on the wrong screen. First prove the containing screen and the same stable selector as `visible`. Then perform the removing action and check `hidden`. Prefer an additional positive replacement or empty state.

## Prove a navigation: identity, then readiness

Every screen change needs both checks:

```yaml
- await: { visible: { id: profile-screen } } # identity
- await: { idle: true } # readiness
```

The identity selector must exist only on the destination. A dropped tap can leave the source screen idle. A destination element can enter the tree before its animation finishes. Therefore neither check replaces the other.

### `idle` readiness

`idle` waits until the screen has content and stops changing in both the UI tree and pixels.

```yaml
- await: { idle: true, stableFor: 400, timeout: 9000 }
```

`stableFor` (default 250) is how long stillness must hold. `timeout` (default 7500) is the budget for the whole wait, and parse rejects one that cannot contain a settle. A settle spans three reads across two 200ms polls. The floor is the longer of `stableFor` and the 400ms a settle spans, plus the 200ms of budget the closing round needs to start. The hold runs during those polls rather than after them, so only the longer of the two counts: the default 250ms hold needs 600ms and an 800ms hold needs 1000ms. Stillness is measured across intervals, so `stableFor: 0` means the first two agreeing intervals, not the first read. `idle` has no assert form and no `when:` form.

It **never fails a run.** Every outcome short of a clean settle passes with a warning, because readiness is not an acceptance criterion. Read that warning rather than stepping over it:

- **the screen never held still**: it spent the timeout and was still moving on the last interval. A video, shimmer, carousel, or live text stays healthy while moving, and a load that never finished looks identical.
- **a small part of it was still changing**: a spinner, caret, or progress dot moved through the hold. Too small to count as the screen moving, so the settle completed anyway.
- **the screen was still for the last Nms**: the wait ran out mid-hold, so no settle was confirmed. It names the term that was short: a second agreeing interval, or the rest of `stableFor`. Raise this step's `timeout:`, because the wait was too short rather than the screen too busy.
- **the tree stayed empty**: the screen rendered no accessible content: a canvas or video surface, or a screen that never arrived.
- **settled on the UI tree alone**: no screenshot pair could be read, so presentation-layer animation was never waited out. Inspect the capture path rather than the app's rendering.
- **too few reads**: a settle needs three reads across two intervals and this step got fewer, so it ended with no evidence either way.

Only a tree source this step could not read stops the run, as an errored step: one still failing when the wait ends, one that wedges after answering, one that answers with an empty tree it flags as degraded (an unattached Vega toolkit, an AX service asking to be relaunched), or one that never answers (raise `timeout` before suspecting the app). The run is then not ok and every later step is skipped. A single failed read is not that: the hold restarts from the next good read. The same outage stops no [selector-less gesture](#directives), which needs no frame and passes with its own warning instead.

`idle` proves readiness only and never identifies the screen, so it cannot serve as acceptance evidence or replace the identity gate. Gate the next action on a stable element. Add `idle` during polish after each screen change, not after every step.

## Optional divergences

Use `when:` only for optional setup or an interstitial that reconverges:

```yaml
- when: { visible: { text: Got it } }
  steps:
    - tap: { text: Got it }
```

Use a UI condition (`exists`, `visible`, `hidden`, or `text`), an [output check](#pass-values-between-steps), or a platform guard (`{ platform: ios|android|chromium|vega|macos }`). A run on a remote simulator matches `ios`. UI guards use the short assert grace and reject `timeout`. There is no `else` or per-step `optional`. Put separate behavioral paths in separate tests. Never place a required acceptance check inside `when:`.

## Shutdown

Put cleanup in `shutdown:` so it runs after `steps` pass or fail. A cancellation skips any remaining cleanup. A run refused before its first step skips shutdown entirely. Independent shutdown entries continue after a failure. Group dependent steps in one `when:` block so the chain stops at its first failure.

If setup can stop before writing an output, guard the cleanup with `when: { output: user.id, exists: true }` or supply a fallback the cleanup handles. A `run:` fragment queues its shutdown for the end of the run, most recently loaded first. If the fragment runs more than once, collect IDs in an output list and use `pop()` in its shutdown script. A separate `tool: e2e-execute` run performs its own cleanup.

Inspect `shutdownFailed` and the steps marked `shutdown: true` before rerunning. See [Shutdown](https://docs.swmansion.com/argent/docs/reference/e2e-yaml/#shutdown).

## Composition and platform limits

A `run:` target is a YAML path resolved against the directory of the test file containing the step, so `../shared/login.yaml` reaches a sibling directory rather than the project root. The `.yaml` suffix is optional: `run: login` and `run: login.yaml` both name `login.yaml` beside the test. A bare name that is missing beside a test in `.argent/e2e/` is also looked up in `.argent/flows/`, and the reverse. The recorder writes a nested test that is only in the other directory by its path, for example `run: ../flows/login.yaml`.

`run:` steps and `tool: e2e-execute` steps make one chain of tests. A step that closes a cycle in that chain, such as a test that runs itself through `tool: e2e-execute`, fails with a reason that contains `cyclic e2e test reference:`. A step that makes the chain longer than 20 tests fails with a reason that contains `max run depth exceeded`.

- iOS and Android can run fragments or standalone tests inline. A nested standalone launch restarts its app.
- Chromium boots one instance per launch **step**, not one per run. The leading launch (the test's own, or the one its leading `run:` chain reaches) boots before step 1, unless you pinned the run with an explicit `device`, where it only attaches. Every later launch boots a fresh instance, moves the run onto it, and tears down the instance the run already owned for that app path. Nesting a Chromium standalone test with its own launch is therefore the supported way to give a sub-scenario its own restart. Chromium rejects `pinch` and `rotate`. Use the app's own zoom or rotate controls.
- Vega uses `tool: tv-remote` and raw `tool: keyboard`. The touch directives (`tap`, `long-press`, `swipe`, `type`, `scroll-to`, `pinch`, `rotate`) are unsupported. Gate focus and navigation results with `await`.
- HarmonyOS: read `references/harmonyos.md` of `argent-targets` before writing a test for it.

## Local scripts

```yaml
- script: { path: ../../scripts/seed-order.mjs }
- script: { path: ../../scripts/seed-order.mjs, timeout: 60000 }
- script: { path: ../../scripts/seed-order.mjs, env: { API_TOKEN: "{{var:API_TOKEN}}" } }
```

Use the map form shown above. A bare `script: scripts/seed.mjs` is invalid.

`path` is relative to the test file that contains the step. Use an `.mjs` or `.js` file, or an `.mts` or `.ts` file for TypeScript, and match the file name's letter case. `timeout` is in milliseconds, as in `e2e-add-script`.

Scripts get ordinary [vars](#vars) through `process.env`. Use step `env` to pass a secret var explicitly or override a value for one script. To let `--var` override an `env` entry, use `"{{var:NAME}}"` as its value.

Quote numbers and booleans in `env`, for example `PORT: "8080"`. If a secret is missing, check the sources listed in the error. For a local call, check where the `argent` command or the MCP server started. See [Secret lookup](https://docs.swmansion.com/argent/docs/reference/configuration/#secrets) for setup and [Script environment](https://docs.swmansion.com/argent/docs/reference/e2e-yaml/#script-environment) for excluded host names and redaction limits.

`.mjs` and `.mts` are always ES modules. `.js` and `.ts` take their module type from the project's `package.json` `type` field; with no `type`, Node reads a file with `import`, `export` or top-level `await` as an ES module, and each other file as CommonJS. So prefer `.mjs` or `.mts` for a new script and use `.js` or `.ts` for a script the project already has. `.cjs` and `.cts` are invalid: under `"type": "module"`, use `import` in the script, not `require`.

Node runs `.mts` and `.ts` by removing the types, and it does not read `tsconfig.json`. In an `.mts` or `.ts` script:

- Use no `enum`, runtime `namespace`, parameter property or `paths` alias.
- Write the extension in each relative import (`./helpers.mts`), and import shared code only from `.mts` or `.mjs` files.
- Import a type with `import type`.

If the reason says that the Node.js of the tool-server cannot run TypeScript, use `.mjs` or `.js` files.

A script reads the run's device from three environment variables: `ARGENT_DEVICE_ID` (the `list-devices` id), `ARGENT_DEVICE_PLATFORM` (for example `ios`, `ios-remote`, `android`, `chromium`) and `ARGENT_DEVICE_KIND` (`simulator`, `emulator`, `device`, `vvd`, `app` or `catalyst`). A run without a device leaves all three unset. A name set in an `env` layer wins over the device value. An `ext:` id (device provider) or an `ios-remote` id is not one that `xcrun simctl` or `adb` accepts. A HarmonyOS id is `harmony-<connectKey>`; strip `harmony-` before `hdc -t`. A simulator from `ios.additionalDeviceSets` (for example Radon IDE) needs `xcrun simctl --set <dir>`. When the test runs on a device, pass that device's id as `udid` to `e2e-add-script`, so the recorded run gets the same values as a replay; omit it for a test of script steps alone. The id is not written to the test file.

Over a link (`argent link` or `ARGENT_TOOLS_URL`, also to 127.0.0.1), `e2e-add-script` refuses the call, and a replay rejects a test with a `script:` step. Record and replay a test with a script without a link.

### Vars

Define test inputs under `vars:`. Override defaults with `--var NAME=value` or `e2e-execute.vars`. Use `run:` to inherit the caller's vars. For a separate `tool: e2e-execute` run, pass any overrides explicitly.

```yaml
vars:
  USER_NAME: alice
  PASSWORD: "{{secret:ALICE_PASSWORD}}"
steps:
  - type: { into: { id: user }, text: "{{var:USER_NAME}}" }
  - type: { into: { id: password }, text: "{{var:PASSWORD}}" }
```

Use quoted var references in the same fields as output references. For an unset var, supply a value or add a fallback such as `"{{var:USER_NAME ?? guest}}"`.

Use secret placeholders for credentials, including values passed with `--var`. Pass secret vars in typed text, tool arguments, or explicit script `env` entries. Use ordinary vars in selectors and checks. See [Vars in the YAML reference](https://docs.swmansion.com/argent/docs/reference/e2e-yaml/#vars) for validation and precedence rules.

### Pass values between steps

Save JSON data to the global `output`, for example `output.user = { id: "user-7" }`. Record scripts one at a time so each starts with the previous output. Inspect `e2e-add-script.outputJson` before writing a reference. A `run:` fragment shares output. For a separate `tool: e2e-execute` run, pass inputs through `vars`.

Quote references in YAML, such as `"{{output:user.id}}"`. Use dotted keys and indexes (`items.0.id`). If a script may be skipped, guard the use with an output check or provide a literal fallback, such as `"{{output:user.id ?? guest}}"`. For a required check, use `assert: { output: user.id, exists: true }`.

Use references in selectors, typed text, equality or contains checks, tool arguments, and script-step environment values. A whole-value tool argument keeps its JSON type. Return a string when the tool expects text. Keep secret placeholders in the YAML. See [Script output](https://docs.swmansion.com/argent/docs/reference/e2e-yaml/#script-output) for supported fields and fallback syntax.

## Snapshots and CLI runs

`argent e2e run <name> [--device <id>] [--platform ios|android|chromium|vega|macos|ios-remote] [--update-baselines] [--var NAME=value] [--secrets-file <path>] [--output <dir>] [--json]` runs without an LLM and exits non-zero on failure.

A screenshot is human evidence. A `snapshot:` is executable visual verification. A missing baseline or excessive mismatch fails. A `cropOn` size change also fails. Use snapshots for color, layout, size, spacing, typography, clipping, overflow, images, icons, or stable component appearance. Use full screen for global changes and `cropOn` for one component.

Do not use a snapshot as the only proof of navigation, persistence, data, accessibility state, logs, or network behavior. Avoid unstable timestamps, live data, ads, animation, and device drift. First establish deterministic state, identity, and readiness.

Baselines live beside the test, under `.argent/e2e/__baselines__/<name>/`, or under `<dir>/<test path in .argent/e2e without .yaml>/` when `.argent/config.json` sets `e2e.baselinesDirectory`. They are keyed by platform and full-capture geometry; `cropOn` also contributes its selector. A run on a remote simulator uses `ios` in the key, so it uses the same baseline as a local iOS run with the same capture geometry. Seed from a known-good state with `--update-baselines`. A recorded `snapshot:` step writes its baseline when it is saved; a later snapshot of the recording with the same name and `cropOn` compares with it. A test that a `tool: e2e-execute` step runs keeps its own baselines, and `--update-baselines` updates them too unless the step sets `updateBaselines` itself. A run on a remote simulator with `--update-baselines` rewrites the same baseline file that a local run uses, and its step reason says that a remote simulator wrote it. Inspect every baseline and require user review. Do not commit it yourself. Baseline creation or update is not a test pass. Never update a baseline only to make a diff pass. The default `maxMismatch` is 0.5 percent.

Pin `--platform` and `--device` for iOS, Android, or Vega. For Chromium the device class is the window's own pixel size, which the app sets and no launch argument changes: pass `--platform chromium` and omit `--device` so the runner boots the declared app path instead of attaching to a running window of another size. A window sized from host or session state produces a key CI cannot reproduce, and the step fails for a missing baseline. For a Mac app, pass `--platform macos` and omit `--device`; the key holds the window size in points, so a new window size needs new baselines. The runner pins mobile status bars during visual runs and live recordings. `--output <dir>` writes failed snapshots' images and failed steps' screenshots under `<dir>/<name>/` for CI artifact upload.

### Suites

`argent e2e run <dir> [--recursive]` runs the tests of a directory. They are independent, and their order is not guaranteed. When a test needs the state that an earlier test leaves, make the directory a suite: add `suite.config.yaml` beside the tests.

```yaml
continueOnFailure: false # optional; true runs the later tests after a failure
tests: # optional; default is file name order
  - add-post
  - delete-post
```

- A failed test skips the later tests of its suite (`skipped (earlier test failed)`). A `requires:` skip is not a failure.
- With `tests:`, a test file in the directory that the list does not name does not run, and the run warns.
- A suite holds only the test files directly in its directory. A subdirectory is a separate suite only with its own `suite.config.yaml`.
- Quote a test name that YAML reads as a number or boolean: `- "2024"`.
- An invalid file skips every test of its suite and the run exits 1. A run of one test ignores the file, so a test that needs the state of an earlier test fails alone: replay the suite directory.

## YAML safety

Quote strings containing `#`, `:`, or quotes. Quote numbers and `true` or `false` in text slots. Use single quotes for regexes with backslashes. Parsing rejects invalid directives, selectors, regexes, `else`, unsupported options, and standalone tests that also declare `executionPrerequisite`.
