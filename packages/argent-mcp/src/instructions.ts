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
  "Use the platform the user names, else the only one the project has, else a running device from `list-devices`. Prefer Argent over raw `xcrun`/`adb`. Open apps with `launch-app` or `open-url`, never home-screen icons.\n" +
  "Leave simulator servers running when done; only call `stop-all-simulator-servers` scoped with `devices: [...]` when asked or instructed (shared across agents), and never stop a user-started Metro. Use `{{secret:NAME}}` for credentials and submit in the same `run-sequence`. Answer app and system dialogs instead of using `settings-permissions`. After two failed taps, read the screen again.\n" +
  "Skills (not needed for routine driving of a running device; load from your host, or call `get-skill` if unlisted): `argent-create-e2e` before the first action for e2e/QA tests; `argent-targets` for TV, physical iPhone, Mac, HarmonyOS, foldables, or boot/AVD/SDK trouble; `argent-metro-debugger` for React Native build/run/Metro/JS debug; `argent-profiler` for profiling; `argent-ui-testing` for visual QA, diffs, recording, permissions; `argent-lens` for design variants.\n" +
  'Every action returns the element tree now on screen (or a note or `-`/`+` diff against an earlier `Tree id`), and a screenshot when the tree says too little. Tap `@(x,y)` as given, or the center of `(x,y,w,h)` bounds; never guess a point from pixels. Trust the tree for text, values, and switch states (`value="1"`, `[checked]`). Call `describe` only without a fresh tree, and `screenshot` only for looks. ' +
  "Batch steps you know with `run-sequence`. CLI: `argent --help`.";
