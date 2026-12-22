import { isPhoneLocked } from "./devicectl";

const WAITING_FOR_UNLOCK_RE = /because the device is locked/;
const UNLOCK_GRACE_MS = 20_000;

/**
 * A check for the runner's launch log that throws once the phone has stayed
 * locked for the grace period, since xcodebuild waits for the unlock without a
 * limit. The log keeps its locked line after the unlock, so devicectl decides
 * whether the phone is still locked.
 */
export function createLockedPhoneCheck(udid: string): (logText: string) => Promise<void> {
  let waitingSince: number | null = null;

  return async (logText) => {
    if (!WAITING_FOR_UNLOCK_RE.test(logText)) return;

    waitingSince ??= Date.now();
    if (Date.now() - waitingSince < UNLOCK_GRACE_MS) return;

    if (await isPhoneLocked(udid)) {
      throw new Error(
        `the iPhone stayed locked for ${UNLOCK_GRACE_MS / 1000} s. Ask the user to unlock it and ` +
          `keep the screen on, then retry the same call`
      );
    }
    waitingSince = null;
  };
}
