# @argent/ios-device-runner

Argent's on-device automation runner for **physical iOS devices**: an XCUITest
bundle that, instead of running a scripted test, starts an HTTP command server
and parks in an `XCTWaiter` wait for 24 hours. XCUITest is the only
Apple-supported process allowed to drive arbitrary apps on real hardware, so
Argent hosts its automation server inside one.

## Layout

```
ArgentRunner/
  ArgentRunner.xcodeproj      Three targets: ArgentRunner (placeholder host app),
                              ArgentRunnerUITests (the runner itself) and
                              BrandRunner (runs brand-runner.sh).
  brand-runner.sh             Names the runner app "Argent Runner", gives it
                              the icon and re-seals its signature.
  ArgentRunner/               Host app: a single black "Argent Runner" screen.
  ArgentRunnerUITests/
    ArgentRunnerSession.swift            Entry test + dispatch, coalescing, busy gate
    ArgentRunnerSession+Commands.swift   Target resolution, exception guard,
                                         recorded-failure detection,
                                         button / shutdown
    ArgentRunnerSession+Gestures.swift   tap / longPress / drag / touchPaths / viewport
    ArgentRunnerSession+TextEntry.swift  type / keyboardReturn / keyboardDelete
    ArgentRunnerSession+Quiescence.swift XCTest idle-wait skip + capped settle
    ArgentRunnerSession+Snapshot.swift   one-shot AX tree capture + flattening
    ArgentRunnerSession+Screenshot.swift inline base64 PNG
    RunnerProtocol.swift                 wire models (see PROTOCOL.md)
    RunnerHTTPServer.swift               NWListener HTTP/1.1 framing
    CommandJournal.swift                 send-once bookkeeping for lost replies
    MainThreadGate.swift                 watchdog + busy/wedged reporting
    ArgentExceptionGuard.{h,m}           @try/@catch shim for XCTest NSExceptions
    ArgentTouchSynthesizer.{h,m}         multi-finger event synthesis (private XCTest
                                         classes, resolved by name at runtime)
    Assets.xcassets                      runner app icon
```

The TypeScript side (build orchestration, transport, command client) lives in
`packages/tool-server/src/utils/ios-device/`.

## How it runs

1. The tool-server builds this project lazily with `xcodebuild
build-for-testing` (signed with the user's team; see the environment
   variables below) into `ios-device-runner/derived/<team>` in the Argent home
   (`~/.argent` unless `ARGENT_HOME_DIR` moves it), one directory per team,
   stamped with a fingerprint of sources + Xcode + signing; a stamp mismatch
   (an Argent or Xcode update) rebuilds in place. Switching to a team reuses
   that team's build when it is still current. The build passes
   `SYMROOT`, `OBJROOT` and `SHARED_PRECOMPS_DIR`, so the Build Location in
   Xcode's settings cannot move the products out of that directory.
2. Per session it launches `xcodebuild test-without-building` detached;
   testmanagerd installs and starts the runner on the device. The runner
   binds a system-assigned port on loopback (USB) or the CoreDevice tunnel address and logs it as
   `ARGENT_RUNNER_LISTENING port=N`; the tool-server reads that line from
   the launch log before it sends the first command.
3. Commands travel as one HTTP POST per command over usbmux for USB devices,
   or IPv6 TCP for connected CoreDevice network devices.
   `PROTOCOL.md` documents the contract.

## Build-time configuration

The signing team resolves in two steps, and the environment variable wins:

- `ARGENT_IOS_TEAM_ID` (optional): your Apple Developer Team ID, a
  10-character code. Find it in Xcode > Settings > Accounts (select your
  Apple ID and team) or at developer.apple.com/account under Membership.
- When it is not set, the tool-server detects the team from the Mac's
  keychain: the Apple Development certificates name their team (and the
  legacy iPhone Developer name is checked too). With several teams, the newest
  one with a provisioning profile that lists the phone wins, and otherwise the
  one with the newest certificate. The certificates found are memoized for
  the tool-server process; profiles are read on every resolution, so a phone's
  team can change once a build registers it. With no certificate at all, the build fails with a
  prompt to sign into Xcode and mint one (Manage Certificates > + > Apple
  Development).

Everything else is derived or fixed. The build always uses automatic signing
(an Apple ID signed into Xcode is needed so it can mint the provisioning
profile), and the bundle ids are derived from the team
(`com.argent.runner.t<teamid>` plus its `.uitests` sibling), which makes them
unique per team by construction. The project intentionally hardcodes no team
and only placeholder bundle ids; the tool-server injects the real values on
the `xcodebuild` command line. The device needs Developer Mode enabled
(Settings > Privacy & Security > Developer Mode), and on first install iOS
asks to trust the developer on the phone: Settings > General > VPN & Device
Management.

The Xcode project itself needs no locating either: it always sits next to the
bundled tool-server. An npm install of `@swmansion/argent` ships these Swift
sources there (the build step copies `ArgentRunner/` next to the bundle), and
in the argent repo `bun run build` in `packages/argent` produces the same
layout.
`ARGENT_IOS_RUNNER_PROJECT` overrides the location for tool-server runs
outside the bundle (ts-node, tests) or unusual layouts.

## Reliability model

- **Issue suppression**: `record(_:)` mutes two benign "Failed to get
  matching snapshot" accessibility issue shapes that would otherwise tear the
  long-lived test down; hung-query timeouts still record.
- **Watchdog**: command work runs on the main thread under a hard budget;
  overruns are abandoned (XCTest work cannot be cancelled) and the runner
  answers `RUNNER_BUSY`, escalating to `RUNNER_WEDGED` when stuck.
- **Send-once**: commands are journaled by `commandId` (responses are
  retained for mutating commands only); a client that lost a reply asks
  `status` for the command's fate instead of replaying it. Duplicate
  in-flight sends coalesce onto the single execution.
- **Explicit targeting**: app commands require `appBundleId`; the runner
  never redirects them to its own host app.
- **Observation without side effects**: the read-only `snapshot` never
  re-fronts a backgrounded target; it answers `APP_BACKGROUNDED` instead.
  Mutating commands, and the `viewport` read that precedes a gesture,
  re-front a backgrounded target and stamp the reply `reactivated: true`.
