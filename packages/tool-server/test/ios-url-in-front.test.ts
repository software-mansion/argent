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

/** An accessibility service that answers `first`, then `then` from `at` ms on. */
function fronts(first: Front, at = Number.POSITIVE_INFINITY, then: Front = first) {
  const start = Date.now();
  const service = {
    foregroundApp: async () => (Date.now() - start >= at ? then : first),
  };
  return { resolveService: vi.fn(async () => service) } as any;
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
    ["over the app", { alertVisible: true, bundleId: BUNDLE_ID }],
    ["named as the system app's", { alertVisible: false, bundleId: SPRINGBOARD }],
    ["with no app named", { alertVisible: true }],
  ])(
    "passes with a note when a system alert shows %s after the link and the app runs",
    async (_case, alert) => {
      const registry = fronts({ alertVisible: false, bundleId: BUNDLE_ID }, 300, alert);

      const { err, note, ms } = await run(
        assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
          byHelper: false,
          ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
        })
      );

      expect(err).toBeUndefined();
      expect(note).toContain("system alert");
      expect(ms).toBeLessThan(3_000);
    }
  );

  it("fails when a system alert shows and the app does not run, without naming an app in front", async () => {
    apps.launchctl = launchctl(SAFARI);
    const registry = fronts({ alertVisible: true });

    const { err } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err?.message).toContain("was not running after opening the URL");
    expect(err?.message).not.toContain("no app is named in front");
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
