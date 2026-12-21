import { describe, it, expect, vi } from "vitest";
import { gestureScrollTool } from "../src/tools/gesture-scroll";
import { gestureSwipeTool } from "../src/tools/gesture-swipe";
import { assertSupported, UnsupportedOperationError } from "../src/utils/capability";
import { resolveDevice } from "../src/utils/device-info";

// The scroll/swipe split: a desktop renderer scrolls with wheel events
// (gesture-scroll, chromium-only) while touch platforms scroll with a drag
// gesture (gesture-swipe, ios/android-only). These tests pin both the wheel
// dispatch math and the capability fence between the two tools.

const chromiumDevice = resolveDevice("chromium-cdp-19222");
const iosDevice = resolveDevice("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA");
const androidDevice = resolveDevice("emulator-5554");

function fakeChromiumApi(visibility = "visible") {
  return {
    getViewport: () => ({ width: 800, height: 600, devicePixelRatio: 2 }),
    server: { sendWheel: vi.fn().mockResolvedValue(undefined) },
    cdp: { send: vi.fn().mockResolvedValue({ result: { value: visibility } }) },
  };
}

describe("gesture-scroll", () => {
  it("dispatches chunked wheel deltas at the anchor point, totalling the requested fraction", async () => {
    const api = fakeChromiumApi();
    const result = await gestureScrollTool.execute(
      { chromium: api } as never,
      { udid: "chromium-cdp-19222", x: 0.5, y: 0.65, deltaY: 0.25, durationMs: 64 } as never
    );
    expect(result.scrolled).toBe(true);
    const calls = api.server.sendWheel.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0]![0]).toEqual({ x: 0.5, y: 0.65 });
    const totalDx = calls.reduce((sum, c) => sum + (c[1] as number), 0);
    const totalDy = calls.reduce((sum, c) => sum + (c[2] as number), 0);
    expect(totalDx).toBeCloseTo(0, 5);
    expect(totalDy).toBeCloseTo(0.25 * 600, 5);
  });

  it("supports horizontal and negative (scroll-back-up) deltas", async () => {
    const api = fakeChromiumApi();
    await gestureScrollTool.execute(
      { chromium: api } as never,
      {
        udid: "chromium-cdp-19222",
        x: 0.5,
        y: 0.5,
        deltaX: 0.1,
        deltaY: -0.5,
        durationMs: 32,
      } as never
    );
    const calls = api.server.sendWheel.mock.calls;
    const totalDx = calls.reduce((sum, c) => sum + (c[1] as number), 0);
    const totalDy = calls.reduce((sum, c) => sum + (c[2] as number), 0);
    expect(totalDx).toBeCloseTo(0.1 * 800, 5);
    expect(totalDy).toBeCloseTo(-0.5 * 600, 5);
  });

  it("sends whole-pixel deltas that add up to the rounded total", async () => {
    // 0.333 of 600 is 199.8px over 19 events: an even split is 10.5px each, and
    // a page carries the half pixel into its next scroll.
    const api = fakeChromiumApi();
    await gestureScrollTool.execute(
      { chromium: api } as never,
      { udid: "chromium-cdp-19222", x: 0.5, y: 0.5, deltaX: -0.0131, deltaY: 0.333 } as never
    );
    const calls = api.server.sendWheel.mock.calls;
    expect(calls).toHaveLength(19);
    for (const [, dx, dy] of calls) {
      expect(Number.isInteger(dx)).toBe(true);
      expect(Number.isInteger(dy)).toBe(true);
    }
    // -10.48px and 199.8px.
    expect(calls.reduce((sum, c) => sum + (c[1] as number), 0)).toBe(-10);
    expect(calls.reduce((sum, c) => sum + (c[2] as number), 0)).toBe(200);
    // Spread over the events, not one jump at either end.
    expect(Math.max(...calls.map((c) => c[2] as number))).toBeLessThanOrEqual(11);
  });

  it("scrolls back to the start on an equal and opposite delta", async () => {
    // 0.5 of an odd size is a half-pixel tie, which must round away from zero
    // both ways, or every back-and-forth pair drifts a pixel.
    const sent = async (delta: number) => {
      const api = fakeChromiumApi();
      api.getViewport = () => ({ width: 1279, height: 713, devicePixelRatio: 2 });
      await gestureScrollTool.execute(
        { chromium: api } as never,
        { udid: "chromium-cdp-19222", x: 0.5, y: 0.5, deltaX: delta, deltaY: delta } as never
      );
      return api.server.sendWheel.mock.calls.map(([, dx, dy]) => [dx as number, dy as number]);
    };
    const total = (events: number[][]) =>
      events.reduce(([x, y], [dx, dy]) => [x! + dx!, y! + dy!], [0, 0]);
    const forward = await sent(0.5);
    const back = await sent(-0.5);
    // 639.5px and 356.5px.
    expect(total(forward)).toEqual([640, 357]);
    expect(total(back)).toEqual([-640, -357]);
    // Each event mirrors its forward one, so the way back passes the same offsets.
    expect(back.map(([dx, dy]) => [-dx, -dy])).toEqual(forward);
  });

  it("fails fast with an actionable error when the window is hidden", async () => {
    // A hidden window halts the input pipeline: wheel dispatches would stall
    // past the CDP timeout, so the tool must refuse before dispatching any.
    const api = fakeChromiumApi("hidden");
    await expect(
      gestureScrollTool.execute(
        { chromium: api } as never,
        { udid: "chromium-cdp-19222", x: 0.5, y: 0.5, deltaY: 0.25 } as never
      )
    ).rejects.toThrow(/hidden/);
    expect(api.server.sendWheel).not.toHaveBeenCalled();
  });

  it("proceeds with the scroll when the visibility probe itself rejects", async () => {
    // A failed read proves nothing: a Runtime.evaluate rejected mid-navigation
    // (execution context destroyed) must not fail the scroll — the wheel
    // dispatch needs no JS context. Only an explicit "hidden" refuses.
    const api = fakeChromiumApi();
    api.cdp.send = vi.fn().mockRejectedValue(new Error("Execution context was destroyed"));
    const result = await gestureScrollTool.execute(
      { chromium: api } as never,
      { udid: "chromium-cdp-19222", x: 0.5, y: 0.5, deltaY: 0.25, durationMs: 32 } as never
    );
    expect(result.scrolled).toBe(true);
    expect(api.server.sendWheel).toHaveBeenCalled();
  });

  it("schema rejects a scroll with no delta", () => {
    const parsed = gestureScrollTool.zodSchema!.safeParse({
      udid: "chromium-cdp-19222",
      x: 0.5,
      y: 0.5,
    });
    expect(parsed.success).toBe(false);
  });

  it("is chromium-only: capability gate rejects iOS and Android targets", () => {
    expect(() =>
      assertSupported("gesture-scroll", gestureScrollTool.capability!, chromiumDevice)
    ).not.toThrow();
    expect(() =>
      assertSupported("gesture-scroll", gestureScrollTool.capability!, iosDevice)
    ).toThrow(UnsupportedOperationError);
    expect(() =>
      assertSupported("gesture-scroll", gestureScrollTool.capability!, androidDevice)
    ).toThrow(UnsupportedOperationError);
  });
});

describe("gesture-swipe chromium lockout", () => {
  it("no longer declares chromium support — the gate names the tool clearly", () => {
    expect(gestureSwipeTool.capability).not.toHaveProperty("chromium");
    expect(() =>
      assertSupported("gesture-swipe", gestureSwipeTool.capability!, chromiumDevice)
    ).toThrow(/gesture-swipe.*not supported on chromium/);
  });
});
