import type { DeviceInfo } from "@argent/registry";
import { claimKey } from "./device-claims";
import { withKeyedLock } from "./keyed-lock";
import { pinStatusBar, restoreStatusBar } from "./status-bar";

/**
 * How many holders pin each device's status bar. A replay and a live
 * recording can pin one device at once (a recorded `tool: e2e-execute` step),
 * and the first to end must not clear the bar the other still relies on.
 */
const holders = new Map<string, number>();

/** Serializes each device's pin and restore, so a restore never lands after a newer pin. */
const pinLocks = new Map<string, Promise<unknown>>();

/** Ends one hold. The last one restores the status bar. */
export type StatusBarRelease = () => Promise<void>;

/**
 * Pins the status bar of `device` (see {@link pinStatusBar}) until every holder
 * released it. Returns the release, or null when nothing is pinned: the device
 * has no status bar to pin, the pin failed, or `signal` was already aborted.
 */
export function holdStatusBar(
  device: DeviceInfo,
  signal?: AbortSignal
): Promise<StatusBarRelease | null> {
  const key = claimKey(device.id);
  return withKeyedLock(pinLocks, key, async () => {
    if (signal?.aborted) return null;
    const count = holders.get(key) ?? 0;
    if (count === 0 && !(await pinStatusBar(device, signal))) return null;
    holders.set(key, count + 1);
    let released = false;
    return () => {
      if (released) return Promise.resolve();
      released = true;
      return withKeyedLock(pinLocks, key, async () => {
        const left = (holders.get(key) ?? 1) - 1;
        if (left > 0) {
          holders.set(key, left);
          return;
        }
        holders.delete(key);
        await restoreStatusBar(device);
      });
    };
  });
}

/**
 * Pins the status bar of `device` again while a holder relies on it, after a
 * run that restored it without a hold: the version 1 runner.
 */
export function reassertStatusBar(device: DeviceInfo): Promise<void> {
  const key = claimKey(device.id);
  return withKeyedLock(pinLocks, key, async () => {
    if ((holders.get(key) ?? 0) > 0) await pinStatusBar(device);
  });
}

export function __resetStatusBarHoldsForTesting(): void {
  holders.clear();
  pinLocks.clear();
}
