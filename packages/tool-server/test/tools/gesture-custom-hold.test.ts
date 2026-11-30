import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gestureCustomTool } from "../../src/tools/gesture-custom";
import { gestureTapTool } from "../../src/tools/gesture-tap";
import { HELD_TOUCH_TIMEOUT_MS } from "../../src/utils/held-touch";

// The real sendCommand over a recording transport, so the "a new Down lifts a
// held finger" rule in sendCommand is exercised, not mocked away.
const udid = "emulator-5554";
const touches: string[] = [];
let failNext: Error | undefined;
const api = {
  deviceId: udid,
  transport: {
    touch(opts: { type: string; x: number; y: number }) {
      touches.push(`${opts.type}@${opts.x},${opts.y}`);
      if (failNext) {
        const error = failNext;
        failNext = undefined;
        throw error;
      }
    },
  },
};
const services = { simulatorServer: api } as never;

type Events = Parameters<typeof gestureCustomTool.execute>[1]["events"];

describe("gesture-custom holding a finger down between calls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    touches.length = 0;
    failNext = undefined;
  });
  afterEach(async () => {
    // Lift anything a test left down so state does not leak between tests.
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  // Play one train through its frame delays without firing the hold timeout.
  const run = async (events: Events) => {
    const pending = gestureCustomTool.execute(services, { udid, events });
    const settled = pending.then(
      () => undefined,
      () => undefined
    );
    await vi.advanceTimersByTimeAsync(16 * (events.length + 1));
    await settled;
    return pending;
  };

  it("returns with the finger down after a Down-only train, and a later Up lifts it", async () => {
    expect(await run([{ type: "Down", x: 0.5, y: 0.5 }])).toEqual({ events: 1, held: true });
    expect(touches).toEqual(["Down@0.5,0.5"]);

    expect(await run([{ type: "Up", x: 0.5, y: 0.5 }])).toEqual({ events: 1 });
    expect(touches).toEqual(["Down@0.5,0.5", "Up@0.5,0.5"]);

    // The release cancelled the safety timer: no second Up.
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toHaveLength(2);
  });

  it("continues a held finger with Moves and stays held until an Up", async () => {
    await run([{ type: "Down", x: 0.5, y: 0.5 }]);
    expect(await run([{ type: "Move", x: 0.5, y: 0.4 }])).toEqual({ events: 1, held: true });
    expect(await run([{ type: "Up", x: 0.5, y: 0.3 }])).toEqual({ events: 1 });
    expect(touches).toEqual(["Down@0.5,0.5", "Move@0.5,0.4", "Up@0.5,0.3"]);
  });

  it("lifts a held finger after the timeout if no later train does", async () => {
    await run([{ type: "Down", x: 0.3, y: 0.4 }]);
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS - 100);
    expect(touches).toEqual(["Down@0.3,0.4"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(touches).toEqual(["Down@0.3,0.4", "Up@0.3,0.4"]);
  });

  it("lifts a held finger before a new train starts with Down", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    expect(
      await run([
        { type: "Down", x: 0.6, y: 0.6 },
        { type: "Up", x: 0.6, y: 0.6 },
      ])
    ).toEqual({ events: 2 });
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2", "Down@0.6,0.6", "Up@0.6,0.6"]);
  });

  it("lifts a held finger before another tool's Down, and the timer does not fire later", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    const tap = gestureTapTool.execute(services, { udid, x: 0.7, y: 0.7 }, undefined as never);
    await vi.advanceTimersByTimeAsync(500);
    await tap;
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2", "Down@0.7,0.7", "Up@0.7,0.7"]);
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toHaveLength(4);
  });

  it("lifts the held finger when a continuing train fails", async () => {
    await run([{ type: "Down", x: 0.5, y: 0.5 }]);
    failNext = new Error("socket closed");
    await expect(run([{ type: "Move", x: 0.5, y: 0.4 }])).rejects.toThrow("socket closed");
    expect(touches).toEqual(["Down@0.5,0.5", "Move@0.5,0.4", "Up@0.5,0.5"]);
  });

  // Review on #2117: a continuation that waits out its first delayMs must keep
  // the contact, so a Down from another call cannot go out over it.
  it("makes another caller's Down wait for a continuing train with a delay", async () => {
    await run([{ type: "Down", x: 0.1, y: 0.1 }]);
    const move = gestureCustomTool.execute(services, {
      udid,
      events: [{ type: "Move", x: 0.2, y: 0.2, delayMs: 500 }],
    });
    // The tap starts while the Move waits its delay.
    await vi.advanceTimersByTimeAsync(10);
    const tap = gestureTapTool.execute(services, { udid, x: 0.9, y: 0.9 }, undefined as never);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await move).toEqual({ events: 1, held: true });
    await tap;
    expect(touches).toEqual([
      "Down@0.1,0.1",
      "Move@0.2,0.2",
      // The tap lifts the finger the continuation left held, where it now is.
      "Up@0.2,0.2",
      "Down@0.9,0.9",
      "Up@0.9,0.9",
    ]);
  });

  it("makes a second train wait for a continuing train with a delay", async () => {
    await run([{ type: "Down", x: 0.1, y: 0.1 }]);
    const move = gestureCustomTool.execute(services, {
      udid,
      events: [{ type: "Move", x: 0.2, y: 0.2, delayMs: 500 }],
    });
    await vi.advanceTimersByTimeAsync(10);
    const next = gestureCustomTool.execute(services, {
      udid,
      events: [
        { type: "Down", x: 0.8, y: 0.8 },
        { type: "Up", x: 0.8, y: 0.8 },
      ],
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await move;
    expect(await next).toEqual({ events: 2 });
    expect(touches).toEqual([
      "Down@0.1,0.1",
      "Move@0.2,0.2",
      "Up@0.2,0.2",
      "Down@0.8,0.8",
      "Up@0.8,0.8",
    ]);
  });

  // Review on #2117: if the Up that lifts a held finger fails, the new gesture
  // must fail without its Down, and the finger must stay recorded as held.
  it("fails another tool's gesture without its Down when lifting the held finger fails", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failNext = new Error("socket closed");
    const tap = gestureTapTool.execute(services, { udid, x: 0.7, y: 0.7 }, undefined as never);
    const settled = tap.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    const error = await settled;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Could not lift the finger.*socket closed/);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);

    // The next Down tries the lift again before it is sent.
    const retry = gestureTapTool.execute(services, { udid, x: 0.7, y: 0.7 }, undefined as never);
    await vi.advanceTimersByTimeAsync(500);
    await retry;
    expect(touches).toEqual([
      "Down@0.2,0.2",
      "Up@0.2,0.2",
      "Up@0.2,0.2",
      "Down@0.7,0.7",
      "Up@0.7,0.7",
    ]);
  });

  it("fails a new train without its Down when lifting the held finger fails", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failNext = new Error("socket closed");
    await expect(
      run([
        { type: "Down", x: 0.6, y: 0.6 },
        { type: "Up", x: 0.6, y: 0.6 },
      ])
    ).rejects.toThrow(/Could not lift the finger.*socket closed/);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);
  });

  it("keeps the safety timer after a failed lift", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failNext = new Error("socket closed");
    const tap = gestureTapTool.execute(services, { udid, x: 0.7, y: 0.7 }, undefined as never);
    const settled = tap.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    await settled;
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2", "Up@0.2,0.2"]);
  });
});
