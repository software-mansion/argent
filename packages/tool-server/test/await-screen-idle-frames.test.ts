import { describe, expect, it } from "vitest";
import {
  FRAME_PAUSE_MS,
  FRAME_STABLE_MS,
  FRAME_WAIT_MAX_MS,
  stillVerdict,
} from "../src/tools/await-screen-idle/still-verdict";
import { pausedAfter } from "../src/utils/screen-frames";

const REQUIRED = 250;
const changedThenPaused = { paused: true, changed: true };

describe("stillVerdict", () => {
  it("holds the tree for its window when no frame stream answers", () => {
    expect(
      stillVerdict({ heldMs: 100, requiredMs: REQUIRED, frames: undefined, shortWindow: true })
    ).toEqual({
      still: false,
      waitMs: REQUIRED - 100,
    });
    expect(
      stillVerdict({ heldMs: REQUIRED, requiredMs: REQUIRED, frames: undefined, shortWindow: true })
        .still
    ).toBe(true);
  });

  it("settles on a second identical read once the screen changed and paused", () => {
    const verdict = stillVerdict({
      heldMs: FRAME_STABLE_MS,
      requiredMs: REQUIRED,
      frames: changedThenPaused,
      shortWindow: true,
    });

    expect(verdict).toEqual({ still: true, repainting: false });
  });

  it("keeps the tree's window when the screen never changed, for a reaction that comes late", () => {
    const verdict = stillVerdict({
      heldMs: FRAME_STABLE_MS,
      requiredMs: REQUIRED,
      frames: { paused: true, changed: false },
      shortWindow: true,
    });

    expect(verdict.still).toBe(false);
  });

  it("keeps a window the caller asked for", () => {
    const verdict = stillVerdict({
      heldMs: FRAME_STABLE_MS,
      requiredMs: REQUIRED,
      frames: changedThenPaused,
      shortWindow: false,
    });

    expect(verdict.still).toBe(false);
  });

  it("waits while the screen changes on every frame, though the tree holds", () => {
    const verdict = stillVerdict({
      heldMs: REQUIRED + 100,
      requiredMs: REQUIRED,
      frames: { paused: false, changed: true },
      shortWindow: true,
    });

    expect(verdict).toEqual({ still: false, waitMs: FRAME_PAUSE_MS });
  });

  it("settles a screen that never pauses on the tree alone, and says so", () => {
    const verdict = stillVerdict({
      heldMs: REQUIRED + FRAME_WAIT_MAX_MS,
      requiredMs: REQUIRED,
      frames: { paused: false, changed: true },
      shortWindow: true,
    });

    expect(verdict).toEqual({ still: true, repainting: true });
  });
});

describe("pausedAfter", () => {
  // A transition: a change every 16 ms.
  const transition = Array.from({ length: 30 }, (_, i) => 1000 + i * 16);

  it("sees no pause inside a transition", () => {
    expect(pausedAfter(transition, 1100, 1480, FRAME_PAUSE_MS)).toBe(false);
  });

  it("sees the pause after the last change", () => {
    expect(pausedAfter(transition, 1100, 1464 + FRAME_PAUSE_MS, FRAME_PAUSE_MS)).toBe(true);
  });

  it("sees a pause between two caret blinks", () => {
    const blinks = [1000, 1037, 1075, 1112, 1150, 1350, 1387, 1425];

    expect(pausedAfter(blinks, 1200, 1430, FRAME_PAUSE_MS)).toBe(true);
  });

  it("ignores a pause that ended before the tree began to hold", () => {
    const blinks = [1000, 1200, 1216, 1232, 1248];

    expect(pausedAfter(blinks, 1210, 1260, FRAME_PAUSE_MS)).toBe(false);
  });
});
