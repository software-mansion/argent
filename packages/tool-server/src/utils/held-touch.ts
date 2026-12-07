/**
 * A finger that a gesture-custom train left down between calls, per device,
 * so a screenshot, describe or await-ui-element can observe a pressed state.
 *
 * Only one touch sequence can be in flight on a device. Three rules keep a new
 * Down from reaching the transport while an earlier finger can still be down:
 *
 * - Every change to the held finger runs under a per-device touch lock
 *   (`withTouchLock`): a gesture-custom train on a simulator or emulator, for
 *   its whole train and the state update after it; the Down path of
 *   `sendCommand`; the safety timer; and the teardown of the device's
 *   simulator-server. So a Down from another call waits until the train has
 *   left the finger held or lifted, and the timer's Up cannot interleave with
 *   a Down. Reads (screenshot, describe) do not take the lock.
 * - The finger stays recorded until an Up for it is acknowledged. Every path
 *   that lifts it (a new Down in `releaseHeldTouch`, the safety timer, a
 *   continuing train) removes the record only after its Up succeeded, so a
 *   failed Up leaves the finger recorded for the next Down to try again.
 * - Any new touch Down (gesture-tap, gesture-swipe, pinch, rotate, a
 *   gesture-custom train starting with Down) lifts a held finger first,
 *   through `releaseHeldTouch`. If that lift fails, the error is thrown, so
 *   the new Down is not sent.
 *
 * The one exception to "only after an acknowledged Up" is a finger whose
 * simulator-server (its `owner`) is torn down. `discardHeldTouch`, run on that
 * teardown, tries its Up, but the record goes either way, since the transport
 * that could lift the finger is going away and a record pointing at it would
 * fail every later Down. The owner is then marked as disposed, so a train still
 * in flight on it when teardown ran, which records its finger only when it
 * ends, records nothing, and a lift of a finger a disposed owner holds forgets
 * it instead of sending an Up there.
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

/**
 * If the safety timer's Up fails, the timer tries again this long after, up to
 * `HELD_TOUCH_TIMER_ATTEMPTS` Ups in all. The bound keeps a transport that
 * stays broken from being retried forever in the background. After the last
 * failed attempt the finger stays recorded, without a timer: the next Down
 * still tries the Up first and fails before it is sent if the Up fails again,
 * and tearing down the device's simulator-server (stop-simulator-server, or
 * the registry recovering a dead server) drops the record.
 */
export const HELD_TOUCH_RETRY_MS = 5_000;
export const HELD_TOUCH_TIMER_ATTEMPTS = 3;

export interface HeldTouch<T = unknown> {
  /** What the holder needs to continue or lift the contact (its last event). */
  contact: T;
  /** Send the Up for this contact. */
  release: () => Promise<unknown>;
  /**
   * The transport `release` sends through (the simulator-server api). Teardown
   * of that transport drops the record only if it owns it.
   */
  owner?: unknown;
}

interface Entry extends HeldTouch {
  timer?: ReturnType<typeof setTimeout>;
  /** Ups the safety timer has sent for this finger and that failed. */
  timerFailures: number;
}

const held = new Map<string, Entry>();
/** Owners (simulator-server apis) whose teardown has started. */
const disposedOwners = new WeakSet<object>();

function isDisposed(owner: unknown): boolean {
  return typeof owner === "object" && owner !== null && disposedOwners.has(owner);
}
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

function armTimer(deviceId: string, entry: Entry, delayMs: number): void {
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    // Through the lock, like every other change to the finger, so this Up
    // cannot interleave with a train or with a Down another call sends.
    void withTouchLock(deviceId, async () => {
      // A train continued or lifted this finger while the timer waited.
      if (held.get(deviceId) !== entry) return;
      if (isDisposed(entry.owner)) {
        forget(deviceId, entry);
        return;
      }
      try {
        await entry.release();
      } catch {
        // Keep the finger recorded: it may still be down, and the next Down
        // must try the Up again before it is sent. Retry in the background
        // too, a bounded number of times (see HELD_TOUCH_RETRY_MS).
        entry.timerFailures += 1;
        if (held.get(deviceId) === entry && entry.timerFailures < HELD_TOUCH_TIMER_ATTEMPTS) {
          armTimer(deviceId, entry, HELD_TOUCH_RETRY_MS);
        }
        return;
      }
      forget(deviceId, entry);
    });
  }, delayMs);
  entry.timer.unref?.();
}

function forget(deviceId: string, entry: Entry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  if (held.get(deviceId) === entry) held.delete(deviceId);
}

/**
 * Record a finger left down on `deviceId`, replacing (not lifting) any
 * earlier one, and arm its safety timer. Call it while holding the touch lock.
 * A finger whose owner was torn down is not recorded: nothing can lift it.
 */
export function holdTouch<T>(deviceId: string, touch: HeldTouch<T>): void {
  const previous = held.get(deviceId);
  if (previous) forget(deviceId, previous);
  if (isDisposed(touch.owner)) return;
  const entry: Entry = {
    contact: touch.contact,
    release: touch.release,
    owner: touch.owner,
    timerFailures: 0,
  };
  held.set(deviceId, entry);
  armTimer(deviceId, entry, HELD_TOUCH_TIMEOUT_MS);
}

/**
 * The finger held on `deviceId`, if any, without changing it. A train that
 * continues it reads its contact here, under the touch lock, and then records
 * where it left the finger with `holdTouch`, or calls `forgetHeldTouch` once
 * an Up for it was acknowledged. Until then the record stays, so a failed
 * continuation cannot lose it.
 */
export function peekHeldTouch<T = unknown>(deviceId: string): HeldTouch<T> | undefined {
  const entry = held.get(deviceId);
  if (!entry) return undefined;
  return { contact: entry.contact as T, release: entry.release, owner: entry.owner };
}

/**
 * Drop the record of the finger held on `deviceId`: the caller has had an Up
 * for it acknowledged. Call it while holding the touch lock.
 */
export function forgetHeldTouch(deviceId: string): void {
  const entry = held.get(deviceId);
  if (entry) forget(deviceId, entry);
}

/**
 * Lift the finger held on `deviceId`, if any. Call it while holding the touch
 * lock. The record goes only once the Up succeeded. If the lift fails, the
 * finger stays recorded as it was (with whatever safety timer it has left), so
 * a later Down or the timer tries again, and the error is thrown so the caller
 * does not send a new Down over a finger that may still be down. A finger
 * whose owner was torn down is forgotten without an Up.
 */
export async function releaseHeldTouch(deviceId: string): Promise<void> {
  const entry = held.get(deviceId);
  if (!entry) return;
  if (isDisposed(entry.owner)) {
    forget(deviceId, entry);
    return;
  }
  try {
    await entry.release();
  } catch (error) {
    if (error instanceof Error) {
      error.message =
        "Could not lift the finger an earlier gesture-custom call left down, so the new " +
        `touch was not sent: ${error.message}`;
    }
    throw error;
  }
  forget(deviceId, entry);
}

/**
 * The simulator-server `owner` on `deviceId` is being torn down: try to lift a
 * finger it holds, then drop the record whether or not that Up succeeded. A
 * later server for the device is a new transport the old release cannot
 * reach, so a record kept past teardown would fail every later Down. A finger
 * another (newer) server holds is left alone.
 *
 * `owner` is marked as disposed first, before any early return: a train still
 * in flight on it records its finger only when it ends, after this has
 * returned, and `holdTouch` then drops it. This waits for the touch lock only
 * when `owner` holds a finger, so stopping a server does not wait out a train
 * that holds none.
 */
export async function discardHeldTouch(deviceId: string, owner: unknown): Promise<void> {
  if (typeof owner === "object" && owner !== null) disposedOwners.add(owner);
  if (held.get(deviceId)?.owner !== owner) return;
  await withTouchLock(deviceId, async () => {
    const entry = held.get(deviceId);
    if (!entry || entry.owner !== owner) return;
    await entry.release().catch(() => {});
    forget(deviceId, entry);
  });
}
