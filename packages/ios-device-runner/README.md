# @argent/ios-device-runner

Argent uses XCUITest to drive apps on **physical iOS devices**. The test bundle
starts an HTTP command server on the phone. Instead of running a scripted
test, it waits in `XCTWaiter` for up to 24 hours while the server handles commands.

## Layout

```
ArgentRunner/
  ArgentRunner.xcodeproj      Three targets: ArgentRunner (placeholder host app),
                              ArgentRunnerUITests (the runner itself) and
                              BrandRunner (runs brand-runner.sh).
  brand-runner.sh             Names the runner app "Argent Runner", gives it
                              the icon and a full-screen launch, and re-seals
                              its signature.
  ArgentRunner/               Host app: XCUITest needs one, but sessions do not
                              launch it.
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
    RunnerExplainer.swift                screen shown when someone opens Argent
                                         Runner on the phone
    Assets.xcassets                      runner app icon, and its copy for RunnerExplainer
```

The tool-server code that builds the runner, connects to it, and sends commands
lives in `packages/tool-server/src/utils/ios-device/`.

## How it runs

1. **Build.** When the tool-server needs the runner, it checks the build for
   the signing team. It runs `xcodebuild build-for-testing` if the build is
   missing or its fingerprint no longer matches the sources, Xcode, and signing
   configuration. It also rebuilds if the embedded provisioning profile has
   expired or expires in less than an hour. If the build fails because the
   profile does not list the phone, or the built runner's embedded profile omits
   it, it rebuilds for that phone before the launch. Each team has its own directory, `ios-device-runner/derived/<team>`,
   under the Argent home (`~/.argent` unless you set `ARGENT_HOME_DIR`).
   Switching teams reuses that team’s build if it is current. The build sets
   `SYMROOT`, `OBJROOT`, and `SHARED_PRECOMPS_DIR` so Xcode’s Build Location
   setting cannot move the products.
2. **Launch.** For each session, the tool-server starts
   `xcodebuild test-without-building` as a detached process. The `testmanagerd` process
   installs and starts the runner on the device. By default, the runner listens on a
   system-assigned port on loopback for USB or on the CoreDevice tunnel address
   for a network connection. If launch fails because the profile has expired
   or does not list the phone, the tool-server rebuilds for that phone and
   retries the launch once.
3. **Send commands.** The tool-server reads `ARGENT_RUNNER_LISTENING port=N`
   from the launch log before sending the first command. Each command uses
   one HTTP POST over usbmux for USB or over IPv6 TCP for a CoreDevice network
   connection. See [the wire protocol](PROTOCOL.md) for request and reply formats.

## Build-time configuration

**Signing team.** To select a team, set `ARGENT_IOS_TEAM_ID` to your
10-character Apple Developer Team ID. Find it in Xcode > Settings > Accounts
under your Apple ID and team, or under Membership at developer.apple.com/account.

If you do not set `ARGENT_IOS_TEAM_ID`, the tool-server selects a team from
the Apple Development and legacy iPhone Developer certificates in the Mac’s
keychain:

1. If any detected team is signed into Xcode (Xcode > Settings > Accounts),
   it considers only those teams, since automatic signing cannot provision
   the runner under another.
2. If any team it considers has a current provisioning profile that lists the
   phone, the tool-server selects the team with the newest development
   certificate among those teams.
3. Otherwise, it selects the team with the newest development certificate
   among the teams it considers.
4. If it finds no certificate, sign in to Xcode and create one under
   Manage Certificates > + > Apple Development. Then retry the build.

The tool-server caches detected signing teams for the life of the process.
If the keychain lookup fails or finds no team, the next selection reads the
keychain again. You can retry without restarting the tool-server. Once it has
found teams, it sees a certificate added later only after a restart.

Xcode’s accounts are read only when the keychain holds more than one team.
Provisioning profiles are read only for a given phone, and only when more than
one team remains after the Xcode account check. Both are read again each time
the tool-server selects a team, so the selection can change after a build
registers the phone, or after you sign in to Xcode with an Apple ID whose
certificate the keychain already holds.

**Signing and device setup.** Sign in to Xcode so automatic signing can create
a provisioning profile. The project has placeholder bundle IDs and no fixed
team. The tool-server passes the signing team and team-specific bundle IDs
(`com.argent.runner.t<teamid>` and its `.uitests` sibling) to `xcodebuild`.

On the phone, enable Settings > Privacy & Security > Developer Mode. If iOS
asks you to trust the developer on first install, go to Settings > General >
VPN & Device Management.

**Project location.** The published `@swmansion/argent` package includes
`ArgentRunner/` next to the bundled tool-server. Running `bun run build` in
`packages/argent` produces the same layout. When you run the tool-server
outside the bundle (for example, with ts-node or in tests), set
`ARGENT_IOS_RUNNER_PROJECT` to the runner’s Xcode project path.

## Reliability model

- **Locked phone:** `xcodebuild` waits without a limit for a locked phone.
  After 20 seconds the tool-server asks `devicectl` for the lock state and fails
  the start if the phone is still locked. The next call starts the runner again.
- **XCTest issues:** `record(_:)` suppresses two known forms of the “Failed
  to get matching snapshot” accessibility issue so they do not end the
  session. It still records timeouts for queries that hang.
- **Watchdog:** A command that exceeds its main-thread time limit returns
  `COMMAND_TIMED_OUT`. XCTest cannot cancel work already in progress. While
  that work continues, new commands that need the main thread receive
  `RUNNER_BUSY`, then `RUNNER_WEDGED` if the thread remains stuck.
- **Lost replies:** The runner tracks commands by `commandId`. If a reply
  is lost, the client can ask `status` what happened without repeating the
  command. Duplicate requests for an in-flight command share one execution.
  The journal omits replies to `snapshot` and `screenshot`. For other
  journaled commands, including the read-only `viewport`, it retains the
  reply if the encoded envelope is at most 16 KiB.
- **App targeting:** App commands require `appBundleId`. The runner never
  redirects a command to its own host app.
- **Background apps:** A read-only `snapshot` returns `APP_BACKGROUNDED`
  without bringing the target app to the foreground. Mutating commands and
  the `viewport` read before a gesture bring the app forward and include
  `reactivated: true` in the reply when they do.
