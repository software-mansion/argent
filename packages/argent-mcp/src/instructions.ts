/**
 * The MCP server `instructions`, sent to the client once at `initialize`. Kept in
 * a module of its own so scripts/render-agent-context.mjs can render it without
 * starting a server.
 *
 * This is the only always-on guidance Argent gives an agent: argent init writes
 * no global rule, since Claude Code, Codex, Gemini CLI and Cursor all pass this
 * text to the model. Guidance that matters before the first tool call belongs
 * here, not in packages/skills/rules.
 *
 * Keep total length within Claude Code's 4,096-character limit, and keep the
 * server's purpose, cross-tool rules, and skill triggers inside the first 2,000
 * characters so they survive clients that truncate sooner.
 */
export const SERVER_INSTRUCTIONS =
  "Argent drives iOS, Android, Chromium, Mac, TV, and HarmonyOS apps. " +
  "Use the platform named by the user; in a single-platform project, boot that platform; else prefer a running device from `list-devices` (do not default to iOS). Prefer Argent over raw `xcrun`/`adb`; open apps with `launch-app`/`open-url` (`restart-app` for clean in-memory state, `reinstall-app` to wipe persisted data/login), never home-screen icons.\n" +
  "Leave simulator servers running when done; only call `stop-all-simulator-servers` scoped with `devices: [...]` when asked or instructed (shared across agents), and never stop a user-started Metro. On iOS, Android, and Chromium (not TV), set a field's text with `fill` and the field's `ref`; tap a field before `keyboard` (`text` or `key`, not both); type `{{secret:NAME}}` credentials with `keyboard` and submit in one `run-sequence`. Answer app/system dialogs instead of `settings-permissions`. Use `await-ui-element` instead of polling. After two failed taps, re-discover.\n" +
  "Skills (no skill needed for routine driving on an already-running iOS sim, Android emulator, or Chromium; otherwise load from your host, or call `get-skill` if unlisted): `argent-create-e2e` before the first action for e2e/QA tests (not retroactive); `argent-targets` for Apple TV/Android TV/Vega, physical iPhone, Mac, HarmonyOS, foldables, device boot/AVD/SDK troubleshooting, or driving issues; `argent-metro-debugger` for React Native build/run/Metro/JS debug; `argent-profiler` for profiling; `argent-ui-testing` for visual QA/diffs/recording/permissions; `argent-lens` for design variants.\n" +
  "Core tools (call directly, no search needed): `list-devices({})`, `boot-device({udid|avdName|...})`, `launch-app({udid, bundleId})`, `restart-app({udid, bundleId})`, `describe({udid})` (tree only), `screenshot({udid})` (pixels), `gesture-tap({udid, ref|x, y})`, `gesture-swipe({udid, fromX, fromY, toX, toY})`, `fill({udid, ref|selector, text})`, `keyboard({udid, text|key, clear?})`, `run-sequence({udid, steps: [{tool, args}]})`, `await-ui-element({udid, condition, selector})`.\n" +
  'Interaction tools attach the normalized [0,1] element tree (or an unchanged note, `+`/`-`/`~` changes, or a `-`/`+` diff, each naming a `Tree id`/`Screenshot id`), plus a downscaled screenshot automatically when the screen is unsettled, sparse/unlabeled, degraded, visual-spatial, or unchanged after an action. Elements show `@(x,y)` tap points or `(x,y,w,h)` bounds (scrollables, sliders, dialogs, opaque surfaces, large images, wide switches, and clipped/off-viewport or zero-area nodes)—tap `@(x,y)` directly (or `tap=(x,y)` when shown, else frame center; for off-viewport/zero-area bounds, scroll into view if scrollable and re-check bounds before tapping) and never guess routine coordinates from pixels. Call `describe` only without a fresh tree; trust the tree for text, values, and switch states (`value="0"`/`"1"`, `[checked]`) and call `screenshot` only for purely visual checks the tree cannot show (colors, layout, images, charts, overlays; keep default scale). ' +
  "Batch known steps with `run-sequence` (scroll sweeps, type + enter). CLI: `argent --help`.";
