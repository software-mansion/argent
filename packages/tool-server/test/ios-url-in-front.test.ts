import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A link the system routes to an app that is already in front: the app is
// still named in front until the system brings the link's app forward.

type ExecCallback = (err: Error | null, out: { stdout: string; stderr: string }) => void;

const apps = vi.hoisted(() => ({ launchctl: "" }));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (_cmd: string, args: string[], opts: unknown, cb?: ExecCallback) => {
      const callback = (typeof opts === "function" ? opts : cb) as ExecCallback;
      callback(null, { stdout: args.includes("launchctl") ? apps.launchctl : "", stderr: "" });
    },
  };
});

vi.mock("../src/utils/ios-devices", () => ({
  isTvOsSimulator: vi.fn(async () => false),
}));

import { getFailureSignal, type DeviceInfo } from "@argent/registry";
import { isTvOsSimulator } from "../src/utils/ios-devices";
import { stopIosAppLeavingFront } from "../src/utils/ios-front-app";
import { assertIosUrlLaunchInFront } from "../src/utils/ios-url-launch";

const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const BUNDLE_ID = "dev.example.app";
const SAFARI = "com.apple.mobilesafari";
const SPRINGBOARD = "com.apple.springboard";
const device: DeviceInfo = { id: SIM, platform: "ios", kind: "simulator" };

function launchctl(...bundleIds: string[]): string {
  return bundleIds
    .map((id, i) => `${100 + i}\t0\tUIKitApplication:${id}[a${i}][rb-legacy]`)
    .join("\n");
}

type Front = { alertVisible: boolean; bundleId?: string };

// The reads the accessibility service gives on iOS 27.
const APP: Front = { alertVisible: false, bundleId: BUNDLE_ID };
const APP_UNDER_ALERT: Front = { alertVisible: true, bundleId: BUNDLE_ID };
const HOME: Front = { alertVisible: false, bundleId: SPRINGBOARD };
const SWITCHING: Front = { alertVisible: false };
const ALERT_OVER_HOME: Front = { alertVisible: true, bundleId: SPRINGBOARD };
const SAFARI_FRONT: Front = { alertVisible: false, bundleId: SAFARI };

/** An accessibility service that answers each read from its `[from ms, read]` step on. */
function readsFrom(...steps: Array<[number, Front]>) {
  const start = Date.now();
  const service = {
    foregroundApp: async () => {
      const elapsed = Date.now() - start;
      return steps.filter(([from]) => elapsed >= from).at(-1)![1];
    },
  };
  return { resolveService: vi.fn(async () => service) } as any;
}

/** An accessibility service that answers `first`, then `then` from `at` ms on. */
function fronts(first: Front, at = Number.POSITIVE_INFINITY, then: Front = first) {
  return readsFrom([0, first], [at, then]);
}

/** The app in front, and `bundleId` named in front from `at` ms on. */
function frontSwitchesAt(at: number, bundleId: string) {
  return fronts({ alertVisible: false, bundleId: BUNDLE_ID }, at, {
    alertVisible: false,
    bundleId,
  });
}

/** Runs `call` on fake time: what it threw or returned, and how long it took. */
async function run(
  call: Promise<string | undefined>
): Promise<{ err?: Error; note?: string; ms: number }> {
  const start = Date.now();
  let result: { err?: Error; note?: string; ms: number } | undefined;
  call.then(
    (note) => (result = { note, ms: Date.now() - start }),
    (err: Error) => (result = { err, ms: Date.now() - start })
  );
  while (!result && Date.now() - start < 20_000) await vi.advanceTimersByTimeAsync(50);
  return result!;
}

beforeEach(() => {
  vi.useFakeTimers();
  apps.launchctl = launchctl(BUNDLE_ID, SAFARI);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a routed link to an app already in front", () => {
  const url = "https://example.com/y";

  it("fails when a running app comes forward after the app was named in front", async () => {
    const registry = frontSwitchesAt(800, SAFARI);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err?.message).toContain(`${SAFARI} is in front`);
    expect(getFailureSignal(err)?.error_code).toBe("IOS_LAUNCH_URL_NOT_IN_FRONT");
  });

  it("waits past the hold while an app that started since the link comes forward", async () => {
    const registry = frontSwitchesAt(3_800, SAFARI);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID]) },
      })
    );

    expect(err?.message).toContain(`${SAFARI} is in front`);
  });

  it.each([
    ["over the app", APP_UNDER_ALERT],
    ["with no app named", { alertVisible: true }],
  ])(
    "passes with a note when a system alert shows %s after the link and the app runs",
    async (_case, alert) => {
      const registry = readsFrom([0, APP], [300, alert]);

      const { err, note, ms } = await run(
        assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
          byHelper: false,
          ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
        })
      );

      expect(err).toBeUndefined();
      expect(note).toContain("open the URL in another app");
      expect(ms).toBeLessThan(3_000);
    }
  );

  it.each([
    ["the home screen", HOME],
    ["an app switch", SWITCHING],
  ])(
    "fails when %s is in front until another app comes forward after the hold",
    async (_case, first) => {
      // Safari starts after the link, so the hold would be 6 s: it is named later.
      const registry = readsFrom([0, first], [1_000, SWITCHING], [7_000, SAFARI_FRONT]);

      const { err } = await run(
        assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
          byHelper: false,
          ranBefore: { apps: new Set([BUNDLE_ID]) },
        })
      );

      expect(err?.message).toContain(`${SAFARI} is in front`);
    }
  );

  it("fails when the home screen stays in front", async () => {
    const registry = readsFrom([0, APP], [300, HOME]);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err?.message).toContain("the home screen is in front");
  });

  it("fails when a system alert shows over the home screen", async () => {
    const registry = readsFrom([0, HOME], [300, ALERT_OVER_HOME]);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err?.message).toContain("the home screen is in front, and a system alert is showing");
    expect(err?.message).toContain("the alert may ask to open the URL in another app");
  });

  it("passes once the app is named again after a switch at the end of the hold", async () => {
    const registry = readsFrom([0, APP], [1_800, SWITCHING], [2_600, APP]);

    const { err, note, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err).toBeUndefined();
    expect(note).toBeUndefined();
    expect(ms).toBeGreaterThanOrEqual(2_600);
  });

  it("fails when a system alert shows and the app does not run, without blaming the scheme", async () => {
    apps.launchctl = launchctl(SAFARI);
    const registry = fronts({ alertVisible: true });

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err?.message).toContain("was not running after opening the URL");
    expect(err?.message).not.toContain("declares the scheme");
    expect(getFailureSignal(err)?.error_code).toBe("IOS_LAUNCH_URL_NOT_IN_FRONT");
  });

  it("passes without waiting longer when the simulator could not list the apps before the link", async () => {
    const registry = frontSwitchesAt(Number.POSITIVE_INFINITY, SAFARI);

    const { err, note, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: undefined },
      })
    );

    expect(err).toBeUndefined();
    expect(note).toBeUndefined();
    expect(ms).toBeLessThan(3_000);
  });

  it("passes when the app comes forward too late in the wait to finish the hold", async () => {
    const registry = fronts({ alertVisible: false, bundleId: SAFARI }, 14_000, {
      alertVisible: false,
      bundleId: BUNDLE_ID,
    });

    const { err, note } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err).toBeUndefined();
    expect(note).toBeUndefined();
  });

  it("passes after a bounded wait when an app that started since the link stays in the background", async () => {
    const registry = frontSwitchesAt(Number.POSITIVE_INFINITY, SAFARI);

    const { err, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID]) },
      })
    );

    expect(err).toBeUndefined();
    expect(ms).toBeLessThan(7_000);
  });

  it("passes once the app stayed in front and no other app started", async () => {
    const registry = frontSwitchesAt(Number.POSITIVE_INFINITY, SAFARI);

    const { err, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err).toBeUndefined();
    expect(ms).toBeLessThan(3_000);
  });
});

describe("a link the launch helper gave to the app", () => {
  const url = "myapp://x";

  it("passes with a note that names no other app when a prompt of the app shows at start", async () => {
    const registry = readsFrom([0, HOME], [1_000, SWITCHING], [3_000, APP_UNDER_ALERT]);

    const { err, note } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err).toBeUndefined();
    expect(note).toContain("system alert");
    expect(note).not.toContain("another app");
  });

  it("says the app may have exited at start when it is gone and the home screen stays", async () => {
    apps.launchctl = launchctl(SAFARI);
    const registry = fronts(HOME);

    const { err, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err?.message).toContain(
      "Argent gave the URL to the app itself, so the app may have exited at start."
    );
    expect(err?.message).not.toContain("alert");
    expect(ms).toBeGreaterThanOrEqual(15_000);
  });

  it("passes with the note after the whole wait when no app is named under an alert", async () => {
    const registry = fronts({ alertVisible: true });

    const { err, note, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err).toBeUndefined();
    expect(note).toContain("system alert");
    expect(ms).toBeGreaterThanOrEqual(15_000);
  });
});

describe("a URL launch on an Apple TV", () => {
  const url = "myapp://x";
  const HEADBOARD = "com.apple.HeadBoard";
  const PINEBOARD = "com.apple.PineBoard";

  /** A TV focus reader that names each `[from ms, app]` step's app in front from then on. */
  function tvReadsFrom(...steps: Array<[number, string | undefined]>) {
    const start = Date.now();
    const tv = {
      describe: async () => {
        const elapsed = Date.now() - start;
        const bundleId = steps.filter(([from]) => elapsed >= from).at(-1)![1];
        return { bundleId, focused: null, focusable: [] };
      },
    };
    return { resolveService: vi.fn(async () => tv) } as any;
  }

  beforeEach(() => {
    vi.mocked(isTvOsSimulator).mockResolvedValue(true);
    return () => vi.mocked(isTvOsSimulator).mockResolvedValue(false);
  });

  it("fails when the home screen stays in front of the running app", async () => {
    const registry = tvReadsFrom([0, HEADBOARD]);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err?.message).toContain(`${BUNDLE_ID} was not in front after opening the URL`);
    expect(err?.message).toContain("the home screen is in front");
    expect(getFailureSignal(err)?.error_code).toBe("IOS_LAUNCH_URL_NOT_IN_FRONT");
  });

  it("passes once the app is named in front after the home screen and the system shell", async () => {
    const registry = tvReadsFrom(
      [0, HEADBOARD],
      [300, undefined],
      [500, "com.apple.PineBoard"],
      [900, BUNDLE_ID]
    );

    const { err, note, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err).toBeUndefined();
    expect(note).toBeUndefined();
    expect(ms).toBeGreaterThanOrEqual(900);
    expect(ms).toBeLessThan(2_000);
  });

  // tvOS 27.0: under a permission dialog the TV focus reader names the system
  // shell, with the dialog's buttons as the focusable elements.
  it("passes with a note when the system shell stays in front of the running app", async () => {
    const registry = tvReadsFrom([0, PINEBOARD]);

    const { err, note } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err).toBeUndefined();
    expect(note).toContain("system dialog");
  });

  it("names the system shell, not the home screen, when the app is gone under it", async () => {
    apps.launchctl = launchctl(SAFARI);
    const registry = tvReadsFrom([0, PINEBOARD]);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err?.message).toContain(
      `${BUNDLE_ID} was not running after opening the URL: the system shell is in front`
    );
  });

  it("says the app may have exited at start when it is gone and the home screen is in front", async () => {
    apps.launchctl = launchctl(SAFARI);
    const registry = tvReadsFrom([0, HEADBOARD]);

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, url, undefined, { byHelper: true })
    );

    expect(err?.message).toBe(
      `${BUNDLE_ID} was not running after opening the URL: the home screen is in front. ` +
        "Argent gave the URL to the app itself, so the app may have exited at start."
    );
  });

  // A new simulator used right after its first boot can read so with the app in front.
  it("passes the running app with a note when the reader never names an app", async () => {
    const { err, note } = await run(
      assertIosUrlLaunchInFront(tvReadsFrom([0, undefined]), device, BUNDLE_ID, url, undefined, {
        byHelper: true,
      })
    );

    expect(err).toBeUndefined();
    expect(note).toContain("could not read which app is in front");
  });

  it.each([
    ["the home screen and then no app", [0, HEADBOARD], [14_800, undefined]],
    ["no app for 6 s and then the home screen", [0, undefined], [6_000, HEADBOARD]],
  ] as Array<[string, [number, string | undefined], [number, string | undefined]]>)(
    "fails when the reader names %s",
    async (_case, ...reads) => {
      const { err } = await run(
        assertIosUrlLaunchInFront(tvReadsFrom(...reads), device, BUNDLE_ID, url, undefined, {
          byHelper: true,
        })
      );

      expect(getFailureSignal(err)?.error_code).toBe("IOS_LAUNCH_URL_NOT_IN_FRONT");
    }
  );

  it("fails when the app is gone and the reader names no app", async () => {
    apps.launchctl = launchctl(SAFARI);

    const { err } = await run(
      assertIosUrlLaunchInFront(tvReadsFrom([0, undefined]), device, BUNDLE_ID, url, undefined, {
        byHelper: true,
      })
    );

    expect(getFailureSignal(err)?.failure_stage).toBe("ios_launch_url_not_running");
  });

  it("returns after a bounded wait when the reader keeps naming the stopped app", async () => {
    const registry = tvReadsFrom([0, BUNDLE_ID]);
    const stop = vi.fn(async () => {});

    const { err, ms } = await run(
      stopIosAppLeavingFront(registry, device, BUNDLE_ID, stop).then(() => undefined)
    );

    expect(err).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
    expect(ms).toBeGreaterThanOrEqual(5_000);
    expect(ms).toBeLessThan(6_000);
  });

  // The launch goes on after it, so a cancelled restart leaves no app stopped.
  it("ends the wait after the stop when the call is cancelled", async () => {
    const controller = new AbortController();
    const stop = vi.fn(async () => controller.abort());

    const { err, ms } = await run(
      stopIosAppLeavingFront(
        tvReadsFrom([0, BUNDLE_ID]),
        device,
        BUNDLE_ID,
        stop,
        controller.signal
      ).then(() => undefined)
    );

    expect(err).toBeUndefined();
    expect(stop).toHaveBeenCalledOnce();
    expect(ms).toBeLessThan(1_000);
  });

  // A reader that fails must not turn a restart into an app stopped and never launched.
  it("returns after the stop when the reader cannot start or cannot answer", async () => {
    const tv = { describe: vi.fn(async () => Promise.reject(new Error("no daemon"))) };
    const registries = [
      { resolveService: vi.fn(async () => Promise.reject(new Error("no daemon"))) },
      { resolveService: vi.fn(async () => tv) },
    ];
    for (const registry of registries) {
      const stop = vi.fn(async () => {});

      const { err, ms } = await run(
        stopIosAppLeavingFront(registry as any, device, BUNDLE_ID, stop).then(() => undefined)
      );

      expect(err).toBeUndefined();
      expect(stop).toHaveBeenCalledOnce();
      expect(ms).toBeLessThan(1_000);
    }
    expect(tv.describe).toHaveBeenCalledOnce();
  });
});
