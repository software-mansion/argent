import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What happened, in order: `launch` for `simctl launch`, `front <id>` for each foreground read. */
const events: string[] = [];

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (
      _cmd: string,
      args: readonly string[],
      opts: unknown,
      cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void
    ) => {
      if (args[0] === "simctl" && args[1] === "launch") events.push("launch");
      const callback = (typeof opts === "function" ? opts : cb!) as NonNullable<typeof cb>;
      const stdout =
        args[0] === "spawn" ? JSON.stringify({ exit_code: 0, stdout: "", stderr: "" }) : "";
      callback(null, { stdout, stderr: "" });
    },
  };
});

const tvOs = vi.hoisted(() => ({ value: false }));
vi.mock("../src/utils/ios-devices", () => ({
  isTvOsSimulator: vi.fn(async () => tvOs.value),
}));
vi.mock("../src/utils/sim-remote", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/sim-remote")>()),
  isRemoteTvOsSimulator: vi.fn(async () => tvOs.value),
}));

vi.mock("../src/blueprints/native-devtools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/blueprints/native-devtools")>()),
  precheckNativeDevtools: async () => undefined,
}));

import { ArtifactStore, type Registry } from "@argent/registry";
import { AX_SERVICE_NAMESPACE } from "../src/blueprints/ax-service";
import { createLaunchAppTool } from "../src/tools/launch-app";
import { createRestartAppTool } from "../src/tools/restart-app";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { isTvOsSimulator } from "../src/utils/ios-devices";
import { isRemoteTvOsSimulator } from "../src/utils/sim-remote";

const UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const APP = "com.example.portrait";
const PREVIOUS = "com.example.landscape";

/** The bundle ids the ax-service names as in front, one per read; the last one repeats. */
let fronts: string[];
let axUnavailable: boolean;
let alertVisible: boolean;
const foregroundApp = vi.fn(async () => {
  const bundleId = fronts.length > 1 ? fronts.shift()! : fronts[0]!;
  events.push(`front ${bundleId}`);
  return { alertVisible, bundleId };
});

const registry = {
  resolveService: vi.fn(async (urn: string) => {
    if (!urn.startsWith(`${AX_SERVICE_NAMESPACE}:`)) {
      return { networkCaptureAfterLaunch: async () => undefined };
    }
    events.push("ax");
    if (axUnavailable) throw new Error("ax-service could not start");
    return { foregroundApp };
  }),
} as unknown as Registry;

const isAppRunning = vi.fn(async () => true);

const LOCAL = { host: "an iOS simulator", udid: UDID, services: {}, capMs: 5_000 };
const CLOUD = {
  host: "an Argent Cloud iOS simulator",
  udid: `remote:${UDID}`,
  services: { nativeDevtools: { isAppRunning } },
  capMs: 8_000,
};

const toolsOn = ({ host, udid, services, capMs }: typeof LOCAL | typeof CLOUD) => [
  {
    name: "launch-app",
    host,
    capMs,
    run: (signal?: AbortSignal) =>
      createLaunchAppTool(registry).execute!(
        services,
        { udid, bundleId: APP },
        { artifacts: new ArtifactStore(), signal }
      ),
    ok: { launched: true, bundleId: APP },
  },
  {
    name: "restart-app",
    host,
    capMs,
    run: (signal?: AbortSignal) =>
      createRestartAppTool(registry).execute!(
        services,
        { udid, bundleId: APP },
        { artifacts: new ArtifactStore(), signal }
      ),
    ok: { restarted: true, bundleId: APP },
  },
];

beforeEach(() => {
  events.length = 0;
  fronts = [APP];
  axUnavailable = false;
  alertVisible = false;
  tvOs.value = false;
  vi.mocked(isTvOsSimulator).mockImplementation(async () => tvOs.value);
  vi.mocked(isRemoteTvOsSimulator).mockImplementation(async () => tvOs.value);
  foregroundApp.mockClear();
  isAppRunning.mockReset().mockResolvedValue(true);
  __resetDepCacheForTests();
  __primeDepCacheForTests(["xcrun", "sim-remote"]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each([...toolsOn(LOCAL), ...toolsOn(CLOUD)])("$name on $host", ({ run, ok, capMs }) => {
  it("answers once the accessibility service names the started app in front", async () => {
    // The service still resolves the app that was in front for a while after
    // `simctl launch` returns; what is read then (the orientation captures and
    // touches are turned by, the tree) would be that app's.
    fronts = [PREVIOUS, PREVIOUS, APP];

    await expect(run()).resolves.toEqual(ok);

    expect(events.filter((e) => e !== "ax")).toEqual([
      "launch",
      `front ${PREVIOUS}`,
      `front ${PREVIOUS}`,
      `front ${APP}`,
    ]);
  });

  it("does not wait out a system alert over the started app", async () => {
    fronts = [PREVIOUS, APP];
    alertVisible = true;

    await expect(run()).resolves.toEqual(ok);

    expect(events.at(-1)).toBe(`front ${APP}`);
  });

  it("stops waiting for an app that never comes to the front, and still succeeds", async () => {
    vi.useFakeTimers();
    fronts = [PREVIOUS];
    let settled = false;
    const result = run().finally(() => (settled = true));

    await vi.advanceTimersByTimeAsync(capMs - 100);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);

    await expect(result).resolves.toEqual(ok);
    expect(events.at(-1)).toBe(`front ${PREVIOUS}`);
  });

  it("does not wait when the accessibility service cannot be asked", async () => {
    axUnavailable = true;

    await expect(run()).resolves.toEqual(ok);

    expect(foregroundApp).not.toHaveBeenCalled();
  });

  it.each(["timeout", "abort"] as const)(
    "handles %s during a stalled simulator lookup",
    async (end) => {
      vi.useFakeTimers();
      vi.mocked(isTvOsSimulator).mockImplementation(() => new Promise<boolean>(() => {}));
      vi.mocked(isRemoteTvOsSimulator).mockImplementation(() => new Promise<boolean>(() => {}));
      const controller = new AbortController();
      let settled = false;
      const result = run(controller.signal).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      if (end === "abort") controller.abort();
      await vi.advanceTimersByTimeAsync(end === "abort" ? 0 : capMs - 100);
      expect(settled).toBe(true);
      await expect(result).resolves.toEqual(ok);
      expect(foregroundApp).not.toHaveBeenCalled();
    }
  );

  it("asks nothing of an Apple TV simulator, which runs no accessibility service", async () => {
    tvOs.value = true;

    await expect(run()).resolves.toEqual(ok);

    expect(events).not.toContain("ax");
  });

  it("starts the accessibility service before the launch", async () => {
    await expect(run()).resolves.toEqual(ok);

    expect(events.indexOf("ax")).toBeLessThan(events.indexOf("launch"));
  });
});

describe.each(toolsOn(CLOUD))("$name on $host", ({ run, ok }) => {
  it("stops the wait with a note when the app no longer runs", async () => {
    vi.useFakeTimers();
    fronts = [PREVIOUS];
    isAppRunning.mockResolvedValue(false);
    const result = run();

    await vi.advanceTimersByTimeAsync(6_100);

    await expect(result).resolves.toEqual({
      ...ok,
      note: `${APP} is not running: it stopped right after the launch.`,
    });
  });

  it("does not ask if the app runs when it comes to the front", async () => {
    fronts = [PREVIOUS, APP];

    await expect(run()).resolves.toEqual(ok);

    expect(isAppRunning).not.toHaveBeenCalled();
  });
});
