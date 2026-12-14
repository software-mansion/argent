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
const device: DeviceInfo = { id: SIM, platform: "ios", kind: "simulator" };

function launchctl(...bundleIds: string[]): string {
  return bundleIds
    .map((id, i) => `${100 + i}\t0\tUIKitApplication:${id}[a${i}][rb-legacy]`)
    .join("\n");
}

/**
 * An accessibility service that names `bundleId` in front from `at` ms on, the
 * app before that; with `alert`, the app stays named under a system alert.
 */
function frontSwitchesAt(at: number, bundleId: string, alert = false) {
  const start = Date.now();
  const service = {
    foregroundApp: async () => {
      const switched = Date.now() - start >= at;
      return {
        alertVisible: switched && alert,
        bundleId: switched && !alert ? bundleId : BUNDLE_ID,
      };
    },
  };
  return { resolveService: vi.fn(async () => service) } as any;
}

/** Runs `call` on fake time: what it threw, and how long it took. */
async function run(call: Promise<void>): Promise<{ err?: Error; ms: number }> {
  const start = Date.now();
  let result: { err?: Error; ms: number } | undefined;
  call.then(
    () => (result = { ms: Date.now() - start }),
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

  it("fails when a system alert shows over the app after the link", async () => {
    const registry = frontSwitchesAt(800, SAFARI, true);

    const { err, ms } = await run(
      assertIosUrlLaunchInFront(registry, device, BUNDLE_ID, "myapp://x", undefined, {
        byHelper: false,
        ranBefore: { apps: new Set([BUNDLE_ID, SAFARI]) },
      })
    );

    expect(err?.message).toContain("a system alert is showing over it");
    expect(ms).toBeLessThan(2_000);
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
