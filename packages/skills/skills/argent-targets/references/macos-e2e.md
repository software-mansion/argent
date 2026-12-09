# E2E tests on a Mac app

- Send the launch as the first step line: `launch: { macos: <bundle id> }` (`launch: { macos: { app: <bundle id>, args: [...] } }` with launch arguments), so the runner picks the Mac app and starts it. Otherwise run with `--platform macos` or the device id: without them the runner never picks a Mac app.
- A `swipe` is a mouse drag, a `long-press` a press and hold. `pinch` and `rotate` fail.
- A right-click is `tap: { on: <selector>, button: right }`. For a Command-click, write `tap: { on: <selector>, modifiers: [command] }`. Replay holds the same keys.
- Record hover through `e2e-add-step` as a `{ tool: gesture-hover, args: { ... } }` step. Record the hover check with an `await:` step before moving the pointer again.
- A file panel is a `tool: file-panel` step, a menu command a `tool: menu-bar` step (`args: { action: choose, path: [Edit, Select All] }`). Gate a branch with `when: { platform: macos }`.
- A slider, a stepper, or a disclosure triangle can need a tap at a point that is not its center. Each step line that passes is saved. Thus find the point with direct `gesture-tap` calls first, then bring the control back to its start state. Then send `echo: "COORDINATE TAP: <control and reason>"`, `tap: { x, y }`, and a check of the result.
