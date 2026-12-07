import * as fs from "node:fs";
import { ServiceState, type Registry } from "@argent/registry";
import {
  NATIVE_DEVTOOLS_NAMESPACE,
  nativeDevtoolsRef,
  type NativeDevtoolsApi,
} from "../blueprints/native-devtools";
import { classifyDevice, isIosPhysicalUdid } from "./device-info";
import { externalClaimForAnyId, externalClaimForNativeId } from "./external-devices";
import {
  configuredAdditionalDeviceSets,
  rememberDeviceSet,
  simctlPrefix,
  type DeviceSetPath,
} from "./ios-device-sets";
import { execSimctl, SimctlTimeoutError } from "./simctl-exec";
import { anySimulatorProcessRunning } from "./simulator-processes";
import { xcodeFirstLaunchPending, xcodeInstallInstruction } from "./xcode-first-launch";

const POLL_INTERVAL_MS = 10_000;
/** Ceiling, in ticks, on the polls skipped while `simctl` keeps timing out (5 min). */
const MAX_BACKOFF_TICKS = 29;

/**
 * Most polls to sit out after a lent simulator's attach keeps failing, about
 * five minutes. Each failure in a row doubles the wait up to this.
 */
const MAX_ATTACH_BACKOFF_POLLS = 30;

/** Cap on {@link armSimulator}, so a tool call never waits on the arming for longer. */
const ARM_WAIT_MS = 15_000;

const NATIVE_DEVTOOLS_URN_PREFIX = `${NATIVE_DEVTOOLS_NAMESPACE}:`;

let armTarget: (udid: string) => Promise<void> = () => Promise.resolve();
let forgetTarget: (urn: string) => void = () => {};

/**
 * Arms native-devtools injection on a simulator a tool is about to drive, and so
 * makes the watcher keep it armed. Awaited before a tool can start an app on a
 * local iOS or Apple TV simulator, so the app does not start uninjected.
 * Concurrent calls for one simulator share one attempt and one deadline.
 * Settles after the attempt or {@link ARM_WAIT_MS}, at once when no watcher
 * runs or `ARGENT_SIMULATOR_WATCH_UDIDS` leaves the simulator out, and never
 * rejects.
 */
export function armSimulator(udid: string): Promise<void> {
  return armTarget(udid);
}

/** Stops the watcher from re-arming the simulator of this native-devtools URN. */
export function forgetSimulatorTarget(urn: string): void {
  forgetTarget(urn);
}

async function getBootedUdidsInSet(
  deviceSet: DeviceSetPath,
  signal: AbortSignal
): Promise<Set<string>> {
  const stdout = await execSimctl([...simctlPrefix(deviceSet), "list", "devices", "--json"], {
    signal,
  });
  const data = JSON.parse(stdout) as {
    devices: Record<string, Array<{ udid: string; state: string }>>;
  };
  const udids = new Set<string>();
  for (const devices of Object.values(data.devices)) {
    for (const device of devices) {
      if (device.state === "Booted") {
        udids.add(device.udid);
        // Warm the UDID → device-set map so ios-host's simctl spawns — including
        // the cache-only ax-daemon one — target the right set.
        rememberDeviceSet(device.udid, deviceSet);
      }
    }
  }
  return udids;
}

/**
 * Booted simulators across the default set and every configured additional set.
 * Throws if any set fails, so the caller skips the tick instead of reading a
 * transient error as "everything shut down". A configured set whose directory is
 * missing is not queried — querying would make simctl materialize it. Every
 * set's call settles before this does, so a tick never leaves one running, and
 * a timeout wins over other failures so the caller backs off.
 */
async function getBootedUdids(signal: AbortSignal): Promise<Set<string>> {
  const sets: DeviceSetPath[] = [
    null,
    ...configuredAdditionalDeviceSets().filter((p) => fs.existsSync(p)),
  ];
  const perSet = await Promise.allSettled(sets.map((set) => getBootedUdidsInSet(set, signal)));
  const failures = perSet.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  if (failures.length) {
    throw failures.find((err) => err instanceof SimctlTimeoutError) ?? failures[0];
  }
  return new Set(perSet.flatMap((r) => (r.status === "fulfilled" ? [...r.value] : [])));
}

async function initUdid(
  registry: Registry,
  udid: string,
  trackedServices: Map<string, NativeDevtoolsApi>
): Promise<boolean> {
  // A tool call can have started the service before this poll, and the
  // simulator can have rebooted since, out of the watcher's sight.
  const started = await runningNativeDevtools(registry, udid);
  const service = started ?? (await resolveNativeDevtools(registry, udid));
  if (!service) return false;
  trackedServices.set(udid, service);
  await started?.reverifyEnv().catch(() => {});
  return true;
}

function simulatorNativeDevtoolsRef(udid: string) {
  // tvOS sims are also platform "ios" (classified by UDID shape) and
  // native-devtools covers them: its ensureEnv picks the TVOSSIMULATOR dylib
  // slice.
  return nativeDevtoolsRef({ id: udid, platform: "ios", kind: "simulator" });
}

async function resolveNativeDevtools(
  registry: Registry,
  udid: string
): Promise<NativeDevtoolsApi | null> {
  const ndRef = simulatorNativeDevtoolsRef(udid);
  try {
    return await registry.resolveService<NativeDevtoolsApi>(ndRef.urn, ndRef.options);
  } catch {
    // Factory tolerates env-init failure; a throw here is structural.
    return null;
  }
}

/**
 * Skips a provider's simulator: the provider owns its injection, and a tool that
 * needs native devtools there attaches through its own call. A service that
 * already runs gets another attempt, as one that failed while the simulator was
 * shut down has no env; a new one makes its attempt in its factory.
 */
async function armNow(registry: Registry, udid: string): Promise<void> {
  if (externalClaimForAnyId(udid)) return;
  const running = await runningNativeDevtools(registry, udid);
  if (running) {
    await running.ensureEnvReady().catch(() => {});
    return;
  }
  await resolveNativeDevtools(registry, udid);
}

/** The simulator's native-devtools service if one is running, without starting one. */
async function runningNativeDevtools(
  registry: Registry,
  udid: string
): Promise<NativeDevtoolsApi | null> {
  const urn = simulatorNativeDevtoolsRef(udid).urn;
  try {
    if (registry.getServiceState(urn) !== ServiceState.RUNNING) return null;
  } catch {
    return null;
  }
  return resolveNativeDevtools(registry, udid);
}

async function armWithinCap(registry: Registry, udid: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ARM_WAIT_MS);
    timer.unref();
  });
  try {
    await Promise.race([armNow(registry, udid), cap]);
  } finally {
    clearTimeout(timer);
  }
}

export function startSimulatorWatcher(registry: Registry): {
  stop: () => void;
  ready: Promise<void>;
} {
  const configuredUdids = process.env.ARGENT_SIMULATOR_WATCH_UDIDS;
  // An empty CI lease must match nothing. Only an unset variable watches all UDIDs.
  const allowedUdids =
    configuredUdids === undefined
      ? undefined
      : new Set(configuredUdids.split(",").map((id) => id.trim().toUpperCase()));
  const isWatched = (udid: string): boolean =>
    !allowedUdids || allowedUdids.has(udid.toUpperCase());
  const trackedServices = new Map<string, NativeDevtoolsApi>();
  /**
   * Simulators a tool has targeted: every one whose native-devtools service
   * started, until something other than the watcher disposes that service, such
   * as stop-all-simulator-servers. Only these are armed, and re-armed after a
   * reboot, so a simulator another project or session drives keeps its own
   * environment. Keyed by the upper-case UDID, holding the spelling the tool
   * used, so the watcher adopts the tool's service instead of starting a second
   * one that would take over its socket.
   */
  const targetedUdids = new Map<string, string>();
  /** Services the watcher itself disposes, whose simulators stay targeted. */
  const watcherDisposals = new Set<string>();

  /**
   * Skipped UDIDs, so the reason is logged once per boot rather than per tick.
   */
  const reportedSkips = new Set<string>();
  /** Kills any `simctl` still running when the watcher stops. */
  const stopController = new AbortController();
  /**
   * Polls in a row whose `simctl` timed out. Each one doubles the ticks skipped
   * before the next attempt, since every attempt restarts the hung `xcodebuild
   * -runFirstLaunch`; the first also logs the hint, once per outage. Counted in
   * ticks rather than wall-clock time, so a clock change cannot stretch it.
   */
  let consecutiveTimeouts = 0;
  let ticksToSkip = 0;
  /** Whether the current wait for Xcode's component install has been logged. */
  let firstLaunchReported = false;

  /**
   * True while `simctl` would start Xcode's component install, so this tick must
   * not call it. A tick like that calls no `simctl` and restarts no `xcodebuild`, so
   * it is no timeout: it also drops any backoff, or the first poll after the
   * install would wait out what is left of it.
   */
  function simctlWouldStartInstall(): boolean {
    if (!xcodeFirstLaunchPending("simctl")) {
      firstLaunchReported = false;
      return false;
    }
    consecutiveTimeouts = 0;
    ticksToSkip = 0;
    if (!firstLaunchReported) {
      firstLaunchReported = true;
      process.stderr.write(
        `[simulator-watcher] Xcode has not finished installing its system components, so ` +
          `simulators are not polled until it has. To install them, ${xcodeInstallInstruction()}.\n`
      );
    }
    return true;
  }

  /**
   * Lent simulators whose attach failed, with the failures in a row and the
   * polls left to sit out. A provider that accepts and then hangs up or one
   * that stopped listening, would otherwise be dialled on every poll and log a
   * service error each time.
   *
   * The wait is not free. The watcher resolves the raw UDID, while a tool call
   * that uses the `ext:` id from `list-devices` resolves its own service and
   * dials the provider itself, so it never uses the watcher's connection. A
   * tool call by raw UDID during the wait attaches a service the watcher does
   * not track, so if the simulator shuts down before the next attempt the
   * watcher does not dispose it and only the provider hanging up ends it.
   */
  const attachBackoff = new Map<string, { failures: number; pollsLeft: number }>();

  /**
   * Split the targeted booted set into the simulators the watcher may drive and the ones
   * a provider claims.
   *
   * `ours` drops the claimed simulators whose provider withheld
   * `native-devtools`. The capability gate would refuse them anyway, but
   * resolving a service that throws on every tick would fill the registry with
   * error entries. This way the watcher never asks.
   *
   * `claimed` holds every claim, granted or not, because what a claim changes
   * is who owns the injection; and that is true of a granted one too. A granted
   * claim stays in `ours` as well, the watcher still resolves a service for it,
   * just one that attaches to the provider's agent instead of arming its own.
   */
  function withoutForeignSimulators(booted: Set<string>): {
    ours: Set<string>;
    claimed: Set<string>;
  } {
    const ours = new Set<string>();
    const claimed = new Set<string>();

    for (const udid of booted) {
      if (!isWatched(udid)) continue;
      const claim = externalClaimForNativeId(udid);

      if (!claim) {
        reportedSkips.delete(udid);
        ours.add(udid);
        continue;
      }

      claimed.add(udid);

      if (claim.capabilities.has("native-devtools")) {
        reportedSkips.delete(udid);
        ours.add(udid);
        continue;
      }

      if (!reportedSkips.has(udid)) {
        reportedSkips.add(udid);
        process.stderr.write(
          `[simulator-watcher] skipping ${udid}: ${claim.provider.name} offers it without the ` +
            `'native-devtools' capability, so argent leaves its devtools environment alone\n`
        );
      }
    }

    for (const udid of reportedSkips) {
      if (!booted.has(udid)) reportedSkips.delete(udid);
    }

    return { ours, claimed };
  }

  /**
   * Give a newly claimed simulator's devtools environment back to its provider.
   *
   * A provider that boots a simulator arms its own injection and then publishes
   * the descriptor, so an arm landing in between finds an unclaimed simulator
   * and arms over it. Once the claim appears the environment is the provider's
   * business, whatever it granted/ `NATIVE_DEVTOOLS_IOS_CDP_SOCKET` names our
   * socket and launchd holds it for the rest of the boot, so the provider's own
   * agent would dial us rather than the provider.
   *
   * Letting go of the service is not enough on its own, hence the withdrawal.
   * Dropping it afterwards is what makes the grant's own answer apply. A
   * granted claim re-resolves on the pass below into attach mode, where the
   * provider owns the injection and we borrow its agent and an ungranted one is
   * simply not ours to hold any more.
   *
   * Best-effort and one attempt. The UDID leaves `trackedServices` either way,
   * so there is nothing to retry against and a failure only leaves what was
   * already there.
   */
  async function handBackClaimed(claimed: Set<string>): Promise<void> {
    for (const udid of claimed) {
      // A tool call can have armed it before any poll took the service up.
      const service = trackedServices.get(udid) ?? (await runningNativeDevtools(registry, udid));
      /*
       * `armsEnv` is false for a service that already attaches to a provider,
       * which is every service resolved after the claim was published. Only one
       * resolved before it has anything of ours on the device.
       */
      if (!service?.armsEnv) continue;

      trackedServices.delete(udid);

      await service.withdrawEnv().catch((err: unknown) => {
        process.stderr.write(
          `[simulator-watcher] could not hand ${udid}'s devtools environment back to its ` +
            `provider: ${String(err)}\n`
        );
      });

      await disposeAsWatcher(udid);
    }
  }

  async function disposeAsWatcher(udid: string): Promise<void> {
    watcherDisposals.add(udid);
    try {
      await registry.disposeService(simulatorNativeDevtoolsRef(udid).urn);
    } catch {
      // Best-effort, like every other dispose here.
    } finally {
      watcherDisposals.delete(udid);
    }
  }

  /** The booted simulators a tool has targeted, under the tool's spelling. */
  function onlyTargeted(booted: Set<string>): Set<string> {
    return new Set([...booted].flatMap((udid) => targetedUdids.get(udid.toUpperCase()) ?? []));
  }

  /**
   * Only a local simulator the watcher may arm counts as targeted, so a cloud
   * simulator, a physical iPhone, or a simulator `ARGENT_SIMULATOR_WATCH_UDIDS`
   * leaves out does not keep the interval polling.
   */
  function noteTargeted(urn: string, _from: ServiceState, to: ServiceState): void {
    if (!urn.startsWith(NATIVE_DEVTOOLS_URN_PREFIX)) return;
    const udid = urn.slice(NATIVE_DEVTOOLS_URN_PREFIX.length);
    if (classifyDevice(udid) !== "ios" || isIosPhysicalUdid(udid) || !isWatched(udid)) return;
    const key = udid.toUpperCase();
    if (to === ServiceState.RUNNING) {
      if (!targetedUdids.has(key)) targetedUdids.set(key, udid);
    } else if (to === ServiceState.IDLE && !watcherDisposals.has(udid)) {
      if (targetedUdids.get(key) === udid) targetedUdids.delete(key);
      trackedServices.delete(udid);
    }
  }

  async function poll(shouldBlockUntilSettled: boolean): Promise<void> {
    let booted: Set<string>;
    let claimed: Set<string>;
    try {
      ({ ours: booted, claimed } = withoutForeignSimulators(
        onlyTargeted(await getBootedUdids(stopController.signal))
      ));
    } catch (err) {
      if (err instanceof SimctlTimeoutError) {
        consecutiveTimeouts += 1;
        ticksToSkip = Math.min(2 ** consecutiveTimeouts - 1, MAX_BACKOFF_TICKS);
        if (consecutiveTimeouts === 1) {
          process.stderr.write(
            `[simulator-watcher] ${err.message}; retrying with backoff until it does. ` +
              `If Xcode was just updated, ${xcodeInstallInstruction()}.\n`
          );
        }
      }
      // xcrun unavailable or transient error — skip this tick
      return;
    }
    consecutiveTimeouts = 0;

    /**
     * Before the init pass, so a granted claim re-resolves into attach mode on
     * the same tick rather than staying armed for another ten seconds.
     */
    await handBackClaimed(claimed);

    for (const udid of attachBackoff.keys()) {
      if (!booted.has(udid) || !claimed.has(udid)) attachBackoff.delete(udid);
    }

    // Read again after the hand-back, which a stop-all can overlap.
    const newUdids = [...booted].filter((udid) => {
      if (!targetedUdids.has(udid.toUpperCase()) || trackedServices.has(udid)) return false;

      const backoff = attachBackoff.get(udid);

      if (backoff && backoff.pollsLeft > 0) {
        backoff.pollsLeft -= 1;
        return false;
      }

      return true;
    });

    const attemptInit = async (udid: string): Promise<void> => {
      const attached = await initUdid(registry, udid, trackedServices);

      if (!claimed.has(udid)) return;

      if (attached) {
        attachBackoff.delete(udid);
        return;
      }

      const failures = (attachBackoff.get(udid)?.failures ?? 0) + 1;

      attachBackoff.set(udid, {
        failures,
        pollsLeft: Math.min(2 ** (failures - 1), MAX_ATTACH_BACKOFF_POLLS),
      });
    };

    const pendingAttempts: Promise<unknown>[] = newUdids.map((udid) => attemptInit(udid));

    for (const [udid, service] of trackedServices) {
      if (!booted.has(udid)) continue;
      /**
       * Not only after a recorded failure: a setup refused while Xcode's install
       * was pending records none, and nothing else arms the simulator for an app
       * launched outside argent. A given-up service is polled too: it resolves at
       * once and retries in the background at most once per cooldown.
       */
      if (!service.isEnvSetup()) {
        pendingAttempts.push(service.ensureEnvReady().catch(() => {}));
      }
    }

    // Neither attempt kind rejects: initUdid and the ensureEnvReady retry catch.
    if (shouldBlockUntilSettled) await Promise.all(pendingAttempts);

    /**
     * Shut down, so there is no environment left to hand anywhere, launchd took
     * it with the boot. A simulator that is merely claimed left `booted` via
     * `handBackClaimed` above, which withdraws first.
     */
    for (const udid of [...trackedServices.keys()]) {
      if (booted.has(udid)) continue;
      trackedServices.delete(udid);
      void disposeAsWatcher(udid);
    }
  }

  /**
   * True when an interval poll could change nothing whatever the host runs. Its
   * answer is filtered down to the targeted simulators, so with none targeted
   * and none tracked it would be read for nothing.
   */
  function pollIsIdle(): boolean {
    return trackedServices.size === 0 && targetedUdids.size === 0;
  }

  /**
   * Whether a poll that is not idle could change anything. With none tracked, it
   * can only find a targeted simulator that booted, which needs a `launchd_sim`
   * on the host. A tracked simulator is always polled, so its shutdown is seen
   * and it is armed again after a reboot.
   */
  async function pollCanChangeAnything(): Promise<boolean> {
    return trackedServices.size > 0 || anySimulatorProcessRunning();
  }

  registry.events.on("serviceStateChange", noteTargeted);
  const armsInFlight = new Map<string, Promise<void>>();
  const armThisWatcher = (udid: string): Promise<void> => {
    if (!isWatched(udid)) return Promise.resolve();
    const key = udid.toUpperCase();
    const existing = armsInFlight.get(key);
    if (existing) return existing;
    const spelling = targetedUdids.get(key) ?? udid;
    const arming = armWithinCap(registry, spelling).finally(() => armsInFlight.delete(key));
    armsInFlight.set(key, arming);
    return arming;
  };
  armTarget = armThisWatcher;
  const forgetThisWatcher = (urn: string): void => {
    for (const [key, udid] of targetedUdids) {
      if (simulatorNativeDevtoolsRef(udid).urn === urn) targetedUdids.delete(key);
    }
  };
  forgetTarget = forgetThisWatcher;

  // Settles once the first poll has read the booted simulators, once the
  // bounded simctl call fails, or at once while Xcode's install is pending.
  const ready = simctlWouldStartInstall() ? Promise.resolve() : poll(true);

  // A tick that lands while the previous poll is still running, or inside the
  // backoff after a timeout, is skipped, so a slow simctl never has more than one
  // call in flight. Every await in a poll is bounded, so neither holds forever. A
  // tick whose poll could change nothing calls no simctl either, and an idle one
  // reads nothing at all. The first poll above is not gated, so `ready` still
  // reads the booted simulators once.
  let inFlight: Promise<void> | null = ready.catch(() => {}).finally(() => (inFlight = null));
  const interval = setInterval(() => {
    if (inFlight || pollIsIdle()) return;
    if (simctlWouldStartInstall()) return;
    if (ticksToSkip > 0) {
      ticksToSkip -= 1;
      return;
    }
    inFlight = pollCanChangeAnything()
      .then((useful) => (useful && !stopController.signal.aborted ? poll(false) : undefined))
      .catch(() => {})
      .finally(() => (inFlight = null));
  }, POLL_INTERVAL_MS);

  return {
    stop: () => {
      registry.events.off("serviceStateChange", noteTargeted);
      if (armTarget === armThisWatcher) armTarget = () => Promise.resolve();
      if (forgetTarget === forgetThisWatcher) forgetTarget = () => {};
      clearInterval(interval);
      stopController.abort();
    },
    ready,
  };
}
