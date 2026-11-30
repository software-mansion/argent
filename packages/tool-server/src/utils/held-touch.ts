/**
 * A finger that a gesture-custom train left down between calls, per device,
 * so a screenshot, describe or await-ui-element can observe a pressed state.
 *
 * Only one touch sequence can be in flight on a device. Two rules keep a new
 * Down from reaching the transport while an earlier finger can still be down:
 *
 * - Every change to the held finger runs under a per-device touch lock
 *   (`withTouchLock`). A gesture-custom train on a simulator or emulator holds
 *   that lock for its whole train and the state update after it, so a Down
 *   from another call waits until the train has left the finger held or
 *   lifted. Reads (screenshot, describe) do not take the lock.
 * - Any other touch Down (gesture-tap, gesture-swipe, pinch, rotate) lifts a
 *   held finger first, in `sendCommand`, through `releaseHeldTouch`. If that
 *   lift fails, the finger stays recorded as held (with its timer) and the
 *   error is thrown, so the new Down is not sent.
 *
 * A held finger nobody lifts is released after `HELD_TOUCH_TIMEOUT_MS`.
 *
 * This module holds no transport: the holder passes the release, so it stays
 * free of an import cycle with `simulator-client`.
 */

/**
 * A finger is released this long after a train that left it down. The
 * gesture-custom description and the docs state this value as text
 * ("30 seconds"), so the description stays statically extractable: change
 * them together.
 */
export const HELD_TOUCH_TIMEOUT_MS = 30_000;

export interface HeldTouch<T = unknown> {
  /** What the holder needs to continue or lift the contact (its last event). */
  contact: T;
  /** Send the Up for this contact. */
  release: () => Promise<unknown>;
}

interface Entry extends HeldTouch {
  timer: ReturnType<typeof setTimeout>;
}

const held = new Map<string, Entry>();
/** Tail of the per-device touch lock queue. */
const locks = new Map<string, Promise<void>>();

/**
 * Run `fn` while holding the touch lock of `deviceId`. Calls for one device
 * run one after another, in call order; the lock is not re-entrant.
 */
export async function withTouchLock<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(deviceId) ?? Promise.resolve();
  let unlock!: () => void;
  const mine = new Promise<void>((resolve) => (unlock = resolve));
  const tail = previous.then(() => mine);
  locks.set(deviceId, tail);
  await previous;
  try {
    return await fn();
  } finally {
    unlock();
    if (locks.get(deviceId) === tail) locks.delete(deviceId);
  }
}

/**
 * Record a finger left down on `deviceId`, replacing (not lifting) any
 * earlier one. Call it while holding the touch lock.
 */
export function holdTouch<T>(deviceId: string, touch: HeldTouch<T>): void {
  const previous = held.get(deviceId);
  if (previous) clearTimeout(previous.timer);
  const entry = { ...(touch as HeldTouch) } as Entry;
  entry.timer = setTimeout(() => {
    void withTouchLock(deviceId, async () => {
      // A train continued or lifted this finger while the timer waited.
      if (held.get(deviceId) !== entry) return;
      held.delete(deviceId);
      // Last resort: nothing is waiting to send a Down, so a failed lift has no caller to fail.
      await entry.release().catch(() => {});
    });
  }, HELD_TOUCH_TIMEOUT_MS);
  entry.timer.unref?.();
  held.set(deviceId, entry);
}

/**
 * Take over the finger held on `deviceId`, if any: the caller now owns lifting
 * it. Call it while holding the touch lock, and keep the lock until the
 * finger is lifted or recorded again with `holdTouch`.
 */
export function takeHeldTouch<T = unknown>(deviceId: string): HeldTouch<T> | undefined {
  const entry = held.get(deviceId);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  held.delete(deviceId);
  return { contact: entry.contact as T, release: entry.release };
}

/**
 * Lift the finger held on `deviceId`, if any. Call it while holding the touch
 * lock. If the lift fails, the finger stays recorded as held, with a new
 * timer, so a later Down or the timer tries again; the error is thrown so the
 * caller does not send a new Down over a finger that may still be down.
 */
export async function releaseHeldTouch(deviceId: string): Promise<void> {
  const touch = takeHeldTouch(deviceId);
  if (!touch) return;
  try {
    await touch.release();
  } catch (error) {
    holdTouch(deviceId, touch);
    if (error instanceof Error) {
      error.message =
        "Could not lift the finger an earlier gesture-custom call left down, so the new " +
        `touch was not sent: ${error.message}`;
    }
    throw error;
  }
}
