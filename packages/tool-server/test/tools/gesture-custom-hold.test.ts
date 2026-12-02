import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gestureCustomTool } from "../../src/tools/gesture-custom";
import { gestureTapTool } from "../../src/tools/gesture-tap";
import {
  discardHeldTouch,
  HELD_TOUCH_RETRY_MS,
  HELD_TOUCH_TIMEOUT_MS,
  HELD_TOUCH_TIMER_ATTEMPTS,
} from "../../src/utils/held-touch";

// The real sendCommand over a recording transport, so the "a new Down lifts a
// held finger" rule in sendCommand is exercised, not mocked away.
const udid = "emulator-5554";
const touches: string[] = [];
let failNext: Error | undefined;
/** Every Up fails while set, as on a transport that stays broken. */
let failUps: Error | undefined;
/** The next touch waits for this before it is acknowledged (or refused). */
let gateNext: Promise<void> | undefined;
const api = {
  deviceId: udid,
  transport: {
    touch(opts: { type: string; x: number; y: number }) {
      touches.push(`${opts.type}@${opts.x},${opts.y}`);
      const gate = gateNext;
      gateNext = undefined;
      const settle = () => {
        if (failUps && opts.type === "Up") throw failUps;
        if (failNext) {
          const error = failNext;
          failNext = undefined;
          throw error;
        }
      };
      if (gate) return gate.then(settle);
      settle();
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
    failUps = undefined;
    gateNext = undefined;
  });
  afterEach(async () => {
    // Lift anything a test left down so state does not leak between tests: a
    // new train's Down lifts a held finger, even one whose timer gave up.
    failNext = undefined;
    failUps = undefined;
    gateNext = undefined;
    await run([
      { type: "Down", x: 0, y: 0 },
      { type: "Up", x: 0, y: 0 },
    ]).catch(() => undefined);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  const tap = async (x: number, y: number) => {
    const pending = gestureTapTool.execute(services, { udid, x, y }, undefined as never);
    const settled = pending.then(
      () => undefined,
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(500);
    return settled;
  };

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

  // Review on #2117: a failed Up from the safety timer must not forget the
  // finger, or the next Down goes out over a finger that may still be down.
  it("retries a failed timer Up before another tool's Down, and sends the Down only after it succeeds", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failNext = new Error("socket closed");
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);

    expect(await tap(0.7, 0.7)).toBeUndefined();
    expect(touches).toEqual([
      "Down@0.2,0.2",
      "Up@0.2,0.2",
      // The tap retries the Up, and its Down goes out only once that succeeded.
      "Up@0.2,0.2",
      "Down@0.7,0.7",
      "Up@0.7,0.7",
    ]);
  });

  it("fails another tool's gesture without its Down when the retry of a failed timer Up fails too", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failUps = new Error("socket closed");
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);

    const error = await tap(0.7, 0.7);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Could not lift the finger.*socket closed/);
    expect(touches).not.toContain("Down@0.7,0.7");

    // Still recorded: once the transport recovers, the next Down lifts it first.
    failUps = undefined;
    touches.length = 0;
    expect(await tap(0.7, 0.7)).toBeUndefined();
    expect(touches).toEqual(["Up@0.2,0.2", "Down@0.7,0.7", "Up@0.7,0.7"]);
  });

  it("retries a failed timer Up before a new train's Down", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failNext = new Error("socket closed");
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(
      await run([
        { type: "Down", x: 0.6, y: 0.6 },
        { type: "Up", x: 0.6, y: 0.6 },
      ])
    ).toEqual({ events: 2 });
    expect(touches).toEqual([
      "Down@0.2,0.2",
      "Up@0.2,0.2",
      "Up@0.2,0.2",
      "Down@0.6,0.6",
      "Up@0.6,0.6",
    ]);
  });

  it("makes a Down that arrives while the timer's Up is in flight wait for it, and retry it if it fails", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    let refuse!: (error: Error) => void;
    gateNext = new Promise<void>((_, reject) => (refuse = reject));
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);

    // The tap starts while the timer's Up waits for its ack.
    const pending = gestureTapTool.execute(services, { udid, x: 0.7, y: 0.7 }, undefined as never);
    await vi.advanceTimersByTimeAsync(10);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);

    refuse(new Error("socket closed"));
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(touches).toEqual([
      "Down@0.2,0.2",
      "Up@0.2,0.2",
      "Up@0.2,0.2",
      "Down@0.7,0.7",
      "Up@0.7,0.7",
    ]);
  });

  it("retries a failed timer Up in the background a bounded number of times", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failUps = new Error("socket closed");
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2"]);
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_RETRY_MS * HELD_TOUCH_TIMER_ATTEMPTS);
    const ups = Array.from({ length: HELD_TOUCH_TIMER_ATTEMPTS }, () => "Up@0.2,0.2");
    expect(touches).toEqual(["Down@0.2,0.2", ...ups]);

    // It gives up retrying, but keeps the finger recorded for the next Down.
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS * 10);
    expect(touches).toEqual(["Down@0.2,0.2", ...ups]);
    failUps = undefined;
    expect(await tap(0.7, 0.7)).toBeUndefined();
    expect(touches).toEqual(["Down@0.2,0.2", ...ups, "Up@0.2,0.2", "Down@0.7,0.7", "Up@0.7,0.7"]);
  });

  it("forgets the finger once a background retry of the timer Up succeeds", async () => {
    await run([{ type: "Down", x: 0.2, y: 0.2 }]);
    failNext = new Error("socket closed");
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS + HELD_TOUCH_RETRY_MS);
    expect(touches).toEqual(["Down@0.2,0.2", "Up@0.2,0.2", "Up@0.2,0.2"]);

    // Lifted: the tap sends no further Up, and no timer fires later.
    expect(await tap(0.7, 0.7)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS * 2);
    expect(touches).toEqual([
      "Down@0.2,0.2",
      "Up@0.2,0.2",
      "Up@0.2,0.2",
      "Down@0.7,0.7",
      "Up@0.7,0.7",
    ]);
  });

  it("does not let the timer lift a finger a continuing train holds the lock on", async () => {
    await run([{ type: "Down", x: 0.1, y: 0.1 }]);
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS - 200);
    // The Move waits out its delay while the original timer comes due.
    const move = gestureCustomTool.execute(services, {
      udid,
      events: [{ type: "Move", x: 0.2, y: 0.2, delayMs: 1_000 }],
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await move).toEqual({ events: 1, held: true });
    expect(touches).toEqual(["Down@0.1,0.1", "Move@0.2,0.2"]);
    // The continued finger gets a fresh timeout, and is lifted where it now is.
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS);
    expect(touches).toEqual(["Down@0.1,0.1", "Move@0.2,0.2", "Up@0.2,0.2"]);
  });

  it("keeps the finger recorded when a continuing train and its lift both fail", async () => {
    await run([{ type: "Down", x: 0.5, y: 0.5 }]);
    failNext = new Error("socket closed");
    failUps = new Error("socket closed");
    await expect(run([{ type: "Move", x: 0.5, y: 0.4 }])).rejects.toThrow("socket closed");
    expect(touches).toEqual(["Down@0.5,0.5", "Move@0.5,0.4", "Up@0.5,0.5"]);

    failUps = undefined;
    expect(await tap(0.7, 0.7)).toBeUndefined();
    expect(touches).toEqual([
      "Down@0.5,0.5",
      "Move@0.5,0.4",
      "Up@0.5,0.5",
      "Up@0.5,0.5",
      "Down@0.7,0.7",
      "Up@0.7,0.7",
    ]);
  });
});

/**
 * The simulator-server goes away (killed, or stop-simulator-server) while a
 * train is in flight. Its teardown finds no held finger yet, since the train
 * records one only when it ends. The finger the train then records belongs to
 * a server that is gone, so nothing can lift it: it must not block the touches
 * a later server for the device sends.
 */
describe("gesture-custom when its simulator-server is torn down mid-train", () => {
  const log: string[] = [];
  /** A fake simulator-server api; while `dead`, every touch is refused. */
  const makeServer = (name: string) => {
    const server = {
      dead: false,
      api: {
        deviceId: udid,
        transport: {
          touch(opts: { type: string; x: number; y: number }) {
            log.push(`${name}:${opts.type}@${opts.x},${opts.y}`);
            if (server.dead) throw new Error("connect ECONNREFUSED 127.0.0.1:1234");
          },
        },
      },
    };
    return server;
  };
  let old = makeServer("old");
  let fresh = makeServer("new");

  beforeEach(() => {
    vi.useFakeTimers();
    log.length = 0;
    old = makeServer("old");
    fresh = makeServer("new");
  });
  afterEach(async () => {
    // A record a failing test left must not leak into the next test.
    old.dead = false;
    await runOn(old, [
      { type: "Down", x: 0, y: 0 },
      { type: "Up", x: 0, y: 0 },
    ]).catch(() => undefined);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  const runOn = async (server: ReturnType<typeof makeServer>, events: Events) => {
    const pending = gestureCustomTool.execute({ simulatorServer: server.api } as never, {
      udid,
      events,
    });
    const settled = pending.then(
      () => undefined,
      () => undefined
    );
    await vi.advanceTimersByTimeAsync(16 * (events.length + 1));
    await settled;
    return pending;
  };

  const tapOn = async (server: ReturnType<typeof makeServer>, x: number, y: number) => {
    const pending = gestureTapTool.execute(
      { simulatorServer: server.api } as never,
      { udid, x, y },
      undefined as never
    );
    const settled = pending.then(
      () => undefined,
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(500);
    return settled;
  };

  it("does not let a train that fails after teardown block the next server's touches", async () => {
    const train = gestureCustomTool.execute({ simulatorServer: old.api } as never, {
      udid,
      events: [
        { type: "Down", x: 0.5, y: 0.5 },
        { type: "Move", x: 0.5, y: 0.4, delayMs: 8_000 },
        { type: "Up", x: 0.5, y: 0.4 },
      ],
    });
    const trainError = train.then(
      () => undefined,
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(log).toEqual(["old:Down@0.5,0.5"]);

    // The server dies and is torn down while the train waits out its Move.
    old.dead = true;
    await discardHeldTouch(udid, old.api);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await trainError).toBeInstanceOf(Error);

    log.length = 0;
    expect(await tapOn(fresh, 0.7, 0.7)).toBeUndefined();
    expect(log).toEqual(["new:Down@0.7,0.7", "new:Up@0.7,0.7"]);
    // Nothing tries the dead server again later.
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS * 2);
    expect(log).toEqual(["new:Down@0.7,0.7", "new:Up@0.7,0.7"]);
  });

  it("does not record a finger held through a server torn down during the train", async () => {
    const train = gestureCustomTool.execute({ simulatorServer: old.api } as never, {
      udid,
      events: [
        { type: "Down", x: 0.5, y: 0.5 },
        { type: "Move", x: 0.5, y: 0.4, delayMs: 8_000 },
      ],
    });
    await vi.advanceTimersByTimeAsync(100);
    // Teardown starts while the train runs; the server still acknowledges the
    // Move (it has not exited yet), then goes.
    await discardHeldTouch(udid, old.api);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await train).toEqual({ events: 2, held: true });
    old.dead = true;

    log.length = 0;
    expect(await tapOn(fresh, 0.7, 0.7)).toBeUndefined();
    expect(log).toEqual(["new:Down@0.7,0.7", "new:Up@0.7,0.7"]);
    await vi.advanceTimersByTimeAsync(HELD_TOUCH_TIMEOUT_MS * 2);
    expect(log).toEqual(["new:Down@0.7,0.7", "new:Up@0.7,0.7"]);
  });

  it("keeps the finger of a live server whose Up fails, and drops it once that server is torn down", async () => {
    expect(await runOn(old, [{ type: "Down", x: 0.5, y: 0.5 }])).toEqual({
      events: 1,
      held: true,
    });
    old.dead = true;

    // The server is alive as far as Argent knows: the record stays.
    const error = await tapOn(fresh, 0.7, 0.7);
    expect((error as Error).message).toMatch(/Could not lift the finger.*ECONNREFUSED/);
    expect(log).toEqual(["old:Down@0.5,0.5", "old:Up@0.5,0.5"]);

    await discardHeldTouch(udid, old.api);
    log.length = 0;
    expect(await tapOn(fresh, 0.7, 0.7)).toBeUndefined();
    expect(log).toEqual(["new:Down@0.7,0.7", "new:Up@0.7,0.7"]);
  });
});
