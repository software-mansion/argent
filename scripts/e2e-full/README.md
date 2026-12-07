# Full Argent E2E harness

Before a release, run the harness on both the Linux and Mac release machines.
It tests the packaged `swmansion-argent-*.tgz` bundle: installation, every CLI
command, and argument validation for every tool. Device phases also exercise
each applicable tool on a running device.

## Quick start

```bash
# from the repo root, with a swmansion-argent-*.tgz present there:
bash scripts/e2e-full/run-e2e.sh

# a subset of phases:
bash scripts/e2e-full/run-e2e.sh --phase install,introspection,validation

# offline core only, driving the unpacked bundle (no npm install, fast):
bash scripts/e2e-full/run-e2e.sh --skip-install --phase introspection,validation
```

The harness writes two files to `scripts/e2e-full/results/`: a Markdown report
(`report-<ts>.md`) and a log of individual test cases (`e2e-<ts>.jsonl`).
A failed assertion gives the run a nonzero exit code. Skipped tests do not.

## What it does (phases)

| Phase             | Requirements                                                     | What it tests                                                                                                                                                                                                                                                                                                  |
| ----------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install`         | npm and network access                                           | `npm i -g <tgz>`, bundled binaries, global and `--local` modes of `init`, `update`, `uninstall`, telemetry, and MCP configuration generation                                                                                                                                                                   |
| `introspection`   | None beyond the bundle                                           | `--version/--help`, `tools`, `tools describe` for every published tool, feature flags, `server start/status/logs/stop`, and `link/unlink`                                                                                                                                                                      |
| `validation`      | None beyond the bundle                                           | Checks that each tool rejects missing required arguments, invalid enum values, and incorrect types where applicable.                                                                                                                                                                                           |
| `android`         | Android emulator                                                 | Exercises touch, gesture, screenshot, and app lifecycle tools.                                                                                                                                                                                                                                                 |
| `chromium`        | Electron (a bundled optional dependency) and a display           | Starts a generated Electron app and tests scrolling, dragging, tabs, cookies, and storage through CDP.                                                                                                                                                                                                         |
| `rn`              | `~/dev/bluesky` and an Android device                            | Tests the debugger, React and native profilers, and network capture against the Bluesky app.                                                                                                                                                                                                                   |
| `device-provider` | An Android device or `E2E_PROVIDER_IOS_UDID`                     | Starts Argent’s `argent-simulator-server`, publishes its descriptor, and drives the `ext:` device. Checks that Argent leaves the server running, refuses `boot-device`, respects denied capabilities, and responds to revocation.                                                                              |
| `ios-duo`         | A booted iPhone Duo simulator with DuoProbe (`E2E_IOS_DUO_UDID`) | Tests `fold` in every posture and between two intermediate angles, taps and screenshots on the active panel, flow swipes with the device open and closed, a fold outside Argent (`E2E_DUO_HINGE`), recording across a fold, `fold` in `run-sequence`, and rejection on a flat simulator (`E2E_IOS_FLAT_UDID`). |

When a phase lacks a prerequisite, the harness skips it and records the reason.
The harness has no general iOS, tvOS, or Vega phase. To run the foldable iOS
tests, run the harness on macOS with `--phase ios-duo` and set
`E2E_IOS_DUO_UDID` to the booted simulator’s UDID.

## Isolation

The harness uses a temporary `HOME`, including separate XDG base directories, so
it leaves your `~/.argent` and editor MCP configurations alone. By default, it
also uses a temporary npm prefix. Use `--system` only on a dedicated release
machine: it installs the package in the real global prefix. Pass `--keep` to
inspect the sandbox after the run.

## Providing a device

For Android phases, choose who manages the device:

- **Use a running device** on a shared machine or in CI. Pass
  `--android-serial emulator-5554`. The harness attaches to the device and
  leaves it running.
- **Let the harness manage an emulator.** Pass `--android-avd Pixel_9a`. The
  harness starts the emulator with `boot-device` and gives the React Native
  phase the same serial. Cleanup shuts the emulator down after the last phase
  that uses it, including when a run stops early.

The Chromium phase starts its own Electron app. On headless Linux, run the
entire harness under `xvfb-run` to supply `DISPLAY`. Installing `xvfb-run`
alone does not provide a display.

## RN (Bluesky) tier

```bash
E2E_RN_DIR=~/dev/bluesky E2E_RN_PKG=xyz.blueskyweb.app \
  bash scripts/e2e-full/run-e2e.sh --phase rn --android-serial <serial>
```

Build and install the Bluesky development client before the run, or set
`E2E_RN_BUILD=1` to let the harness run `expo run:android` first. The phase
skips the tests if the package is absent. If the Metro port is free, the
harness starts Metro and stops it during cleanup. It leaves an existing Metro
process running.

## Flags

```
--tgz PATH             tarball to test (default: newest swmansion-argent-*.tgz at repo root)
--phase a,b,c          subset of: install introspection validation android chromium rn device-provider ios-duo (opt-in)
--skip-install         drive the unpacked bundle directly (offline phases only; skips `install`)
--system               install to the REAL global prefix (dedicated release machine only)
--android-serial S     use an already-booted Android device
--android-avd NAME     boot this AVD via boot-device
--keep                 leave the sandbox dir for inspection
```

## Layout

```
run-e2e.sh          orchestrator: env setup, phase dispatch, report, exit code
lib/common.sh       logging, argent_cli/run_tool, assert_* helpers, server + screenshot helpers
lib/discover-tools.sh   parses `argent tools describe` into per-tool arg models
lib/report.py       JSONL -> markdown (per-phase + per-tool coverage matrix + failures)
phases/*.sh         one run_phase() per phase
harness.test.mjs    phase helpers under stubbed tool calls, in `bun run test:scripts` (needs `bun run build`)
results/            generated JSONL + report (gitignored)
```
