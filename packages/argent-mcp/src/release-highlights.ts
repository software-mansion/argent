/**
 * The 3 to 5 changes of each stable release that users notice most, as short
 * sentences. The agent relays them once after an update (whats-new.ts). Add the
 * entry for a release in its version bump PR.
 */
export const RELEASE_HIGHLIGHTS: Readonly<Record<string, readonly string[]>> = {
  "0.40.0": [
    "One E2E test can drive two or more devices, such as two users of a chat app. You can write the test by hand or record it.",
    "Open a deep link as an app starts: pass `url` to `launch-app` or `restart-app`, or set `url` in an E2E `launch:` step. `open-url` with `bundleId` sends a link to a specific app.",
    "When several elements match in an E2E test, pick one by its position with the selector's `index`.",
    "`argent server usage` lists the devices that Argent is using, across all running tool-servers.",
    "`native-profiler-analyze` returns a compact summary and keeps call chains and hang details in the report file, so profiling uses less agent context.",
  ],
  "0.39.0": [
    "Argent E2E waits for overlays to disappear before tapping. If an overlay stays, the replay report names it.",
    "Use `clear-app-data` to reset an app without reinstalling it and `biometrics` to test successful and failed biometric sign-ins.",
    "Capture and filter native system logs on iOS simulators and Android devices with `device-logs-start` and `device-logs`.",
    "Device claims now work across tool-servers. CLI and SDK sessions can use `claim-device` to wait for a busy device or keep it through idle periods.",
    "For global installs, `argent init` now configures MCP and skills for all projects by default. Existing project configurations stay local.",
  ],
  "0.38.0": [
    "Argent now includes the Argent Cloud client: run `argent cloud login` and other `argent cloud` commands without a separate install. `argent update` keeps the client current, and `argent doctor` checks it.",
    "Agents use less context: Argent skips screenshots of screens that did not change, prints a more compact element tree, and merges its 19 skills into 6. In our benchmark tasks, this sent about 60% fewer screenshots, a third less element tree text, and about 30% fewer cache-write tokens.",
    "Debug JavaScript, React-profile, and native-profile development builds on a physical iPhone.",
    "`argent run` returns the action result without waiting for a screenshot and element tree. Pass `--capture` to get them.",
    "Tools reject an unknown or misspelled parameter instead of ignoring it.",
  ],
  "0.37.2": [
    "Hosted iOS simulators now use `argent-cloud stream-info` (with fallback to `moq-info` on older CLIs or routers), and login hints tell `argent-cloud` users to run `acquire --platform ios`.",
    "`argent init` and `argent update` set Zed's MCP request timeout to 600 seconds (Zed's maximum) while keeping any timeout you configured.",
    "Chromium network request details trim oversized initiator call stacks to the first 10 frames with a URL.",
  ],
  "0.37.1": [
    "Global installs and updates now detect read-only global package directories (such as the Nix store) before running npm and suggest how to configure a writable prefix or use a local install.",
  ],
  "0.37.0": [
    "Read and change device-wide iOS and Android settings (appearance, text size, accessibility, locale, and Android radios) with the `system-settings` tool and `system-settings:` E2E step.",
    "`launch-app` and `restart-app` treat Android's `Status: timeout` on slow devices as a started app instead of failing.",
    "Every MCP tool now declares `readOnlyHint`, `destructiveHint`, and `openWorldHint` annotations.",
  ],
  "0.36.0": [
    "Reduced token usage by over 30% in a typical task through more compact element trees and trimmed MCP tool descriptions and schemas.",
    "`argent e2e check` validates E2E tests before running them, and E2E tests now support `shutdown:` cleanup blocks, `{{var:NAME}}` variables, `{{output:...}}` script outputs, and `--secrets-file`.",
    "`await-network-request` checks request and response bodies, headers, and JWT claims, and supports `absent` mode to assert no matching request was sent.",
    "Hover over points in Mac apps with `gesture-hover` and keep a finger down between custom gesture calls.",
    "Global Argent installations update automatically, and devices can be claimed per session.",
  ],
  "0.35.0": [
    "UI sessions use less agent context: Argent skips unchanged automatic screenshots and sends just the changed lines for small element tree updates.",
    "Capture native network requests from iOS and Mac apps and inspect their headers and bodies.",
    "Run a directory of E2E tests as a suite with `suite.config.yaml`.",
    "Record the screen of a Mac app or a cabled iPhone.",
    "`argent doctor` checks your local Argent setup.",
  ],
  "0.34.0": [
    "Profile Mac apps with the native profiler, and react-native-macos apps with the React profiler.",
    "e2e script steps run TypeScript (.mts, .ts) and .js files.",
    "`argent link` transfers app bundles faster with zstd compression.",
    "`argent e2e list --json` prints the test list as JSON.",
    "Argent now needs Node.js 22.18 or later.",
  ],
};
