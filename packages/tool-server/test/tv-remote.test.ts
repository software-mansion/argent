import { describe, it, expect, vi, beforeEach } from "vitest";

// Stub the device round-trip; keep REMOTE_BUTTONS real so the schema enum is genuine.
const injectVegaButtons = vi.fn();
vi.mock("../src/utils/vega-input", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/vega-input")>();
  return { ...actual, injectVegaButtons: (...a: unknown[]) => injectVegaButtons(...a) };
});

import type { ToolContext } from "@argent/registry";
import { createTvRemoteTool } from "../src/tools/tv-remote";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { UnsupportedOperationError } from "../src/utils/capability";
import type { TvControlApi } from "../src/blueprints/tv-control-types";

// resolveDevice is pure (shape-based), so real udids drive the platform branch.
const VEGA_UDID = "amazon-test01";
const TVOS_UDID = "DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD";
const ANDROID_TV_SERIAL = "emulator-5556";

// A registry whose resolveService hands back a navigate spy for the focus-driven
// TV backends (Apple TV / Android TV). Vega never resolves a service — it injects
// over adb directly.
function makeRegistry() {
  const navigate = vi.fn().mockResolvedValue(undefined);
  const api = { navigate } as unknown as TvControlApi;
  const registry = { resolveService: vi.fn(async () => api) } as never;
  return { registry, navigate };
}

beforeEach(() => {
  // The Vega path's dependency gate resolves a real `adb` off PATH, $ANDROID_HOME
  // and the default SDK locations, so without priming these tests pass only on a
  // machine that has the Android SDK installed. Prime it, as boot-device and
  // await-screen-idle do.
  __resetDepCacheForTests();
  __primeDepCacheForTests(["adb"]);
  injectVegaButtons.mockReset();
  injectVegaButtons.mockResolvedValue(undefined);
});

describe("tv-remote execute — Vega", () => {
  it("flattens `repeat` over a single button", async () => {
    const { registry } = makeRegistry();
    const res = await createTvRemoteTool(registry).execute!(
      {},
      { udid: VEGA_UDID, button: "down", repeat: 3 }
    );
    expect(injectVegaButtons).toHaveBeenCalledWith(VEGA_UDID, ["down", "down", "down"]);
    expect(res).toEqual({ pressed: ["down", "down", "down"], count: 3 });
  });

  it("flattens `repeat` over a button path and reports the right count", async () => {
    const { registry } = makeRegistry();
    const res = await createTvRemoteTool(registry).execute!(
      {},
      { udid: VEGA_UDID, button: ["up", "down"], repeat: 2 }
    );
    expect(injectVegaButtons).toHaveBeenCalledWith(VEGA_UDID, ["up", "down", "up", "down"]);
    expect(res).toEqual({ pressed: ["up", "down", "up", "down"], count: 4 });
  });

  it("defaults to a single press when no repeat is given", async () => {
    const { registry } = makeRegistry();
    const res = await createTvRemoteTool(registry).execute!(
      {},
      { udid: VEGA_UDID, button: "select" }
    );
    expect(injectVegaButtons).toHaveBeenCalledWith(VEGA_UDID, ["select"]);
    expect(res.count).toBe(1);
  });

  it("supports Vega-only media/volume buttons", async () => {
    const { registry } = makeRegistry();
    const res = await createTvRemoteTool(registry).execute!(
      {},
      { udid: VEGA_UDID, button: "volumeUp" }
    );
    expect(injectVegaButtons).toHaveBeenCalledWith(VEGA_UDID, ["volumeUp"]);
    expect(res.count).toBe(1);
  });
});

describe("tv-remote execute — Apple TV / Android TV (focus-driven)", () => {
  it("routes a D-pad path on Apple TV through the tv-control navigate", async () => {
    const { registry, navigate } = makeRegistry();
    const res = await createTvRemoteTool(registry).execute!(
      {},
      { udid: TVOS_UDID, button: ["right", "select"] }
    );
    expect(navigate.mock.calls.map((c) => c[0])).toEqual(["right", "select"]);
    expect(injectVegaButtons).not.toHaveBeenCalled();
    expect(res).toEqual({ pressed: ["right", "select"], count: 2 });
  });

  it("passes each remote button straight through to navigate on Android TV", async () => {
    const { registry, navigate } = makeRegistry();
    await createTvRemoteTool(registry).execute!(
      {},
      { udid: ANDROID_TV_SERIAL, button: ["back", "menu"] }
    );
    expect(navigate.mock.calls.map((c) => c[0])).toEqual(["back", "menu"]);
  });

  it("supports media-transport / volume buttons on Android TV (real adb keyevents)", async () => {
    const { registry, navigate } = makeRegistry();
    const res = await createTvRemoteTool(registry).execute!(
      {},
      { udid: ANDROID_TV_SERIAL, button: ["fastForward", "volumeUp", "mute"] }
    );
    expect(navigate.mock.calls.map((c) => c[0])).toEqual(["fastForward", "volumeUp", "mute"]);
    expect(res).toEqual({ pressed: ["fastForward", "volumeUp", "mute"], count: 3 });
  });

  it("rejects inert media / volume buttons on Apple TV without pressing anything", async () => {
    const { registry, navigate } = makeRegistry();
    await expect(
      createTvRemoteTool(registry).execute!({}, { udid: TVOS_UDID, button: ["right", "volumeUp"] })
    ).rejects.toBeInstanceOf(UnsupportedOperationError);
    // Whole path rejected up front — no partial execution.
    expect(navigate).not.toHaveBeenCalled();
  });

  it("stops pressing mid-path when the invocation signal is already aborted", async () => {
    const { registry, navigate } = makeRegistry();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createTvRemoteTool(registry).execute!(
        {},
        { udid: ANDROID_TV_SERIAL, button: ["up", "down", "select"] },
        { artifacts: {}, signal: controller.signal } as unknown as ToolContext
      )
    ).rejects.toThrow();
    // Aborted before the first press — nothing fired at the held device.
    expect(navigate).not.toHaveBeenCalled();
  });

  it("aborts partway through a long path once the client disconnects", async () => {
    const { registry, navigate } = makeRegistry();
    const controller = new AbortController();
    // Abort after the 2nd press lands; the loop must not fire the remaining ones.
    navigate.mockImplementation(async () => {
      if (navigate.mock.calls.length >= 2) controller.abort();
    });
    await expect(
      createTvRemoteTool(registry).execute!(
        {},
        { udid: ANDROID_TV_SERIAL, button: ["up", "up", "up", "up", "up"] },
        { artifacts: {}, signal: controller.signal } as unknown as ToolContext
      )
    ).rejects.toThrow();
    // Pressed exactly the two before the abort, then bailed — not all five.
    expect(navigate).toHaveBeenCalledTimes(2);
  });
});

describe("tv-remote button schema", () => {
  const schema = createTvRemoteTool({} as never).zodSchema!;

  it("coerces a JSON-array string back to an array", () => {
    expect(schema.parse({ udid: "x", button: '["up","down"]' }).button).toEqual(["up", "down"]);
  });

  it("coerces a comma-separated string back to an array", () => {
    expect(schema.parse({ udid: "x", button: "up, down" }).button).toEqual(["up", "down"]);
  });

  it("keeps a single button as a scalar", () => {
    expect(schema.parse({ udid: "x", button: "select" }).button).toBe("select");
  });

  it("rejects an unknown button and an empty path", () => {
    expect(() => schema.parse({ udid: "x", button: "nope" })).toThrow();
    expect(() => schema.parse({ udid: "x", button: [] })).toThrow();
  });
});
