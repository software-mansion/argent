import type { FrameState } from "../../utils/screen-frames";

/**
 * The pause between two changed frames that tells a still screen from one in
 * a transition, which changes every frame. The caret of a focused field
 * blinks in bursts 200 to 500 ms apart.
 */
export const FRAME_PAUSE_MS = 100;
/**
 * Once the screen changed and then paused, the tree only has to read the same
 * twice this far apart.
 */
export const FRAME_STABLE_MS = 50;
/**
 * How long past the tree's own window a screen that never pauses (a spinner, a
 * video) is waited for before the tree alone settles it. A push or pop on
 * iOS 26 repaints for about 1.1 s; its tree is final after about 0.4 s.
 */
export const FRAME_WAIT_MAX_MS = 700;

export interface StillInput {
  /** How long the tree has read the same. */
  heldMs: number;
  /** The tree's window without frames. */
  requiredMs: number;
  /** Undefined with no frame stream, or one that sent nothing. */
  frames: FrameState | undefined;
  /** A pause after a change may shorten the tree's window: the caller asked for no window of its own. */
  shortWindow: boolean;
}

export type StillVerdict = { still: true; repainting: boolean } | { still: false; waitMs: number };

export function stillVerdict({
  heldMs,
  requiredMs,
  frames,
  shortWindow,
}: StillInput): StillVerdict {
  if (frames === undefined) return heldFor(requiredMs - heldMs);
  if (frames.paused) {
    const windowMs = shortWindow && frames.changed ? FRAME_STABLE_MS : requiredMs;
    return heldFor(windowMs - heldMs);
  }
  const giveUpInMs = requiredMs + FRAME_WAIT_MAX_MS - heldMs;
  if (giveUpInMs <= 0) return { still: true, repainting: true };
  return { still: false, waitMs: Math.min(FRAME_PAUSE_MS, giveUpInMs) };
}

function heldFor(remainingMs: number): StillVerdict {
  return remainingMs <= 0
    ? { still: true, repainting: false }
    : { still: false, waitMs: remainingMs };
}
