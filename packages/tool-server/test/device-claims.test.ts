import { afterEach, describe, it, expect, vi } from "vitest";
import {
  DeviceClaims,
  USAGE_MAX_DEVICES,
  USAGE_TTL_MS,
  claimPickedDevice,
  claimTargets,
  deviceClaims,
  deviceInUseMessage,
  parseSession,
} from "../src/utils/device-claims";

const SIM = "11111111-2222-3333-4444-555555555555";
const EMU = "emulator-5554";
const OTHER_EMU = "emulator-5556";

function clock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let time = start;
  return { now: () => time, advance: (ms) => (time += ms) };
}

const noBoot = async () => null;

describe("DeviceClaims", () => {
  it("keeps a live recording's device past the idle window until its hold ends or lapses", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [EMU]);
    if (call.ok) call.done(true);
    // Only the claiming session's recording holds the device.
    claims.holdForRecording("b", EMU, time.now() + 60_000);
    time.advance(1_001);
    const free = await claims.claim("b", [EMU]);
    expect(free.ok).toBe(true);
    if (free.ok) free.done(true);
    claims.release("b");

    const again = await claims.claim("a", [EMU]);
    if (again.ok) again.done(true);
    claims.holdForRecording("a", EMU, time.now() + 60_000);
    time.advance(30_000);
    // Stopping the captures leaves the recording's hold.
    claims.endCaptures([EMU]);
    expect((await claims.claim("b", [EMU])).ok).toBe(false);

    // The finish ends it, and the idle window starts again.
    claims.endRecordingHold(EMU);
    time.advance(1_000);
    expect((await claims.claim("b", [EMU])).ok).toBe(false);
    time.advance(1);
    const ended = await claims.claim("b", [EMU]);
    expect(ended.ok).toBe(true);
    if (ended.ok) ended.done(true);
    claims.release("b");

    // A hold no call refreshes lapses at its end.
    const last = await claims.claim("a", [EMU]);
    if (last.ok) last.done(true);
    claims.holdForRecording("a", EMU, time.now() + 5_000);
    time.advance(6_000);
    expect((await claims.claim("b", [EMU])).ok).toBe(false);
    time.advance(1);
    expect((await claims.claim("b", [EMU])).ok).toBe(true);
  });

  it("lets the claiming session call again and refuses another session", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const first = await claims.claim("a", [SIM]);
    expect(first.ok).toBe(true);
    if (first.ok) first.done();

    const again = await claims.claim("a", [SIM]);
    expect(again.ok).toBe(true);
    expect(await claims.claim("b", [SIM])).toEqual({ ok: false, device: SIM });
    expect(await claims.ownerOf(SIM, "a")).toBe("this session");
    expect(await claims.ownerOf(SIM, "b")).toBe("another session");
    expect(await claims.ownerOf(SIM, undefined)).toBe("another session");
  });

  it("admits one of two sessions that claim a free device at once", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const both = await Promise.all([claims.claim("a", [SIM]), claims.claim("b", [SIM])]);
    expect(both.filter((claim) => claim.ok)).toHaveLength(1);
  });

  it("claims nothing when one of several devices is held by another session", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    await claims.claim("a", [SIM]);
    expect(await claims.claim("b", [EMU, SIM])).toEqual({ ok: false, device: SIM });
    expect(await claims.ownerOf(EMU, "b")).toBeUndefined();
  });

  it("frees an idle claim after the timeout, but never during a call", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    time.advance(5_000);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);

    if (call.ok) call.done();
    time.advance(1_000);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
    time.advance(1);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("releases one device or all of a session, idempotently, and never another session's", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const call = await claims.claim("a", [SIM, EMU]);
    if (call.ok) call.done();
    expect(claims.release("b")).toEqual([]);
    expect(claims.release("a", SIM)).toEqual([SIM]);
    expect(claims.release("a", SIM)).toEqual([]);
    expect(await claims.ownerOf(EMU, "a")).toBe("this session");
    expect(claims.release("a")).toEqual([EMU]);
    expect(claims.release("a")).toEqual([]);
    expect((await claims.claim("b", [SIM, EMU])).ok).toBe(true);
  });

  it("keeps a released device claimed until the call in flight ends", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    expect(claims.release("a")).toEqual([SIM]);
    expect(claims.release("a")).toEqual([]);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
    if (call.ok) call.done();
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("does not report a claim that already expired as released", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    if (call.ok) call.done();
    time.advance(1_001);
    expect(claims.release("a")).toEqual([]);
  });

  it("keeps a claim when the session calls again after releasing during a call", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const stale = await claims.claim("a", [SIM]);
    claims.release("a");
    const fresh = await claims.claim("a", [SIM]);
    if (stale.ok) stale.done();
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
    if (fresh.ok) fresh.done();
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
  });

  it("ends a claim once another emulator boots on the same serial", async () => {
    let boot: string | null = "pixel-5-boot";
    const claims = new DeviceClaims(60_000, Date.now, async () => boot);
    const call = await claims.claim("a", [EMU]);
    if (call.ok) call.done();

    boot = null;
    expect(await claims.claim("b", [EMU])).toEqual({ ok: false, device: EMU });
    boot = "pixel-3a-boot";
    expect(await claims.ownerOf(EMU, "b")).toBeUndefined();
    expect((await claims.claim("b", [EMU])).ok).toBe(true);
    expect(await claims.claim("a", [EMU])).toEqual({ ok: false, device: EMU });
  });

  it("ends a claim on a new boot after its session called while the device was down", async () => {
    let boot: string | null = "chrome-1";
    const claims = new DeviceClaims(60_000, Date.now, async () => boot);
    const first = await claims.claim("a", [EMU]);
    if (first.ok) first.done();
    boot = null;
    const retry = await claims.claim("a", [EMU]);
    if (retry.ok) retry.done();

    boot = "chrome-2";
    expect((await claims.claim("b", [EMU])).ok).toBe(true);
  });

  it("keeps a claim when its session calls while a contest probes the device", async () => {
    const probes: Array<(boot: string) => void> = [];
    const claims = new DeviceClaims(
      60_000,
      Date.now,
      () => new Promise((resolve) => probes.push(resolve))
    );
    const first = await claims.claim("a", [EMU]);
    if (first.ok) first.done();
    probes.forEach((resolve) => resolve("boot-1"));

    const contest = claims.claim("b", [EMU]);
    const owner = await claims.claim("a", [EMU]);
    probes.at(-1)!("boot-2");
    expect((await contest).ok).toBe(false);
    if (owner.ok) owner.done();
  });

  it("holds a capturing session's claim for at most 30 minutes and one idle window after", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const failed = await claims.claim("a", [EMU], "screen-recording-start");
    if (failed.ok) failed.done(false);
    time.advance(1_001);
    const free = await claims.claim("b", [EMU]);
    expect(free.ok).toBe(true);
    if (free.ok) free.done(true);
    claims.release("b");

    const start = await claims.claim("a", [SIM], "screen-recording-start");
    if (start.ok) start.done(true);
    time.advance(30 * 60_000 + 1_000);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
    time.advance(1);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("holds a capture started or stopped through e2e-add-step like a direct one", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const line = (tool: string) => ({ step: `tool: ${tool}`, udid: SIM });
    const passed = (tool: string) => ({
      message: "Recorded step 1.",
      recorded: `1. tool: ${tool}`,
      toolResult: { status: "ok" },
      resolved: [],
    });
    const recorded = await claims.claim("a", [SIM], "e2e-add-step", line("network-capture-start"));
    if (recorded.ok) recorded.done(true, passed("network-capture-start"));
    const direct = await claims.claim("a", [EMU], "network-capture-start");
    if (direct.ok) direct.done(true, { status: "ok" });
    time.advance(1_001);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);

    const stop = await claims.claim("a", [EMU], "e2e-add-step", {
      ...line("network-capture-stop"),
      udid: EMU,
    });
    if (stop.ok) stop.done(true, passed("network-capture-stop"));
    time.advance(1_001);
    expect((await claims.claim("b", [EMU])).ok).toBe(true);
  });

  it("holds a capture that a passed step line started, and none for a step line that failed", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const line = {
      step: "tool: network-capture-start\nargs: { bundleId: com.example }",
      udid: SIM,
    };
    const failed = await claims.claim("a", [EMU], "e2e-add-step", { ...line, udid: EMU });
    if (failed.ok)
      failed.done(true, { message: "Not recorded: the app is not running.", resolved: [] });
    const passed = await claims.claim("a", [SIM], "e2e-add-step", line);
    if (passed.ok)
      passed.done(true, {
        message: "Recorded step 1.",
        recorded: "1. tool: network-capture-start",
        resolved: [],
      });
    time.advance(1_001);

    expect((await claims.claim("b", [EMU])).ok).toBe(true);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
  });

  it("holds a capture that a step line started for its time limit only", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const line = { step: "tool: screen-recording-start\nargs: { timeLimitSeconds: 5 }", udid: SIM };
    const start = await claims.claim("a", [SIM], "e2e-add-step", line);
    if (start.ok) {
      start.done(true, {
        message: "Recorded step 1.",
        recorded: "1. tool: screen-recording-start",
        toolResult: { status: "recording", timeLimitSeconds: 5 },
        resolved: [],
      });
    }
    time.advance(6_001);

    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("gives the owner a full idle window after a recording's time limit, and holds nothing for an already running profiler", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const recording = await claims.claim("a", [SIM], "screen-recording-start");
    if (recording.ok) recording.done(true, { status: "recording", timeLimitSeconds: 5 });
    const profiler = await claims.claim("a", [EMU], "react-profiler-start");
    if (profiler.ok) profiler.done(true, { already_running: true, mine: false });
    time.advance(5_000);
    expect((await claims.claim("b", [EMU])).ok).toBe(true);
    time.advance(1_000);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
    time.advance(1);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("ends the capture holds on the devices whose captures were stopped", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    for (const device of [SIM, EMU, OTHER_EMU]) {
      const start = await claims.claim("a", [device], "network-capture-start");
      if (start.ok) start.done(true, {});
    }
    time.advance(1_001);
    claims.endCaptures([SIM.toLowerCase()]);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
    expect((await claims.claim("b", [EMU])).ok).toBe(false);
    claims.endCaptures();
    expect((await claims.claim("b", [EMU])).ok).toBe(true);
    expect((await claims.claim("b", [OTHER_EMU])).ok).toBe(true);
  });

  it("answers who holds a device within a deadline while its boot id read hangs", async () => {
    vi.useFakeTimers();
    try {
      let hang = false;
      const claims = new DeviceClaims(60_000, Date.now, async (): Promise<string | null> =>
        hang ? new Promise(() => {}) : "boot-1"
      );
      const call = await claims.claim("a", [EMU]);
      if (call.ok) call.done();
      await vi.advanceTimersByTimeAsync(0);
      hang = true;

      const owner = claims.ownerOf(EMU, "b");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await owner).toBe("another session");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a claim whose own session restarted the device, and during a call", async () => {
    let boot = "boot-1";
    const claims = new DeviceClaims(60_000, Date.now, async () => boot);
    const call = await claims.claim("a", [EMU]);
    boot = "boot-2";
    expect((await claims.claim("b", [EMU])).ok).toBe(false);
    if (call.ok) call.done();
    expect((await claims.claim("b", [EMU])).ok).toBe(false);
  });
});

describe("DeviceClaims hold until release", () => {
  it("keeps a held claim past the idle window until release", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    if (call.ok) call.done(true);
    claims.holdUntilRelease("a", SIM);

    time.advance(60 * 60_000);
    expect(await claims.claim("b", [SIM])).toEqual({ ok: false, device: SIM });

    expect(claims.release("a", SIM)).toEqual([SIM]);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("ends a held claim after 60 minutes without a call", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    if (call.ok) call.done(true);
    claims.holdUntilRelease("a", SIM);

    time.advance(59 * 60_000);
    const again = await claims.claim("a", [SIM]);
    if (again.ok) again.done(true);
    time.advance(60 * 60_000);
    expect(claims.hasHeld()).toBe(true);

    time.advance(1);
    expect(claims.hasHeld()).toBe(false);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("keeps a held claim through a release with keepHeld, and ends a plain one", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM, EMU]);
    if (call.ok) call.done(true);
    claims.holdUntilRelease("a", SIM);

    expect(claims.release("a", SIM, { keepHeld: true })).toEqual([]);
    expect(claims.release("a", EMU, { keepHeld: true })).toEqual([EMU]);
    expect(await claims.claim("b", [SIM])).toEqual({ ok: false, device: SIM });
    expect(claims.isHeldUntilRelease(SIM)).toBe(true);
  });

  it("keeps the hold when a claim that refreshes it is aborted", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    if (call.ok) call.done(true);
    claims.holdUntilRelease("a", SIM);

    await expect(claims.claimWithin("a", [SIM], 0, AbortSignal.abort())).rejects.toThrow();
    expect(claims.isHeldUntilRelease(SIM)).toBe(true);
    expect((await claims.claim("b", [SIM])).ok).toBe(false);
  });

  it("keeps the hold when the session claims the device again without hold", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    if (call.ok) call.done(true);
    claims.holdUntilRelease("a", SIM);
    const again = await claims.claim("a", [SIM]);
    if (again.ok) again.done(true);

    expect(claims.isHeldUntilRelease(SIM)).toBe(true);
    expect(claims.hasHeld()).toBe(true);
    claims.release("a");
    expect(claims.hasHeld()).toBe(false);
  });

  it("ends the hold on release, also when the session calls again before its last call ends", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const running = await claims.claim("a", [SIM]);
    claims.holdUntilRelease("a", SIM);
    claims.release("a", SIM);
    const cleanup = await claims.claim("a", [SIM]);
    if (cleanup.ok) cleanup.done(true);
    if (running.ok) running.done(true);

    time.advance(1_001);
    expect(claims.hasHeld()).toBe(false);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });

  it("holds nothing for a session that does not claim the device", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const call = await claims.claim("a", [SIM]);
    if (call.ok) call.done(true);
    claims.holdUntilRelease("b", SIM);

    time.advance(1_001);
    expect((await claims.claim("b", [SIM])).ok).toBe(true);
  });
});

describe("DeviceClaims wait", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("claims a device once the other session releases it within the wait", async () => {
    vi.useFakeTimers();
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    claims.holdUntilRelease("a", SIM);

    const waiting = claims.claimWithin("b", [SIM], 10_000);
    await vi.advanceTimersByTimeAsync(3_000);
    claims.release("a");
    await vi.advanceTimersByTimeAsync(1_000);

    expect((await waiting).ok).toBe(true);
    expect(await claims.ownerOf(SIM, "b")).toBe("this session");
  });

  it("fails with the device once the wait runs out", async () => {
    vi.useFakeTimers();
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    claims.holdUntilRelease("a", SIM);

    const waiting = claims.claimWithin("b", [SIM], 5_000);
    await vi.advanceTimersByTimeAsync(6_000);

    expect(await waiting).toEqual({ ok: false, device: SIM });
  });

  it("gives a released device to the waiters in the order they started waiting", async () => {
    vi.useFakeTimers();
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    claims.holdUntilRelease("a", SIM);

    const first = claims.claimWithin("w1", [SIM], 10_000);
    await vi.advanceTimersByTimeAsync(300);
    const second = claims.claimWithin("w2", [SIM], 10_000);
    await vi.advanceTimersByTimeAsync(350);
    claims.release("a");

    expect(await claims.claim("intruder", [SIM])).toEqual({ ok: false, device: SIM });
    expect(claims.waiterFor(SIM)).toBe("w1");
    await vi.advanceTimersByTimeAsync(200);
    expect(await claims.ownerOf(SIM, "w2")).toBe("another session");
    await vi.advanceTimersByTimeAsync(200);
    const firstClaim = await first;
    expect(firstClaim.ok).toBe(true);
    expect(await claims.ownerOf(SIM, "w1")).toBe("this session");
    if (firstClaim.ok) firstClaim.done(true);

    claims.release("w1");
    await vi.advanceTimersByTimeAsync(600);
    expect((await second).ok).toBe(true);
  });

  it("lets the next waiter in once the first one gives up", async () => {
    vi.useFakeTimers();
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    claims.holdUntilRelease("a", SIM);

    const controller = new AbortController();
    const first = claims.claimWithin("w1", [SIM], 10_000, controller.signal);
    const firstOutcome = expect(first).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(100);
    const second = claims.claimWithin("w2", [SIM], 10_000);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await firstOutcome;
    claims.release("a");
    await vi.advanceTimersByTimeAsync(600);

    expect((await second).ok).toBe(true);
  });

  it("names the session that holds a device, since when, and whether it holds it until release", async () => {
    let now = 1_000_000;
    const claims = new DeviceClaims(60_000, () => now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    now += 5_000;

    expect(claims.holderOf(SIM, "a")).toBeUndefined();
    expect(claims.holderOf(SIM, "b")).toEqual({
      session: "a",
      since: 1_000_000,
      hold: { until: "idle", inMs: 55_000 },
    });
    claims.holdUntilRelease("a", SIM);
    expect(claims.holderOf(SIM, "b")).toEqual({
      session: "a",
      since: 1_000_000,
      hold: { until: "idle", inMs: 3_595_000, untilRelease: true },
    });
  });

  it("lists only the devices held until release, with their session and when the hold lapses", async () => {
    let now = 1_000_000;
    const claims = new DeviceClaims(60_000, () => now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    claims.holdUntilRelease("a", SIM);
    const plain = await claims.claim("b", [EMU]);
    if (plain.ok) plain.done(true);
    now += 5_000;

    expect(claims.heldUntilRelease()).toEqual([
      { device: SIM, session: "a", since: 1_000_000, until: 1_000_000 + 3_600_000 },
    ]);
    claims.release("a", SIM);
    expect(claims.heldUntilRelease()).toEqual([]);
  });

  it("reports a claim released during a call as ending with that call, also while recording", async () => {
    let now = 1_000_000;
    const claims = new DeviceClaims(60_000, () => now, noBoot);
    const call = await claims.claim("a", [SIM]);
    claims.holdUntilRelease("a", SIM);
    claims.holdForRecording("a", SIM, now + 600_000);
    expect(claims.release("a", SIM)).toEqual([SIM]);
    now += 5_000;

    expect(claims.holderOf(SIM, "b")).toEqual({
      session: "a",
      since: 1_000_000,
      hold: { until: "call" },
    });
    if (call.ok) call.done(true);
    expect(claims.holderOf(SIM, "b")).toBeUndefined();
  });

  it("names no owner of a free device for a call without a session", async () => {
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    expect(await claims.ownerOf(SIM, undefined)).toBeUndefined();
  });

  it("names the waiters when a busy device has some, and lists it as another session's", async () => {
    vi.useFakeTimers();
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);

    const waiting = claims.claimWithin("w1", [SIM], 10_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(claims.waiterFor(SIM)).toBe("w1");
    expect(claims.waiterFor(SIM, "w1")).toBeUndefined();
    claims.release("a");
    expect(await claims.ownerOf(SIM, "c")).toBe("another session");

    await vi.advanceTimersByTimeAsync(600);
    expect((await waiting).ok).toBe(true);
  });

  it("does not keep a device for a caller that aborted during the claim", async () => {
    vi.useFakeTimers();
    let answer: (boot: string) => void = () => {};
    const identify = vi.fn(async () => "boot-1");
    const claims = new DeviceClaims(1_000, Date.now, identify);
    const held = await claims.claim("a", [EMU]);
    if (held.ok) held.done(true);

    const controller = new AbortController();
    const waiting = claims.claimWithin("b", [EMU], 10_000, controller.signal);
    const outcome = expect(waiting).rejects.toThrow(/abort/i);
    identify.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        })
    );
    await vi.advanceTimersByTimeAsync(5_600);
    controller.abort();
    answer("boot-2");
    await outcome;
    expect((await claims.claim("c", [EMU])).ok).toBe(true);
  });

  it("does not keep a device for a caller that aborted during its first claim", async () => {
    let answer: (boot: string) => void = () => {};
    const identify = vi.fn(async () => "boot-1");
    const claims = new DeviceClaims(1_000, Date.now, identify);
    const held = await claims.claim("a", [EMU]);
    if (held.ok) held.done(true);

    identify.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        })
    );
    const controller = new AbortController();
    const waiting = claims.claimWithin("b", [EMU], 10_000, controller.signal);
    const outcome = expect(waiting).rejects.toThrow(/abort/i);
    await Promise.resolve();
    controller.abort();
    answer("boot-2");
    await outcome;
    expect(await claims.ownerOf(EMU, "c")).toBeUndefined();
  });

  it("stops waiting when the caller aborts", async () => {
    vi.useFakeTimers();
    const claims = new DeviceClaims(1_000, Date.now, noBoot);
    const held = await claims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    claims.holdUntilRelease("a", SIM);

    const controller = new AbortController();
    const waiting = claims.claimWithin("b", [SIM], 60_000, controller.signal);
    const outcome = expect(waiting).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await outcome;
  });
});

describe("DeviceClaims use", () => {
  it("marks a device a call without a session reached, busy while the call runs", async () => {
    const time = clock(1_000);
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const end = await claims.callWithoutSession([SIM], "terminate-app", { udid: SIM });
    time.advance(500);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: 1_500, busy: true }]);

    time.advance(500);
    end(true, {});
    time.advance(10 * 60_000);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: 2_000, busy: false }]);
  });

  it("records nothing for a call that never reached its tool", async () => {
    const claims = new DeviceClaims(1_000, clock(1_000).now, noBoot);
    (await claims.callWithoutSession([SIM], "tap"))(false, undefined, false);
    const claim = await claims.claim("a", [EMU], "tap");
    if (claim.ok) claim.done(false, undefined, false);
    claims.release("a");

    expect(claims.used()).toEqual([]);
  });

  it("keeps a device busy from a capture start without a session until its stop", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession([SIM], "screen-recording-start"))(true, {});
    time.advance(10 * 60_000);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: time.now(), busy: true }]);

    time.advance(60_000);
    (await claims.callWithoutSession([SIM], "screen-recording-stop"))(true, {});
    const stoppedAt = time.now();
    time.advance(60_000);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: stoppedAt, busy: false }]);
  });

  it("ends a capture without a session at its limit, on a session's stop, or when captures are stopped", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession([SIM], "screen-recording-start"))(true, {
      timeLimitSeconds: 60,
    });
    (await claims.callWithoutSession([EMU], "network-capture-start"))(true, {});
    (await claims.callWithoutSession([OTHER_EMU], "native-profiler-start"))(true, {});
    // A capture that did not start holds nothing.
    (await claims.callWithoutSession(["emulator-5558"], "react-profiler-start"))(false);
    time.advance(60_001);

    const stop = await claims.claim("a", [EMU], "network-capture-stop");
    if (stop.ok) stop.done(true, {});
    claims.release("a");
    claims.endCaptures([OTHER_EMU]);

    expect(claims.used().filter((use) => use.busy)).toEqual([]);
  });

  it("reports a session's claim, its calls in flight and its captures", async () => {
    const time = clock();
    const claims = new DeviceClaims(60_000, time.now, noBoot);
    const first = await claims.claim("a", [SIM], "network-capture-start");
    time.advance(1_000);
    if (first.ok) first.done(true, {});
    const running = await claims.claim("a", [EMU], "tap");
    time.advance(5_000);
    expect(claims.used()).toEqual([
      { device: SIM, lastUsedAt: 6_000, busy: true },
      { device: EMU, lastUsedAt: 6_000, busy: true },
    ]);

    if (running.ok) running.done(true, {});
    const stop = await claims.claim("a", [SIM], "network-capture-stop");
    if (stop.ok) stop.done(true, {});
    time.advance(5_000);
    expect(claims.used()).toEqual(
      expect.arrayContaining([
        { device: SIM, lastUsedAt: 6_000, busy: false },
        { device: EMU, lastUsedAt: 6_000, busy: false },
      ])
    );
    expect(claims.used()).toHaveLength(2);

    // The end of the last call outlives the claim.
    claims.release("a");
    time.advance(2 * 60_000);
    expect(claims.isClaimed(SIM)).toBe(false);
    expect(claims.used()).toContainEqual({ device: SIM, lastUsedAt: 6_000, busy: false });
  });

  it("merges ids that differ in case under the latest call's spelling", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession(["R58M12ABCDE"], "shake"))(true, {});
    time.advance(1_000);
    const claim = await claims.claim("a", ["r58m12abcde"], "shake");
    time.advance(1_000);
    if (claim.ok) claim.done(true, {});

    expect(claims.used()).toEqual([{ device: "r58m12abcde", lastUsedAt: 2_000, busy: false }]);
  });

  it("forgets a device 24 hours after its last call, and the oldest past the cap", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession([SIM], "shake"))(true, {});
    time.advance(1_000);
    const inFlight = await claims.callWithoutSession([EMU], "flow-run");
    time.advance(USAGE_TTL_MS - 1_000);
    expect(claims.used().map((use) => use.device)).toEqual([EMU]);
    inFlight(true, {});

    for (let i = 0; i <= USAGE_MAX_DEVICES; i++) {
      time.advance(1);
      (await claims.callWithoutSession([`device-${i}`], "shake"))(true, {});
    }
    const devices = claims.used().map((use) => use.device);
    expect(devices).toHaveLength(USAGE_MAX_DEVICES);
    expect(devices).not.toContain(EMU);
    expect(devices).not.toContain("device-0");
    expect(devices).toContain(`device-${USAGE_MAX_DEVICES}`);
  });

  it("keeps a device with a running capture past the cap, and evicts others first", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession([SIM], "screen-recording-start"))(true, {});
    for (let i = 0; i <= USAGE_MAX_DEVICES; i++) {
      time.advance(1);
      (await claims.callWithoutSession([`device-${i}`], "shake"))(true, {});
    }

    const used = claims.used();
    expect(used).toHaveLength(USAGE_MAX_DEVICES);
    expect(used).toContainEqual({ device: SIM, lastUsedAt: time.now(), busy: true });
    expect(used.map((use) => use.device)).not.toContain("device-0");
  });
});

describe("DeviceClaims use across sessions", () => {
  it("keeps a session's capture busy after the session releases the device", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const start = await claims.claim("a", [SIM], "screen-recording-start");
    if (start.ok) start.done(true, {});
    claims.release("a", SIM);
    time.advance(10 * 60_000);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: time.now(), busy: true }]);

    const stop = await claims.claim("b", [SIM], "screen-recording-stop");
    if (stop.ok) stop.done(true, {});
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: time.now(), busy: false }]);
  });

  it("ends a session's capture on a stop without a session", async () => {
    const time = clock();
    const claims = new DeviceClaims(60 * 60_000, time.now, noBoot);
    const start = await claims.claim("a", [SIM], "network-capture-start");
    if (start.ok) start.done(true, {});
    time.advance(1_000);
    (await claims.callWithoutSession([SIM], "network-capture-stop"))(true, {});
    const stoppedAt = time.now();
    time.advance(1_000);

    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: stoppedAt, busy: false }]);
  });

  it("lists nothing for claim-device alone, and never moves the last use back when a claim lapses", async () => {
    const time = clock(1_000);
    const claims = new DeviceClaims(60_000, time.now, noBoot);
    const used = await claims.claim("a", [SIM], "tap");
    if (used.ok) used.done(true, {});
    time.advance(5_000);
    const claimOnly = await claims.claim("a", [EMU]);
    if (claimOnly.ok) claimOnly.done(true, undefined, false);
    const again = await claims.claim("a", [SIM]);
    if (again.ok) again.done(true, undefined, false);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: 1_000, busy: false }]);

    time.advance(2 * 60_000);
    expect(claims.isClaimed(SIM)).toBe(false);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: 1_000, busy: false }]);
  });

  it("ends one app's network capture only, and only on a stop that ended it", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const end = async (tool: string, args: unknown, succeeded: boolean, result: unknown = {}) =>
      (await claims.callWithoutSession([SIM], tool, args))(succeeded, result);
    await end("network-capture-start", { udid: SIM, bundleId: "a" }, true);
    await end("network-capture-start", { udid: SIM, bundleId: "b" }, true);
    await end("network-capture-stop", { udid: SIM, bundleId: "a" }, true);
    await end("network-capture-stop", { udid: SIM, bundleId: "b" }, false);
    await end("network-capture-stop", { udid: SIM, bundleId: "b" }, true, {
      layers: [{ layer: "native", armed: true }],
    });
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: time.now(), busy: true }]);

    await end("network-capture-stop", { udid: SIM, bundleId: "b" }, true, {
      layers: [{ layer: "native", armed: false }],
    });
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: time.now(), busy: false }]);
  });

  it("keeps a device busy while a recording without a session holds it", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession([SIM], "e2e-start-recording"))(true, {});
    claims.holdForRecording(undefined, SIM, time.now() + 60_000);
    time.advance(30_000);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: time.now(), busy: true }]);
    // Stopping the captures does not end a recording.
    claims.endCaptures([SIM]);
    expect(claims.used()[0]?.busy).toBe(true);

    claims.endRecordingHold(SIM);
    expect(claims.used()).toEqual([{ device: SIM, lastUsedAt: 0, busy: false }]);
  });

  it("keeps the age of a device's last use through calls that did not use it", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    (await claims.callWithoutSession([SIM], "shake"))(true, {});
    time.advance(USAGE_TTL_MS - 1_000);
    (await claims.callWithoutSession([SIM], "shake"))(false, undefined, false);
    time.advance(2_000);
    expect(claims.used()).toEqual([]);
  });

  it("records nothing for an aborted wait for a device", async () => {
    const claims = new DeviceClaims(1_000, clock(1_000).now, noBoot);
    const aborted = AbortSignal.abort();
    await expect(claims.claimWithin("a", [SIM], 0, aborted)).rejects.toThrow();
    expect(claims.used()).toEqual([]);
  });

  it("records a device a session's tool picked itself", async () => {
    const done = await claimPickedDevice("picked", "emulator-5590");
    try {
      done(true);
      expect(deviceClaims.used()).toContainEqual(
        expect.objectContaining({ device: "emulator-5590", busy: false })
      );
    } finally {
      deviceClaims.release("picked");
    }
  });

  it("keeps a call in flight past the 24 hours, under the caller's spelling", async () => {
    const time = clock();
    const claims = new DeviceClaims(1_000, time.now, noBoot);
    const inFlight = await claims.callWithoutSession(["R58M12ABCDE"], "flow-run");
    time.advance(USAGE_TTL_MS + 1_000);
    expect(claims.used()).toEqual([{ device: "R58M12ABCDE", lastUsedAt: time.now(), busy: true }]);
    inFlight(true, {});
    expect(claims.used()).toEqual([{ device: "R58M12ABCDE", lastUsedAt: time.now(), busy: false }]);
  });
});

describe("claimTargets", () => {
  it("reads every device spelling once and maps an ext: id to its native id", () => {
    expect(claimTargets({ udid: SIM })).toEqual([SIM]);
    expect(claimTargets({ device_id: EMU })).toEqual([EMU]);
    expect(claimTargets({ device: EMU, project_root: "/p" })).toEqual([EMU]);
    expect(claimTargets({ devices: [SIM, EMU, SIM] })).toEqual([SIM, EMU]);
    expect(claimTargets({ udid: `ext:acme-1:${SIM}` })).toEqual([SIM]);
    expect(claimTargets({ udid: SIM.toLowerCase() })).toEqual([SIM]);
    expect(claimTargets({ udid: "argent-cloud:android" })).toEqual([]);
    expect(claimTargets({ udid: "argent-cloud:android:pixel_tablet" })).toEqual([]);
    expect(claimTargets({})).toEqual([]);
    expect(claimTargets(undefined)).toEqual([]);
  });
});

describe("deviceInUseMessage", () => {
  it("asks the user before booting a device in place of a claimed one, in every variant", async () => {
    const ask =
      /Use another running device from list-devices(, retry [^,]+,)? or ask the user before booting another\.$/;
    expect(deviceInUseMessage(SIM, "b")).toMatch(ask);
    expect(deviceInUseMessage(SIM, "b", { until: "idle", inMs: 30_000 })).toMatch(ask);
    expect(
      deviceInUseMessage(SIM, "b", { until: "idle", inMs: 30_000, untilRelease: true })
    ).toMatch(ask);
    const held = await deviceClaims.claim("a", [SIM]);
    try {
      if (held.ok) held.done(true);
      expect(deviceInUseMessage(SIM, "b")).toMatch(ask);
      deviceClaims.holdUntilRelease("a", SIM);
      expect(deviceInUseMessage(SIM, "b")).toMatch(ask);
    } finally {
      deviceClaims.release("a");
    }
  });

  it("names the waiter next in line, not a retry, while another session still claims the device", async () => {
    vi.useFakeTimers();
    const held = await deviceClaims.claim("a", [SIM]);
    if (held.ok) held.done(true);
    const waiting = deviceClaims.claimWithin("w1", [SIM], 10_000);
    await vi.advanceTimersByTimeAsync(100);
    try {
      const message = deviceInUseMessage(SIM, "c");
      expect(message).toContain("claimed by Argent session a since");
      expect(message).toContain("Argent session w1 is waiting for it and gets it next.");
    } finally {
      deviceClaims.release("a");
      await vi.advanceTimersByTimeAsync(600);
      const taken = await waiting;
      if (taken.ok) taken.done(true);
      deviceClaims.release("w1");
      vi.useRealTimers();
    }
  });
});

describe("claimPickedDevice", () => {
  it("counts a call without a session on the device it picked until the call ends", async () => {
    const done = await claimPickedDevice(undefined, SIM);
    expect(deviceClaims.holdOf(SIM)).toEqual({ until: "call" });
    done();
    expect(deviceClaims.holdOf(SIM)).toBeUndefined();
  });

  it("claims a device a tool picked, refuses another session's, and skips a caller without one", async () => {
    const done = await claimPickedDevice("a", SIM);
    try {
      await expect(claimPickedDevice("b", SIM)).rejects.toThrow(
        /claimed by Argent session a since .+ through its tool calls/
      );
      (await claimPickedDevice(undefined, SIM))();
    } finally {
      done();
      deviceClaims.release("a");
    }
  });
});

describe("parseSession", () => {
  it("accepts a printable id and refuses an empty, spaced or long one", () => {
    expect(parseSession(undefined)).toBeUndefined();
    expect(parseSession(" ci-job-42 ")).toBe("ci-job-42");
    expect(parseSession("")).toBeNull();
    expect(parseSession("two words")).toBeNull();
    expect(parseSession("x".repeat(129))).toBeNull();
  });
});
