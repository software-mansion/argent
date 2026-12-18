# E2E tests on HarmonyOS

Pass `device: "harmony-<connectKey>"` to `e2e-execute` or `--device harmony-<connectKey>` on the CLI. HarmonyOS has no auto-selection. Omit `platform` and `--platform`. Launch with `launch: com.example.notes` or `launch: { native: com.example.notes }`. Neither launch maps nor platform guards accept `harmony`.

The runner has no UI tree even when `describe` works. Use live actions and verify screenshots if the scenario needs selectors.

- Use `tap: { x: 0.4, y: 0.6 }`, `swipe: left`, or `pinch: { scale: 1.5 }` without selectors. Full-screen snapshots, `wait:`, `echo:`, `script:`, and [supported tools](../../argent-targets/references/harmonyos.md#what-runs-and-what-is-refused) via `tool:` also work.
- Selector gestures, `type:`, `scroll-to:`, UI conditions in `await:`, `assert:`, or `when:`, and `snapshot:` with `cropOn` fail. Relaunching won't help.
- `await: { idle: true }` fails immediately. Use `wait: 500` for a fixed 500 ms pause. `long-press:` and `rotate:` fail even without a selector.
