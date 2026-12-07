import { afterEach, describe, expect, it, vi } from "vitest";

const simctlMock = vi.fn();
const execFileMock = vi.fn();
/** The scripted host: what `simctl list` reports booted, and whether `pgrep` finds a `launchd_sim`. */
const host = { booted: [] as string[], simulatorProcess: true };
const pgrepMock = vi.fn(async () => host.simulatorProcess);
const firstLaunchMock = vi.fn(() => false);

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (...args: unknown[]) => {
    const done = args.at(-1) as (err: Error | null, out?: unknown) => void;
    const result = execFileMock(args[0], args[1]);
    if (result instanceof Error) done(result);
    else done(null, { stdout: "", stderr: "" });
  },
}));

vi.mock("../src/utils/simctl-exec", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/simctl-exec")>()),
  execSimctl: async (args: readonly string[]) => simctlMock("xcrun", args),
}));

vi.mock("../src/utils/simulator-processes", () => ({
  anySimulatorProcessRunning: () => pgrepMock(),
}));

vi.mock("../src/utils/xcode-first-launch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/xcode-first-launch")>()),
  xcodeFirstLaunchPending: () => firstLaunchMock(),
}));

import { ServiceState, type Registry } from "@argent/registry";
import { nativeDevtoolsRef, type NativeDevtoolsApi } from "../src/blueprints/native-devtools";
import { startSimulatorWatcher } from "../src/utils/simulator-watcher";
import { targetSimulators, untargetSimulators, watcherRegistry } from "./helpers/watcher-registry";

/** The real probe, which this file's mock of the module hides from the watcher. */
async function anySimulatorProcessRunning(): Promise<boolean> {
  const actual = await vi.importActual<typeof import("../src/utils/simulator-processes")>(
    "../src/utils/simulator-processes"
  );
  return actual.anySimulatorProcessRunning();
}

const UDID = "11111111-1111-1111-1111-111111111111";
const URN = `NativeDevtools:${UDID}`;
const TICK_MS = 10_000;

function scriptHost(): void {
  simctlMock.mockImplementation(() =>
    JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-5": host.booted.map((udid) => ({
          udid,
          state: "Booted",
        })),
      },
    })
  );
}

/** Polls of the default device set, so a configured additional set does not change the count. */
function polls(): number {
  return simctlMock.mock.calls.filter(([, args]) => !(args as string[]).includes("--set")).length;
}

/** A registry whose native-devtools service runs from resolve until dispose. */
function makeRegistry(): {
  registry: Registry;
  resolveService: ReturnType<typeof vi.fn>;
  disposeService: ReturnType<typeof vi.fn>;
} {
  const api = {
    isEnvSetup: () => true,
    ensureEnvReady: async () => {},
    reverifyEnv: async () => {},
  } as unknown as NativeDevtoolsApi;
  let state = ServiceState.IDLE;
  const resolveService = vi.fn(async () => {
    state = ServiceState.RUNNING;
    return api;
  });
  const disposeService = vi.fn(async () => {
    state = ServiceState.IDLE;
  });
  const registry = watcherRegistry({
    resolveService,
    disposeService,
    getServiceState: () => state,
  });
  return { registry, resolveService, disposeService };
}

let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  simctlMock.mockReset();
  execFileMock.mockReset();
  pgrepMock.mockClear();
  pgrepMock.mockImplementation(async () => host.simulatorProcess);
  firstLaunchMock.mockClear();
  host.booted = [];
  host.simulatorProcess = true;
});

describe("simulator watcher, with no simulator targeted", () => {
  it("polls only at startup, then from the tick after a tool targets one", async () => {
    vi.useFakeTimers();
    host.booted = [UDID];
    scriptHost();
    const { registry, resolveService } = makeRegistry();
    ({ stop } = startSimulatorWatcher(registry));

    await vi.advanceTimersByTimeAsync(5 * TICK_MS);
    expect(polls()).toBe(1);
    expect(resolveService).not.toHaveBeenCalled();

    targetSimulators(registry, UDID);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(polls()).toBe(2);
    expect(resolveService).toHaveBeenCalledWith(URN, expect.anything());
  });

  it("stops polling once a tool stops the only targeted simulator's service", async () => {
    vi.useFakeTimers();
    host.booted = [UDID];
    scriptHost();
    const { registry } = makeRegistry();
    ({ stop } = startSimulatorWatcher(registry));
    targetSimulators(registry, UDID);
    await vi.advanceTimersByTimeAsync(2 * TICK_MS);
    const before = polls();

    untargetSimulators(registry, UDID);
    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect(polls()).toBe(before);
  });

  it("does not read Xcode's install state on its idle ticks", async () => {
    vi.useFakeTimers();
    scriptHost();
    ({ stop } = startSimulatorWatcher(makeRegistry().registry));
    const atStartup = firstLaunchMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(5 * TICK_MS);
    expect(firstLaunchMock.mock.calls.length).toBe(atStartup);
  });

  it.each([
    ["a cloud simulator", { id: `remote:${UDID}`, platform: "ios-remote", kind: "simulator" }],
    ["a physical iPhone", { id: "00008110-000978540290401E", platform: "ios", kind: "device" }],
  ] as const)("ignores the native-devtools service of %s", async (_name, device) => {
    vi.useFakeTimers();
    host.booted = [UDID];
    scriptHost();
    const { registry } = makeRegistry();
    ({ stop } = startSimulatorWatcher(registry));
    registry.events.emit(
      "serviceStateChange",
      nativeDevtoolsRef(device).urn,
      ServiceState.STARTING,
      ServiceState.RUNNING
    );

    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect(pgrepMock).not.toHaveBeenCalled();
    expect(polls()).toBe(1);
  });

  it("ignores a simulator ARGENT_SIMULATOR_WATCH_UDIDS leaves out", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ARGENT_SIMULATOR_WATCH_UDIDS", "");
    host.booted = [UDID];
    scriptHost();
    const { registry } = makeRegistry();
    ({ stop } = startSimulatorWatcher(registry));
    targetSimulators(registry, UDID);

    await vi.advanceTimersByTimeAsync(3 * TICK_MS);
    expect(pgrepMock).not.toHaveBeenCalled();
    expect(polls()).toBe(1);
  });
});

describe("simulator watcher, with no simulator process on the host", () => {
  it("keeps polling a tracked simulator, so its shutdown is seen and disposed", async () => {
    vi.useFakeTimers();
    host.booted = [UDID];
    scriptHost();
    const { registry, disposeService } = makeRegistry();
    ({ stop } = startSimulatorWatcher(registry));
    targetSimulators(registry, UDID);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    const before = polls();

    host.booted = [];
    host.simulatorProcess = false;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(polls()).toBe(before + 1);
    expect(disposeService).toHaveBeenCalledWith(URN);
  });

  it("skips polls while the targeted simulator is shut down, and arms it again when it boots", async () => {
    vi.useFakeTimers();
    host.booted = [UDID];
    scriptHost();
    const { registry, resolveService } = makeRegistry();
    ({ stop } = startSimulatorWatcher(registry));
    targetSimulators(registry, UDID);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    host.booted = [];
    host.simulatorProcess = false;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    const afterShutdown = polls();
    const armsBefore = resolveService.mock.calls.length;

    await vi.advanceTimersByTimeAsync(4 * TICK_MS);
    expect(polls()).toBe(afterShutdown);

    host.booted = [UDID];
    host.simulatorProcess = true;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(polls()).toBe(afterShutdown + 1);
    expect(resolveService.mock.calls.length).toBe(armsBefore + 1);
  });
});

describe("simulator watcher, stopped while pgrep runs", () => {
  it("calls no simctl once pgrep answers", async () => {
    vi.useFakeTimers();
    host.booted = [UDID];
    scriptHost();
    let answer: (running: boolean) => void = () => {};
    pgrepMock.mockImplementation(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const { registry } = makeRegistry();
    const watcher = startSimulatorWatcher(registry);
    await watcher.ready;
    host.booted = [];
    targetSimulators(registry, UDID);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(pgrepMock).toHaveBeenCalledOnce();
    const before = polls();

    watcher.stop();
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(polls()).toBe(before);
  });
});

describe("anySimulatorProcessRunning", () => {
  it("asks pgrep for launchd_sim and reads a match as running", async () => {
    execFileMock.mockReturnValue(undefined);
    expect(await anySimulatorProcessRunning()).toBe(true);
    expect(execFileMock).toHaveBeenCalledWith("pgrep", ["-x", "launchd_sim"]);
  });

  it("reads pgrep's exit 1 as no simulator", async () => {
    execFileMock.mockReturnValue(Object.assign(new Error("exit 1"), { code: 1 }));
    expect(await anySimulatorProcessRunning()).toBe(false);
  });

  it.each([
    ["a missing pgrep", Object.assign(new Error("spawn pgrep ENOENT"), { code: "ENOENT" })],
    ["a timeout", Object.assign(new Error("killed"), { code: null, killed: true })],
    ["pgrep's exit 2", Object.assign(new Error("exit 2"), { code: 2 })],
  ])("reads %s as a simulator that may run", async (_name, err) => {
    execFileMock.mockReturnValue(err);
    expect(await anySimulatorProcessRunning()).toBe(true);
  });
});
