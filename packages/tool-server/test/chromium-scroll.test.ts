import { describe, it, expect, vi } from "vitest";
import { gestureScrollTool } from "../src/tools/gesture-scroll";
import { gestureSwipeTool } from "../src/tools/gesture-swipe";
import { assertSupported, UnsupportedOperationError } from "../src/utils/capability";
import { resolveDevice } from "../src/utils/device-info";

// The scroll/swipe split: a desktop renderer scrolls with wheel events
// (gesture-scroll, chromium-only) while touch platforms scroll with a drag
// gesture (gesture-swipe, ios/android-only). These tests pin both the scroll
// distance math and the capability fence between the two tools.

const chromiumDevice = resolveDevice("chromium-cdp-19222");
const iosDevice = resolveDevice("AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA");
const androidDevice = resolveDevice("emulator-5554");

function fakeChromiumApi(visibility = "visible") {
  return {
    getViewport: () => ({ width: 800, height: 600, devicePixelRatio: 2 }),
    server: { scroll: vi.fn().mockResolvedValue(undefined) },
    cdp: { send: vi.fn().mockResolvedValue({ result: { value: visibility } }) },
  };
}

describe("gesture-scroll", () => {
  const scrollArgs = async (params: Record<string, number>) => {
    const api = fakeChromiumApi();
    await gestureScrollTool.execute(
      { chromium: api } as never,
      { udid: "chromium-cdp-19222", x: 0.5, y: 0.65, ...params } as never
    );
    expect(api.server.scroll).toHaveBeenCalledTimes(1);
    return api.server.scroll.mock.calls[0]!;
  };

  it("scrolls the requested fraction of the viewport from the anchor point", async () => {
    expect(await scrollArgs({ deltaX: 0.1, deltaY: -0.5, durationMs: 2000 })).toEqual([
      { x: 0.5, y: 0.65 },
      80,
      -300,
      2000,
    ]);
  });

  it("lasts 300ms by default", async () => {
    expect((await scrollArgs({ deltaY: 0.25 }))[3]).toBe(300);
  });

  it("scrolls whole pixels, and as far back as forward", async () => {
    // 0.3325 of 600 is 199.5px, a tie that must round away from zero both ways,
    // or every back-and-forth pair drifts a pixel.
    expect((await scrollArgs({ deltaY: 0.3325 }))[2]).toBe(200);
    expect((await scrollArgs({ deltaY: -0.3325 }))[2]).toBe(-200);
  });

  it("fails fast with an actionable error when the window is hidden", async () => {
    // A hidden window halts the input pipeline: the scroll would stall
    // past the CDP timeout, so the tool must refuse before it starts.
    const api = fakeChromiumApi("hidden");
    await expect(
      gestureScrollTool.execute(
        { chromium: api } as never,
        { udid: "chromium-cdp-19222", x: 0.5, y: 0.5, deltaY: 0.25 } as never
      )
    ).rejects.toThrow(/hidden/);
    expect(api.server.scroll).not.toHaveBeenCalled();
  });

  it("proceeds with the scroll when the visibility probe itself rejects", async () => {
    // A failed read proves nothing: a Runtime.evaluate rejected mid-navigation
    // (execution context destroyed) must not fail the scroll — the
    // scroll needs no JS context. Only an explicit "hidden" refuses.
    const api = fakeChromiumApi();
    api.cdp.send = vi.fn().mockRejectedValue(new Error("Execution context was destroyed"));
    const result = await gestureScrollTool.execute(
      { chromium: api } as never,
      { udid: "chromium-cdp-19222", x: 0.5, y: 0.5, deltaY: 0.25, durationMs: 32 } as never
    );
    expect(result.scrolled).toBe(true);
    expect(api.server.scroll).toHaveBeenCalled();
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
