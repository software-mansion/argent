# E2E tests on a Mac app

Start recording before the first in-app action. Send `launch: { macos: com.example.notes }` first so replay can select the app. With arguments, use `launch: { macos: { app: com.example.notes, args: ["--demo"] } }`. Otherwise select the Mac app with `--platform macos` or its device ID. In a cross-platform test, guard Mac-only steps with `"when": "platform: macos"`.

## Open and Save dialogs

Read menu titles with `menu-bar` (`action: list`). Record the command and the panel answer as separate `e2e-add-step` calls. `file-panel` waits for the dialog. Don't tap the file list.

```yaml
- { tool: menu-bar, args: { action: choose, path: [File, "Open…"] } }
- { tool: file-panel, args: { action: choose, path: /tmp/example.txt } }
- await: { visible: { text: Example document } }
```

For Save, choose a disposable path in an existing folder. Every replay can overwrite it without prompting. To skip the dialog, record `{ tool: file-panel, args: { action: stub, panelKind: save, path: /tmp/export.txt } }` **before** the command. Verify the app's result either way.

## Pointer actions

- `swipe` drags and `long-press` holds. `pinch` and `rotate` fail.
- Right-click with `tap: { on: { id: row }, button: right }` or Command-click with `tap: { on: { id: row }, modifiers: [command] }`.
- Record `{ tool: gesture-hover, args: { x: 0.4, y: 0.3 } }` and `await:` the effect before moving the pointer.
- For an off-center slider, stepper, or disclosure triangle, probe with direct `gesture-tap` calls during recording. Restore the initial state, then record `echo: "COORDINATE TAP: disclosure chevron"`, the measured point (e.g. `tap: { x: 0.2, y: 0.5 }`), and a result check.
