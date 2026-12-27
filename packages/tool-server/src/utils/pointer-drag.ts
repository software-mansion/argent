const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Point = { x: number; y: number };

// Ease-out exponent for a `momentum: false` drag, mirroring gesture-swipe: the
// pointer follows 1-(1-t)^n, so it lifts at ~0 velocity and app fling code reads
// no momentum.
const MOMENTUM_FREE_EASE_EXPONENT = 3;

// Sample floor for a momentum-free drag: the last frame carries (1/steps)^3 of
// the travel, so the 2 steps durationMs/16 leaves a 32ms drag release mid-flight
// at 12.5%, versus ~0.2% at eight. Below ~70ms those frames no longer fit one
// CDP round-trip each and the drag overruns durationMs.
const MOMENTUM_FREE_MIN_STEPS = 8;

/**
 * A left-button drag from `from` to `to` in the caller's coordinates: down,
 * moves at ~60fps over `durationMs`, up.
 */
export async function runPointerDrag(
  from: Point,
  to: Point,
  opts: { durationMs?: number; momentum?: boolean; signal?: AbortSignal; paceFromPress?: boolean },
  pointer: Record<"down" | "move" | "up", (point: Point) => Promise<void>>
): Promise<void> {
  const durationMs = opts.durationMs ?? 300;
  const momentumFree = opts.momentum === false;
  const steps = Math.max(momentumFree ? MOMENTUM_FREE_MIN_STEPS : 2, Math.round(durationMs / 16));
  const frameMs = durationMs / steps;
  // Pace every frame off one run-start deadline so each dispatch round-trip
  // (~8-10ms) counts toward its own frame and the press→release span tracks
  // durationMs - apps threshold a flick against a drag on exactly that number.
  let t0 = Date.now();
  // Last dispatched position, so an abort releases where the pointer is.
  let last = from;
  // The button is down for the whole span, so check the abort once per frame.
  const abortError = (frame: number): Error => {
    const err = new Error(
      `gesture-drag aborted - cancelled mid-drag after ${frame} of ${steps + 1} frames`
    );
    err.name = "AbortError";
    return err;
  };
  // Marks the button up before dispatching, so a release that rejects is not
  // retried by the recovery path below.
  let buttonDown: boolean;
  const release = async (point: Point): Promise<void> => {
    buttonDown = false;
    await pointer.up(point);
  };
  // Release where the pointer is: the delivered press would otherwise capture
  // every later click, and releasing at the end point delivers travel the caller
  // cancelled. Best effort - a cancel is when the session can be going away -
  // so a failed release rides along as the AbortError's `cause` rather than
  // replacing it.
  const releaseAndAbort = async (frame: number): Promise<never> => {
    const err = abortError(frame);
    try {
      await release(last);
    } catch (releaseErr) {
      err.cause = releaseErr;
    }
    throw err;
  };
  // Nothing is pressed yet, so this one only declines.
  if (opts.signal?.aborted) throw abortError(0);
  await pointer.down(from);
  buttonDown = true;
  if (opts.paceFromPress) t0 = Date.now();
  try {
    for (let i = 1; i < steps; i++) {
      if (opts.signal?.aborted) await releaseAndAbort(i);
      await sleep(Math.max(0, t0 + i * frameMs - Date.now()));
      const t = i / steps;
      const progress = momentumFree ? 1 - Math.pow(1 - t, MOMENTUM_FREE_EASE_EXPONENT) : t;
      const point = {
        x: from.x + (to.x - from.x) * progress,
        y: from.y + (to.y - from.y) * progress,
      };
      await pointer.move(point);
      last = point;
    }
    // The loop stops one short of the release, so the last frame is checked on
    // both sides of its wait: before, to skip the wait; after, to catch an abort
    // landing during it. Both report `steps` - a wait delivers no pointer events.
    if (opts.signal?.aborted) await releaseAndAbort(steps);
    // Spend the last frame's wait here rather than on another move at the
    // endpoint: a move followed by a still frame reads as a hold.
    await sleep(Math.max(0, t0 + durationMs - Date.now()));
    if (opts.signal?.aborted) await releaseAndAbort(steps);
    await release(to);
  } catch (err) {
    // A mid-drag dispatch that rejects leaves the app holding the button - a
    // session survives a timed-out send - and every later click is then read
    // as a drag. Best effort, and the caller keeps seeing the original failure.
    if (buttonDown) await release(last).catch(() => {});
    throw err;
  }
}
