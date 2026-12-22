import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  FAILURE_CODES,
  FailureError,
  Registry,
  getFailureSignal,
  type DeviceInfo,
} from "@argent/registry";
import { WebSocketServer } from "ws";
import { toSimulatorNetworkError } from "../src/utils/format-error";

// ─── Mocks ───────────────────────────────────────────────────────────
//
// We mock at the module-boundary layer so the real blueprint factory runs —
// this is a repro of the dispatch and stdio behaviour, not a shape check.
// If any of these are quietly regressed, hands-on Android sessions will start
// failing before this test does, so the assertions below are deliberately
// specific (argv, stdio).

const spawnMock = vi.fn();
const clearAutomationEnabledOrWarnMock = vi.fn();

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: spawnMock,
  };
});

vi.mock("../src/utils/ax-prefs", () => ({
  clearAutomationEnabledOrWarn: (...args: unknown[]) => clearAutomationEnabledOrWarnMock(...args),
}));

// `android.sdkRoot` reaches the binary as ANDROID_HOME; stub the config read
// so the dev's own config.json cannot leak into the spawn assertions.
const androidSdkRootMock = vi.fn((): string | null => null);
vi.mock("@argent/configuration-core", async () => {
  const actual = await vi.importActual<typeof import("@argent/configuration-core")>(
    "@argent/configuration-core"
  );
  return { ...actual, getAndroidSdkRoot: () => androidSdkRootMock() };
});

const sendCommandMock = vi.fn(async (..._args: unknown[]) => ({}));
vi.mock("../src/utils/simulator-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/simulator-client")>()),
  sendCommand: (...args: unknown[]) => sendCommandMock(...args),
}));

vi.mock("../src/utils/apksim", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/apksim")>()),
  isApksim: async () => false,
}));

vi.mock("@argent/native-devtools-ios", () => ({
  simulatorServerBinaryPath: () => "/fake/bin/simulator-server",
  simulatorServerRunDir: () => "/fake/bin",
}));

// The factory now probes the runtime kind to reject tvOS sims. Mock it to the
// iOS path (false) so these spawn/stdio tests stay hermetic — no real `simctl`,
// which would otherwise hang the fake-timer test waiting on a child process.
const isFoldableSimulatorMock = vi.fn(async (_udid: string) => false);
const isTvOsSimulatorMock = vi.fn(async (_udid: string) => false);
vi.mock("../src/utils/ios-devices", () => ({
  isTvOsSimulator: (udid: string) => isTvOsSimulatorMock(udid),
  // A foldable's factory probes the server for its panels; every case here is
  // a plain device unless it flips this.
  isFoldableSimulator: (udid: string) => isFoldableSimulatorMock(udid),
}));

// Device-set resolution reads the user's config + probes simctl — mock it to
// the default set (null) so spawns stay hermetic; the additional-set spawn
// test flips it per-case.
const deviceSetForUdidMock = vi.fn(async (_udid: string): Promise<string | null> => null);
vi.mock("../src/utils/ios-device-sets", () => ({
  deviceSetForUdid: (udid: string) => deviceSetForUdidMock(udid),
}));

const waitForFirstFrameMock = vi.fn(async (_timeoutMs: number) => Buffer.alloc(0));
const openMjpegStreamMock = vi.fn(async (_url: string) => ({
  latest: Buffer.alloc(0) as Buffer | null,
  waitForFirstFrame: waitForFirstFrameMock,
  close: vi.fn(),
}));
vi.mock("../src/tools/screen-recording/mjpeg-stream", () => ({
  openMjpegStream: (url: string) => openMjpegStreamMock(url),
}));

// Only `runAdb` is replaced; the physical-phone path probes `adb reverse` and
// reaps the screen-sharing agent through it (#1161).
const runAdbMock = vi.fn(async (_args: string[], _options?: { timeoutMs?: number }) => ({
  stdout: "",
  stderr: "",
}));
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  runAdb: (args: string[], options?: { timeoutMs?: number }) => runAdbMock(args, options),
}));

function makeFakeProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: Readable;
    stdin: { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = new Readable({ read() {} });
  proc.stderr = new Readable({ read() {} });
  proc.stdin = { write: vi.fn() };
  proc.kill = vi.fn();
  return proc;
}

/**
 * Push the readiness lines into stdout so readline's line events fire and the
 * blueprint resolves. We push on nextTick so the blueprint has time to attach
 * its listener after calling `spawn`.
 *
 * A real streaming simulator-server prints `stream_ready` BEFORE `api_ready`
 * (see the comment in spawnSimulatorServerProcess). Emitting both — in that
 * order — lets the blueprint resolve immediately. Emitting only `api_ready`
 * (the old behavior) forced every test to wait out the full STREAM_GRACE_MS
 * non-streaming fallback window, adding ~500ms of dead time per test. The
 * grace-window fallback itself is covered explicitly, with fake timers, by
 * the dedicated non-streaming test below.
 */
function signalReady(proc: ReturnType<typeof makeFakeProc>, port: number) {
  setImmediate(() => {
    proc.stdout.push(`stream_ready http://127.0.0.1:${port + 1}\n`);
    proc.stdout.push(`api_ready http://127.0.0.1:${port}\n`);
  });
}

function spawnReadyAt(proc: ReturnType<typeof makeFakeProc>, port: number) {
  return () => {
    signalReady(proc, port);
    return proc;
  };
}

function iosDevice(udid: string): DeviceInfo {
  return { id: udid, platform: "ios", kind: "simulator" };
}

function androidDevice(serial: string): DeviceInfo {
  return { id: serial, platform: "android", kind: "emulator" };
}

async function startAdbFallback(serial: string, port: number, discoveryStderr: string) {
  const grpcLess = makeFakeProc();
  const fallback = makeFakeProc();
  spawnMock.mockReturnValueOnce(grpcLess).mockReturnValueOnce(fallback);
  const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
  const device = androidDevice(serial);
  const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
  setImmediate(() => {
    grpcLess.stderr.push(discoveryStderr);
    setTimeout(() => {
      grpcLess.emit("exit", 1);
      signalReady(fallback, port);
    }, 20);
  });
  return factoryPromise;
}

describe("simulatorServerBlueprint.factory — receives a pre-resolved DeviceInfo", () => {
  beforeEach(async () => {
    spawnMock.mockReset();
    runAdbMock.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
    androidSdkRootMock.mockReturnValue(null);
    clearAutomationEnabledOrWarnMock.mockReset().mockResolvedValue(undefined);
    isFoldableSimulatorMock.mockReset().mockResolvedValue(false);
    sendCommandMock.mockReset().mockResolvedValue({});
    // Pre-warm the dep cache so the Android branch's `ensureDep('adb')` doesn't
    // shell out to `command -v adb` — CI Linux runners don't have adb on PATH
    // and the real probe would surface as a DependencyMissingError unrelated
    // to the dispatch behaviour under test. Lazy-imported so check-deps.ts
    // loads after the hoisted vi.mock factories have spawnMock initialised.
    const { __resetDepCacheForTests, __primeDepCacheForTests } =
      await import("../src/utils/check-deps");
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb"]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("spawns the `ios` subcommand for an iOS device", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);

    // Late import — the mocks are active at module-load time.
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const udid = "11111111-2222-3333-4444-555555555555";
    const device = iosDevice(udid);
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55555);
    const instance = await factoryPromise;

    // Contract under test:
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [binary, args, opts] = spawnMock.mock.calls[0]!;
    expect(binary).toBe("/fake/bin/simulator-server");
    expect(args).toEqual(["ios", "--id", udid]);
    // stdin must stay open — the server treats EOF on stdin as a shutdown signal.
    // We verified this hands-on; if this regresses the server silently exits
    // as soon as the tool-server pipes /dev/null.
    expect(opts?.stdio).toEqual(["pipe", "pipe", "pipe"]);

    expect(instance.api.apiUrl).toBe("http://127.0.0.1:55555");
    expect(typeof instance.api.pressKey).toBe("function");
    expect(clearAutomationEnabledOrWarnMock).toHaveBeenCalledWith(udid);

    await instance.dispose();
    expect(fakeProc.kill).toHaveBeenCalledTimes(1);
  });

  it("rejects a tvOS simulator without clearing tv-control's AutomationEnabled", async () => {
    isTvOsSimulatorMock.mockResolvedValueOnce(true);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const device = iosDevice("66666666-2222-3333-4444-555555555555");

    await expect(simulatorServerBlueprint.factory({}, device, { device })).rejects.toThrow(/tvOS/);

    expect(clearAutomationEnabledOrWarnMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("passes --device-set for an iOS device from an additional CoreSimulator set", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const radonSet = "/Users/dev/Library/Caches/com.swmansion.radon-ide/Devices/iOS";
    deviceSetForUdidMock.mockResolvedValueOnce(radonSet);

    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const udid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
    const device = iosDevice(udid);
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55556);
    const instance = await factoryPromise;

    const [, args] = spawnMock.mock.calls[0]!;
    // Same flag Radon IDE passes to this binary for its own set's devices.
    expect(args).toEqual(["ios", "--id", udid, "--device-set", radonSet]);

    await instance.dispose();
  });

  it("spawns the `android` subcommand for an Android device", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);

    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const serial = "emulator-5554";
    const device = androidDevice(serial);
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55556);
    await factoryPromise;

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]![1]).toEqual(["android", "--id", serial]);
    // No configured SDK root: the child inherits the environment untouched.
    expect(spawnMock.mock.calls[0]![2]).not.toHaveProperty("env");
  });

  it("passes a configured android.sdkRoot to the simulator-server as ANDROID_HOME", async () => {
    androidSdkRootMock.mockReturnValue("/nix/store/android-sdk");
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);

    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55561);
    await factoryPromise;

    expect(spawnMock.mock.calls[0]![2]).toMatchObject({
      env: expect.objectContaining({ ANDROID_HOME: "/nix/store/android-sdk" }),
    });
  });

  it.each([
    'Error: emulator "emulator-5570" not found among running emulators\n',
    'Error: emulator "emulator-5570" did not answer on gRPC port 8570 within 20s\n',
    "Error: Failed to find any running emulator\n",
    "Error: transport error\nCaused by:\n    0: tcp connect error: Connection refused (os error 61)\n",
    "Error: transport error\nCaused by:\n    0: tcp connect error: No connection could be made because the target machine actively refused it. (os error 10061)\n",
  ])("falls back to `android_device` on %j", async (discoveryError) => {
    const serial = "emulator-5570";
    await startAdbFallback(serial, 55570, discoveryError);

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0]![1]).toEqual(["android", "--id", serial]);
    expect(spawnMock.mock.calls[1]![1]).toEqual(["android_device", "--id", serial]);
  });

  it("does not fall back on a transport error that is not a refused connection", async () => {
    const grpcLess = makeFakeProc();
    spawnMock.mockReturnValueOnce(grpcLess);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const device = androidDevice("emulator-5590");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    const assertion = expect(factoryPromise).rejects.toThrow(/transport error/);
    setImmediate(() => {
      grpcLess.stderr.push(
        "Error: transport error\nCaused by:\n    0: tcp connect error: Connection reset by peer\n"
      );
      setTimeout(() => grpcLess.emit("exit", 1), 20);
    });
    await assertion;
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("hands out the fallback only after its first frame and then closes the stream", async () => {
    let sendFrame!: () => void;
    const frame = new Promise<void>((resolve) => (sendFrame = resolve));
    const close = vi.fn();
    openMjpegStreamMock.mockImplementationOnce(async () => ({
      latest: Buffer.alloc(0),
      waitForFirstFrame: vi.fn((_timeoutMs: number) => frame.then(() => Buffer.alloc(0))),
      close,
    }));

    let settled = false;
    const factoryPromise = startAdbFallback(
      "emulator-5580",
      55580,
      "Error: Failed to find any running emulator\n"
    ).finally(() => (settled = true));
    await vi.waitFor(() =>
      expect(openMjpegStreamMock).toHaveBeenCalledWith("http://127.0.0.1:55581")
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    sendFrame();
    await factoryPromise;
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("starts the fallback anyway when the frame stream cannot be opened", async () => {
    openMjpegStreamMock.mockImplementationOnce(() => Promise.reject(new Error("ECONNREFUSED")));

    await startAdbFallback("emulator-5584", 55584, "Error: Failed to find any running emulator\n");

    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces the fallback's own error when the `android_device` fallback fails too", async () => {
    const grpcLess = makeFakeProc();
    const fallback = makeFakeProc();
    spawnMock.mockReturnValueOnce(grpcLess).mockReturnValueOnce(fallback);

    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5572");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    setImmediate(() => {
      grpcLess.stderr.push("Error: Failed to find any running emulator\n");
      grpcLess.stderr.push(null);
      grpcLess.emit("exit", 1, null);
      setTimeout(() => {
        fallback.stderr.push("Error: screen sharing agent did not connect\n");
        fallback.stderr.push(null);
        fallback.emit("exit", 1, null);
      }, 20);
    });

    const error = (await factoryPromise.catch((e: unknown) => e)) as Error;
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(error.message).toContain("Error: screen sharing agent did not connect");
    expect(error.message).not.toContain("Failed to find any running emulator");
  });

  it("spawns the `android_device` subcommand for a physical Android device", async () => {
    // A physical phone (kind 'device') is driven by a different simulator-server
    // controller than an emulator — the screen-sharing-agent path. The blueprint
    // selects it by kind, so the rest of the tool surface stays identical.
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);

    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const serial = "HT82A0203045";
    const device: DeviceInfo = { id: serial, platform: "android", kind: "device" };
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55559);
    await factoryPromise;

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]![1]).toEqual(["android_device", "--id", serial]);
    // The binary resolves resources/android relative to cwd — must be the run dir.
    expect(spawnMock.mock.calls[0]![2]).toMatchObject({ cwd: "/fake/bin" });
  });

  it("trusts the supplied DeviceInfo and does not reclassify the id", async () => {
    // Single-source-of-truth: the blueprint must not run resolveDevice itself.
    // If a caller passes an Android device whose id happens to look like an
    // iOS UDID, the factory honors the platform on the DeviceInfo and routes
    // to the `android` subcommand — not the `ios` one a shape heuristic would
    // have picked.
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const idShapedLikeIos = "11111111-2222-3333-4444-555555555555";
    const device: DeviceInfo = { id: idShapedLikeIos, platform: "android", kind: "emulator" };
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55557);
    await factoryPromise;

    expect(spawnMock.mock.calls[0]![1]![0]).toBe("android");
  });

  it("pressKey sends the key over the acknowledged websocket, not stdin (#2030)", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55558);
    const instance = await factoryPromise;

    await instance.api.pressKey("Down", 0x29);
    await instance.api.pressKey("Up", 0x29);

    // With the longer key budget: a key that times out loses its Up (#2030).
    const { KEY_ACK_TIMEOUT_MS } = await import("../src/utils/simulator-client");
    const budget = { ackTimeoutMs: KEY_ACK_TIMEOUT_MS };
    expect(sendCommandMock.mock.calls).toEqual([
      [instance.api, { cmd: "key", code: 0x29, direction: "Down" }, budget],
      [instance.api, { cmd: "key", code: 0x29, direction: "Up" }, budget],
    ]);
    expect(fakeProc.stdin.write).not.toHaveBeenCalled();
  });

  it("pressKey rejects when the server does not acknowledge the key", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55559);
    const instance = await factoryPromise;

    sendCommandMock.mockRejectedValueOnce(new Error("no ack"));
    await expect(instance.api.pressKey("Down", 0x04)).rejects.toThrow("no ack");
  });

  it("fails a refused tap without replaying it, and the next tap gets a new server", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const live = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => live.once("listening", r));
    const received: string[] = [];
    live.on("connection", (socket) =>
      socket.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: string; type: string };
        received.push(msg.type);
        socket.send(JSON.stringify({ id: msg.id, status: "ok" }));
      })
    );
    const first = makeFakeProc();
    const second = makeFakeProc();
    spawnMock
      .mockImplementationOnce(spawnReadyAt(first, deadPort))
      .mockImplementationOnce(spawnReadyAt(second, (live.address() as AddressInfo).port));
    const actual = await vi.importActual<typeof import("../src/utils/simulator-client")>(
      "../src/utils/simulator-client"
    );
    sendCommandMock.mockImplementation(actual.sendCommand as typeof sendCommandMock);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const { gestureTapTool } = await import("../src/tools/gesture-tap");
    const registry = new Registry();
    registry.registerBlueprint(simulatorServerBlueprint);
    registry.registerTool(gestureTapTool);
    const tap = () => registry.invokeTool("gesture-tap", { udid: "emulator-5554", x: 0.5, y: 0.5 });

    await expect(tap()).rejects.toThrow("The next call connects to a new simulator-server");
    expect(spawnMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(first.kill).toHaveBeenCalled());
    await expect(tap()).resolves.toMatchObject({ tapped: true });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(received).toEqual(["Down", "Up"]);

    await registry.dispose();
    for (const client of live.clients) client.terminate();
    await new Promise<void>((r) => live.close(() => r()));
  });

  it("sends capture_on_demand while a profiler records, and nothing once disposed", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const { trackProfilingRun, isProfiling, __resetProfilingDevicesForTesting } =
      await import("../src/utils/profiling-devices");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 55558);
    const instance = await factoryPromise;

    // An older server rejects the command; the profiler must not notice.
    sendCommandMock.mockRejectedValueOnce(new Error("unknown variant"));
    const run = { profilingActive: true };
    trackProfilingRun("emulator-5554", run);
    run.profilingActive = false;
    isProfiling("emulator-5554");
    await instance.dispose();
    trackProfilingRun("emulator-5554", { profilingActive: true });

    expect(sendCommandMock.mock.calls).toEqual([
      [instance.api, { cmd: "capture_on_demand", enabled: true }],
      [instance.api, { cmd: "capture_on_demand", enabled: false }],
    ]);
    __resetProfilingDevicesForTesting();
  });

  it("rejects when the caller forgets to pass DeviceInfo via options", async () => {
    // Defensive: without a device, the factory has no way to decide ios vs
    // android (and that's intentional — the SOT now lives upstream). Surface a
    // clear actionable error instead of silently using a default.
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const stub: DeviceInfo = { id: "ignored", platform: "ios", kind: "simulator" };

    await expect(simulatorServerBlueprint.factory({}, stub)).rejects.toThrow(
      /requires a resolved DeviceInfo via options\.device/
    );
  });

  // Regression: this read the literal "simulator-server exited with code before
  // becoming ready" — no code, and the binary's own explanation went only to
  // the tool-server's log, so the failing tool call never said why.
  it("names the exit code and the binary's error when it exits before becoming ready", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    setImmediate(() => {
      fakeProc.stderr.push(
        "[2026-09-23T16:23:35Z INFO  simulator_server::media_handler::screenshot_service] Screenshot service stopped\n"
      );
      fakeProc.stderr.push("Error: Failed to connect to the emulator gRPC endpoint\n");
      // `exit` can fire before stderr drains; the reason must still make it in.
      fakeProc.emit("exit", 1, null);
      setImmediate(() => fakeProc.stderr.push(null));
    });

    const error = (await factoryPromise.catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/^simulator-server exited with code 1 before becoming ready/);
    expect(error.message).toContain("Error: Failed to connect to the emulator gRPC endpoint");
    expect(error.message).not.toContain("Screenshot service stopped");
    expect(getFailureSignal(error)).toMatchObject({
      error_code: "SIMULATOR_SERVER_READY_EXITED",
      failure_exit_code: 1,
    });
  });

  it("names the signal when simulator-server is killed before becoming ready", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    setImmediate(() => {
      fakeProc.stderr.push(null);
      fakeProc.emit("exit", null, "SIGKILL");
    });

    const error = (await factoryPromise.catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("simulator-server was killed by SIGKILL before becoming ready");
    expect(getFailureSignal(error)).toMatchObject({
      error_code: "SIMULATOR_SERVER_READY_EXITED",
      failure_signal: "SIGKILL",
    });
  });

  it("keeps the binary's error when routine shutdown lines follow it", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    setImmediate(() => {
      fakeProc.stderr.push("Error: Failed to connect to the emulator gRPC endpoint\n");
      for (let i = 0; i < 12; i++) {
        fakeProc.stderr.push(
          `[2026-09-23T16:23:35Z INFO  simulator_server::media_handler] shutdown step ${i}\n`
        );
      }
      fakeProc.stderr.push(null);
      fakeProc.emit("exit", 1, null);
    });

    const error = (await factoryPromise.catch((e: unknown) => e)) as Error;
    expect(error.message).toContain("Error: Failed to connect to the emulator gRPC endpoint");
    expect(error.message).not.toContain("shutdown step");
  });

  // Stdio can outlive `exit`, so readiness lines may still be buffered while the
  // rejection waits for stderr. A process that already exited is never ready.
  it("never resolves readiness after the process has exited", async () => {
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    setImmediate(() => {
      fakeProc.emit("exit", 1, null);
      fakeProc.stdout.push("stream_ready http://127.0.0.1:55571\n");
      fakeProc.stdout.push("api_ready http://127.0.0.1:55570\n");
      setImmediate(() => fakeProc.stderr.push(null));
    });

    const error = (await factoryPromise.catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^simulator-server exited with code 1 before becoming ready/);
  });

  it("reports the exit, not the ready timeout, when the process exits just before the deadline", async () => {
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    vi.useFakeTimers();
    try {
      const fakeProc = makeFakeProc();
      spawnMock.mockReturnValue(fakeProc);

      const device = androidDevice("emulator-5554");
      const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
      const settled = factoryPromise.catch((e: unknown) => e);

      // Exit 100 ms before the 30 s readiness deadline, with stderr still open,
      // so the deadline falls inside the wait for stderr to drain.
      await vi.advanceTimersByTimeAsync(29_900);
      fakeProc.emit("exit", 1, null);
      await vi.advanceTimersByTimeAsync(300);

      const error = (await settled) as Error;
      expect(getFailureSignal(error)).toMatchObject({
        error_code: "SIMULATOR_SERVER_READY_EXITED",
        failure_exit_code: 1,
      });
      expect(fakeProc.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the STREAM_GRACE_MS resolve when only api_ready arrives (non-streaming build)", async () => {
    // Non-streaming / older simulator-server builds never print `stream_ready`.
    // The blueprint must still resolve, after a bounded grace window, with an
    // empty streamUrl. Fake timers prove the timing deterministically instead
    // of burning ~500ms of real wall time (this is exactly the cost the other
    // tests used to pay implicitly before signalReady emitted stream_ready).
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    vi.useFakeTimers();
    try {
      const fakeProc = makeFakeProc();
      spawnMock.mockReturnValue(fakeProc);

      const device = iosDevice("99999999-8888-7777-6666-555555555555");
      const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });

      let resolved = false;
      void factoryPromise.then(() => {
        resolved = true;
      });

      // Only api_ready — no stream_ready ever arrives.
      fakeProc.stdout.push("api_ready http://127.0.0.1:60000\n");

      // Settle the readline pipeline so the blueprint arms its grace timer,
      // then confirm it is still waiting well inside the grace window.
      await vi.advanceTimersByTimeAsync(1);
      expect(resolved).toBe(false);

      // Crossing STREAM_GRACE_MS resolves it — with no stream URL.
      await vi.advanceTimersByTimeAsync(600);
      const instance = await factoryPromise;
      expect(resolved).toBe(true);
      expect(instance.api.apiUrl).toBe("http://127.0.0.1:60000");
      expect(instance.api.streamUrl).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("simulatorServerBlueprint.recoverable — self-heal a wedged sim-server", () => {
  const apiUrl = "http://127.0.0.1:58710";

  // Mirror what `fetch()` throws so the classifier walks the real cause chain:
  // a `TypeError: fetch failed` wrapping the low-level connect error.
  function fetchError(causeMessage: string, name = "TypeError"): Error {
    const cause = new Error(causeMessage);
    const err = new Error("fetch failed", { cause });
    err.name = name;
    return err;
  }

  it("recovers on ECONNREFUSED — the un-booted-simulator symptom", async () => {
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const err = toSimulatorNetworkError(
      "Screenshot",
      fetchError("connect ECONNREFUSED 127.0.0.1:58710"),
      apiUrl
    );
    expect(simulatorServerBlueprint.recoverable!(err)).toBe(true);
  });

  it("does NOT recover on a reset — the request may have taken effect", async () => {
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const err = toSimulatorNetworkError("Screenshot", fetchError("read ECONNRESET"), apiUrl);
    expect(simulatorServerBlueprint.recoverable!(err)).toBe(false);
  });

  it("does NOT recover on a timeout — a hung-but-listening server won't be fixed by respawning", async () => {
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const err = toSimulatorNetworkError(
      "Screenshot",
      fetchError("The operation was aborted", "AbortError"),
      apiUrl
    );
    expect(simulatorServerBlueprint.recoverable!(err)).toBe(false);
  });

  it("does NOT recover on an unrelated error carrying no failure signal", async () => {
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    expect(simulatorServerBlueprint.recoverable!(new Error("boom"))).toBe(false);
  });
});

describe("simulatorServerBlueprint.factory — a foldable simulator's panels", () => {
  const realFetch = globalThis.fetch;
  const fetchMock = vi.fn();
  const PANELS = [
    { screenId: 1, width: 1398, height: 2034 },
    { screenId: 3, width: 2007, height: 2853 },
  ];

  beforeEach(async () => {
    spawnMock.mockReset();
    clearAutomationEnabledOrWarnMock.mockReset().mockResolvedValue(undefined);
    isFoldableSimulatorMock.mockReset().mockResolvedValue(true);
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const { __resetDepCacheForTests, __primeDepCacheForTests } =
      await import("../src/utils/check-deps");
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb"]);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.clearAllMocks();
  });

  it("probes /api/display and keeps the panels, without reading which panel is live", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ foldable: true, panels: PANELS, hingeAngle: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const udid = "B6C52FD4-5408-402B-9369-EF7C66B98E6F";
    const device = iosDevice(udid);
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 61830);
    const instance = await factoryPromise;

    expect(fetchMock.mock.calls[0]![0]).toBe("http://127.0.0.1:61830/api/display");
    expect(instance.api.deviceId).toBe(udid);
    expect(instance.api.display).toEqual({ foldable: true, panels: PANELS, hingeAngle: null });
    // Which panel is live is every command's to resolve when it runs: the
    // probe is the one request the attach makes.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await instance.dispose();
  });

  it("leaves a foldable single-panel when its server reports no panels (an older build)", async () => {
    fetchMock.mockResolvedValueOnce(new Response("", { status: 404 }));
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = iosDevice("B6C52FD4-5408-402B-9369-EF7C66B98E6F");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 61831);
    const instance = await factoryPromise;

    expect(instance.api.display).toBeUndefined();
    await instance.dispose();
  });

  it("never probes a device whose profile is not foldable", async () => {
    isFoldableSimulatorMock.mockResolvedValue(false);
    const fakeProc = makeFakeProc();
    spawnMock.mockReturnValue(fakeProc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");

    const device = iosDevice("11111111-2222-3333-4444-555555555555");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(fakeProc, 61832);
    const instance = await factoryPromise;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(instance.api.display).toBeUndefined();
    await instance.dispose();
  });
});

describe("simulatorServerBlueprint — reaps the on-device screen-sharing agent (#1161)", () => {
  // Pins the argv: a broader pattern would also kill Android Studio's device
  // mirror, which runs the same class from the same path.
  const SERIAL = "HT82A0203045";
  const SOCKET = "screen-sharing-agent-46527";
  const PKILL = ["-s", SERIAL, "shell", `pkill -f 'screensharing[.]Main.*--socket=${SOCKET}'`];
  const UNREVERSE = ["-s", SERIAL, "reverse", "--remove", `localabstract:${SOCKET}`];

  const physicalDevice = (): DeviceInfo => ({ id: SERIAL, platform: "android", kind: "device" });
  const listed = (socket: string) =>
    `${SERIAL} localabstract:${socket} tcp:${socket.split("-").pop()}\n`;

  /** `adb reverse --list` answers in order, the last repeating; an Error fails the probe. */
  function reverseListReturns(...outputs: (string | Error)[]) {
    let call = 0;
    runAdbMock.mockImplementation(async (args: string[]) => {
      if (args[args.length - 1] !== "--list") return { stdout: "", stderr: "" };
      const answer = outputs[Math.min(call++, outputs.length - 1)]!;
      if (answer instanceof Error) throw answer;
      return { stdout: answer, stderr: "" };
    });
  }

  const reapCalls = () =>
    runAdbMock.mock.calls.map(([args]) => args).filter((a) => a[a.length - 1] !== "--list");

  /** A fake that exits on SIGTERM, as the real binary does, unless told not to. */
  function exitingProc({ exitOnKill = true } = {}) {
    const proc = makeFakeProc();
    proc.kill = vi.fn(() => {
      if (exitOnKill) setImmediate(() => proc.emit("exit", 0, null));
      return true;
    });
    return proc;
  }

  async function startPhone(proc: ReturnType<typeof makeFakeProc>) {
    spawnMock.mockReturnValue(proc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const device = physicalDevice();
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(proc, 55560);
    return factoryPromise;
  }

  async function settle() {
    const { settleAgentReaps } = await import("../src/utils/android-agent-reap");
    await settleAgentReaps(10_000);
  }

  beforeEach(async () => {
    spawnMock.mockReset();
    runAdbMock.mockReset().mockResolvedValue({ stdout: "", stderr: "" });
    const { __resetDepCacheForTests, __primeDepCacheForTests } =
      await import("../src/utils/check-deps");
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb"]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("kills only this session's agent and drops its reverse mapping, once", async () => {
    reverseListReturns("", listed(SOCKET));
    const proc = exitingProc();
    const instance = await startPhone(proc);

    await instance.dispose();
    await settle();
    expect(reapCalls()).toEqual([PKILL, UNREVERSE]);

    await instance.dispose();
    await settle();
    expect(reapCalls()).toHaveLength(2);
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  it("reaps when the process exits on its own, through a real Registry teardown", async () => {
    reverseListReturns("", listed(SOCKET));
    const proc = exitingProc();
    spawnMock.mockReturnValue(proc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const registry = new Registry();
    registry.registerBlueprint(simulatorServerBlueprint);
    const resolved = registry.resolveService(`SimulatorServer:${SERIAL}`, {
      device: physicalDevice(),
    });
    signalReady(proc, 55561);
    await resolved;

    proc.emit("exit", 137, "SIGKILL");
    await vi.waitFor(() => expect(reapCalls()).toEqual([PKILL, UNREVERSE]));
    await registry.dispose();
    await settle();
    expect(reapCalls()).toHaveLength(2);
  });

  it("still sees an exit that happens while the post-ready probe is in flight", async () => {
    // The probe is not awaited before the exit listener is attached, so the
    // registry learns about the exit and the agent is still reaped.
    let releaseProbe: (() => void) | undefined;
    let listCalls = 0;
    runAdbMock.mockImplementation(async (args: string[]) => {
      if (args[args.length - 1] !== "--list") return { stdout: "", stderr: "" };
      if (listCalls++ === 0) return { stdout: "", stderr: "" };
      await new Promise<void>((resolve) => (releaseProbe = resolve));
      return { stdout: listed(SOCKET), stderr: "" };
    });
    const proc = exitingProc();
    spawnMock.mockReturnValue(proc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const registry = new Registry();
    registry.registerBlueprint(simulatorServerBlueprint);
    const urn = `SimulatorServer:${SERIAL}`;
    const resolved = registry.resolveService(urn, { device: physicalDevice() });
    signalReady(proc, 55562);
    await resolved;

    const states: string[] = [];
    registry.events.on("serviceStateChange", (u, _from, to) => {
      if (u === urn) states.push(String(to));
    });
    proc.emit("exit", 7, null);
    await vi.waitFor(() => expect(states.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(releaseProbe).toBeDefined());
    releaseProbe!();
    await vi.waitFor(() => expect(reapCalls()).toEqual([PKILL, UNREVERSE]));
  });

  it("hands out a phone only after its first frame", async () => {
    let sendFrame!: () => void;
    const frame = new Promise<void>((resolve) => (sendFrame = resolve));
    const stream = {
      latest: null as Buffer | null,
      waitForFirstFrame: vi.fn((_timeoutMs: number) => frame.then(() => Buffer.alloc(0))),
      close: vi.fn(),
    };
    openMjpegStreamMock.mockImplementationOnce(async () => stream);

    let settled = false;
    const started = startPhone(exitingProc()).finally(() => (settled = true));
    await vi.waitFor(() => expect(stream.waitForFirstFrame).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);

    stream.latest = Buffer.alloc(1);
    sendFrame();
    expect((await started).api.isFirstFrameMissing?.()).toBe(false);
    expect(stream.close).toHaveBeenCalled();
  });

  it("starts a phone that sends no frame in time, and notices a late one", async () => {
    const stream = {
      latest: null as Buffer | null,
      waitForFirstFrame: vi.fn(async (_timeoutMs: number): Promise<Buffer<ArrayBuffer>> => {
        throw new Error("No frame arrived");
      }),
      close: vi.fn(),
    };
    openMjpegStreamMock.mockImplementationOnce(async () => stream);

    const { api } = await startPhone(exitingProc());
    expect(api.isFirstFrameMissing?.()).toBe(true);
    expect(stream.close).not.toHaveBeenCalled();

    stream.latest = Buffer.alloc(1);
    expect(api.isFirstFrameMissing?.()).toBe(false);
    expect(stream.close).toHaveBeenCalled();
  });

  it("fails the start and reaps the agent when the process exits before the first frame", async () => {
    reverseListReturns("", listed(SOCKET));
    const proc = exitingProc();
    openMjpegStreamMock.mockImplementationOnce(async () => ({
      latest: null,
      waitForFirstFrame: vi.fn(async (_timeoutMs: number): Promise<Buffer<ArrayBuffer>> => {
        proc.emit("exit", 7, null);
        throw new Error("the stream dropped");
      }),
      close: vi.fn(),
    }));

    await expect(startPhone(proc)).rejects.toThrow("exited with code 7");
    await settle();
    expect(reapCalls()).toEqual([PKILL, UNREVERSE]);
  });

  it("does not hold dispose on a phone that stopped answering", async () => {
    reverseListReturns("", listed(SOCKET));
    const instance = await startPhone(exitingProc());
    const hung: (() => void)[] = [];
    runAdbMock.mockImplementation(
      () => new Promise((resolve) => hung.push(() => resolve({ stdout: "", stderr: "" })))
    );

    // Resolves at once: the services after this one still get their SIGTERM.
    await expect(instance.dispose()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(hung).toHaveLength(2));
    hung.forEach((release) => release());
    await settle();
  });

  it("touches no adb for an emulator", async () => {
    const proc = exitingProc();
    spawnMock.mockReturnValue(proc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const device = androidDevice("emulator-5554");
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    signalReady(proc, 55563);
    await (await factoryPromise).dispose();
    await settle();
    expect(runAdbMock).not.toHaveBeenCalled();
  });

  it("reaps nothing when the spawn fails before ready, even if a new socket appeared", async () => {
    // With no live binary to own it, the new entry may be an Android Studio
    // mirror that started in the same window.
    reverseListReturns("", listed(SOCKET));
    const proc = makeFakeProc();
    spawnMock.mockReturnValue(proc);
    const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
    const device = physicalDevice();
    const factoryPromise = simulatorServerBlueprint.factory({}, device, { device });
    setImmediate(() => proc.emit("exit", 1, null));
    await expect(factoryPromise).rejects.toThrow();
    await settle();
    expect(runAdbMock.mock.calls).toHaveLength(1);
    expect(reapCalls()).toEqual([]);
  });

  it("kills nothing when the diff is empty, ambiguous, or the baseline probe failed", async () => {
    const foreign = listed("screen-sharing-agent-41111");
    const offline = new Error("adb: error: device offline");
    const cases: [string | Error, string][] = [
      ["", ""],
      [foreign, foreign + listed(SOCKET) + listed("screen-sharing-agent-42222")],
      [offline, foreign],
    ];
    for (const [before, after] of cases) {
      spawnMock.mockReset();
      runAdbMock.mockReset();
      reverseListReturns(before, after);
      const instance = await startPhone(exitingProc());
      await instance.dispose();
      await settle();
      expect(reapCalls()).toEqual([]);
    }
  });

  it("lets the binary exit first, and reaps anyway when it does not within the grace", async () => {
    reverseListReturns("", listed(SOCKET));
    const proc = exitingProc({ exitOnKill: false });
    const instance = await startPhone(proc);

    vi.useFakeTimers();
    await instance.dispose();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reapCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    vi.useRealTimers();
    await settle();
    expect(reapCalls()).toEqual([PKILL, UNREVERSE]);
  });

  it("logs only an agent it really stopped, not one that was already gone", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const lines = () => stderr.mock.calls.map(([l]) => String(l)).join("");
    try {
      reverseListReturns("", listed(SOCKET));
      const instance = await startPhone(exitingProc());
      runAdbMock.mockRejectedValue(
        new FailureError("adb exited 1", {
          error_code: FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
          failure_stage: "android_adb_command",
          failure_area: "tool_server",
          error_kind: "subprocess",
          failure_exit_code: 1,
        })
      );
      await instance.dispose();
      await settle();
      expect(lines()).not.toMatch(/screen-sharing agent/);

      spawnMock.mockReset();
      runAdbMock.mockReset();
      reverseListReturns("", listed(SOCKET));
      const second = await startPhone(exitingProc());
      await second.dispose();
      await settle();
      expect(lines()).toMatch(/stopped a leftover screen-sharing agent on HT82A0203045/);
    } finally {
      stderr.mockRestore();
    }
  });
});
