import type { ToolDependency } from "@argent/registry";
import { resolveAndroidBinary } from "./android-binary";
import { resolveVegaBinary } from "./vega-cli";
import { resolveVegaBridge } from "./vega-bridge";
import { resolveHarmonyEmulator } from "./harmony-cli";
import { resolveHdc } from "./harmony-hdc";
import { commandOnPath } from "./command-on-path";
import { argentCloudUnavailableReason } from "./argent-cloud-bin";
import { DependencyMissingError } from "./dependency-errors";

export { DependencyMissingError };

// Short TTL: a burst of tool calls pays for at most one probe per dep, yet an
// install mid-session recovers without a tool-server restart.
const CACHE_TTL_MS = 60_000;
type CacheEntry = { available: boolean; checkedAt: number };
const cache = new Map<ToolDependency, CacheEntry>();
// Why there is no Argent Cloud client to run, in Argent's words: no build for
// this platform, its platform package not installed, or an unusable
// `ARGENT_DEV_CLOUD_BIN`.
let argentCloudMissingReason: string | null = null;

// This text is what the LLM sees on a missing-dep failure, so each hint says
// how to unblock the user. The agent will run what a hint says, so each one
// names a route that works on any host, and any package-manager command names
// its platform: an unlabelled `brew install` reads as the fix on Linux too.
const INSTALL_HINTS: Record<ToolDependency, string> = {
  "xcrun":
    "Xcode command-line tools not found — iOS/tvOS simulators need a macOS host with them installed. On macOS, run `xcode-select --install` (or install Xcode from the App Store) and retry.",
  "adb":
    "Android SDK Platform Tools not found. Install `platform-tools` via Android Studio → SDK Manager or `sdkmanager 'platform-tools'` (`brew install --cask android-platform-tools` on macOS). If installed, ensure `adb` is on PATH or point `$ANDROID_HOME` (or the `android.sdkRoot` config key) at the SDK root (the resolver checks `<root>/platform-tools/adb`). Only required for Android devices and emulators.",
  "emulator":
    "Android Emulator not found. Install via Android Studio → SDK Manager → Emulator, or `sdkmanager 'emulator'`. If installed, ensure `emulator` is on PATH or point `$ANDROID_HOME` (or the `android.sdkRoot` config key) at the SDK root (the resolver checks `<root>/emulator/emulator`). Only required to launch new Android emulators via `boot-device`.",
  // Replaced by the reason the bundled client cannot run; see `probe`.
  "sim-remote": "Argent cannot run its Argent Cloud client here.",
  "vega":
    "Vega SDK CLI not found. Install the Amazon Vega SDK and run `source ~/vega/env` so `vega` (or its `kepler` alias) is on PATH; the resolver also checks `~/vega/bin/vega`. Only required for Vega (Fire TV) devices.",
  "vega-bridge":
    "No adb-protocol client for Vega devices found. Install Android SDK Platform Tools so `adb` is on PATH (or point `$ANDROID_HOME` at the SDK root), or install the Amazon Vega SDK, which ships `vda` (`vega which vda` prints its path). Only required for Vega (Fire TV) devices.",
  "harmony-emulator":
    "HarmonyOS emulator manager not found. Install DevEco Studio; a macOS install at `/Applications/DevEco-Studio.app` is found automatically, and anywhere else set `$DEVECO_STUDIO_HOME` to the directory holding `tools/emulator/Emulator` (the resolver also checks that path under `Contents/`, so a macOS app bundle works too). Only required to list or launch HarmonyOS emulators.",
  "hdc":
    "`hdc`, the HarmonyOS device connector, was not found. Install DevEco Studio (it ships `hdc` under `sdk/default/openharmony/toolchains`, and a macOS install at `/Applications/DevEco-Studio.app` is found automatically), or put `hdc` from the OpenHarmony command-line tools on PATH, or set `$DEVECO_STUDIO_HOME` to the directory holding `sdk/default/openharmony/toolchains/hdc` (the resolver also checks that path under `Contents/`, so a macOS app bundle works too). Only required to drive HarmonyOS devices.",
};

function installHint(dep: ToolDependency): string {
  if (dep !== "sim-remote" || !argentCloudMissingReason) return INSTALL_HINTS[dep];
  return `Argent cannot run its Argent Cloud client here: ${argentCloudMissingReason} Only required for remote iOS simulators.`;
}

async function probe(dep: ToolDependency): Promise<boolean> {
  // Android Studio sets ANDROID_HOME but leaves the SDK subdirs off PATH, so
  // resolve through the SDK-aware resolver — a PATH-only check would 424 on a
  // host whose SDK works fine.
  if (dep === "adb" || dep === "emulator") {
    return (await resolveAndroidBinary(dep)) !== null;
  }
  // `vega`/`kepler` is only on PATH after `source ~/vega/env`, so also let the
  // resolver check the SDK's default install location.
  if (dep === "vega") {
    return (await resolveVegaBinary()) !== null;
  }
  // `adb`, else the Vega SDK's `vda`.
  if (dep === "vega-bridge") {
    return (await resolveVegaBridge()) !== null;
  }
  // Both ship inside DevEco Studio rather than on PATH.
  if (dep === "harmony-emulator") {
    return (await resolveHarmonyEmulator()) !== null;
  }
  if (dep === "hdc") {
    return (await resolveHdc()) !== null;
  }
  if (dep === "sim-remote") {
    argentCloudMissingReason = await argentCloudUnavailableReason();
    return argentCloudMissingReason === null;
  }
  // Probe existence without invoking the dep: a bare `xcrun` can pop the Xcode
  // license dialog on first use.
  return (await commandOnPath(dep)) !== null;
}

async function isAvailable(dep: ToolDependency): Promise<boolean> {
  const now = Date.now();
  const cached = cache.get(dep);
  if (cached && now - cached.checkedAt < CACHE_TTL_MS) return cached.available;
  const available = await probe(dep);
  cache.set(dep, { available, checkedAt: now });
  return available;
}

/**
 * Probes all deps in parallel.
 *
 * @throws DependencyMissingError listing every missing dep, so the agent isn't
 * sent back for the same tool twice.
 */
export async function ensureDeps(deps: readonly ToolDependency[]): Promise<void> {
  if (deps.length === 0) return;
  const results = await Promise.all(deps.map(async (d) => [d, await isAvailable(d)] as const));
  const missing = results.filter(([, ok]) => !ok).map(([d]) => d);
  if (missing.length === 0) return;
  const message = missing.map(installHint).join(" ");
  throw new DependencyMissingError(missing, message);
}

/**
 * Single-dep convenience over `ensureDeps`. `dispatchByPlatform` already
 * preflights the matched branch's `requires`; this is for tools that pick a
 * platform path internally (e.g. `boot-device`, which has no udid to classify
 * yet).
 */
export async function ensureDep(dep: ToolDependency): Promise<void> {
  return ensureDeps([dep]);
}

/** Test-only: clear the availability cache between tests. */
export function __resetDepCacheForTests(): void {
  cache.clear();
  argentCloudMissingReason = null;
}

/**
 * Test-only: mark deps available so the preflight doesn't reach the probe and
 * show up in tests' `execFile` mocks.
 */
export function __primeDepCacheForTests(deps: ToolDependency[]): void {
  const now = Date.now();
  for (const d of deps) cache.set(d, { available: true, checkedAt: now });
}
