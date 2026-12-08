import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

class FakeChild extends EventEmitter {
  pid = 9000;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill = vi.fn();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
}

// Pop a fresh state holder before each test — vi.mock is hoisted, so any
// references made via vi.hoisted survive the hoist.
const captureState = vi.hoisted(() => ({
  lastSpawn: null as { args: string[]; options: unknown; child: unknown } | null,
}));

vi.mock("child_process", () => ({
  spawn: (_path: string, args: string[], options: unknown) => {
    // Use eval to lazy-construct so the FakeChild reference isn't hoisted.

    const Mod = require("events");
    const child: FakeChild = new (class extends (Mod.EventEmitter as typeof EventEmitter) {
      pid = 9000;
      stdout = new Mod.EventEmitter();
      stderr = new Mod.EventEmitter();
      killed = false;
      kill = vi.fn();
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
    })() as unknown as FakeChild;
    captureState.lastSpawn = { args, options, child };
    return child;
  },

  /**
   * `promisify(execFile)`d at module load by utils/adb, which the mock below
   * pulls in for real. Never called from here.
   */
  execFile: (
    _file: string,
    _args: string[],
    _options: unknown,
    callback: (err: Error | null, result: { stdout: string; stderr: string }) => void
  ) => {
    callback(null, { stderr: "", stdout: "" });
  },
}));
const lastSpawnRef = () =>
  captureState.lastSpawn as {
    args: string[];
    options: { stdio: unknown[] };
    child: FakeChild;
  } | null;
vi.mock("../../src/utils/android-binary", () => ({
  resolveAndroidBinary: vi.fn(async () => "/fake/adb"),
}));

/**
 * Stub only the two runners that would reach a real device. Everything else
 * (notably the argv substitution the capture applies before spawning) stays
 * real, so a listing mock here can't quietly replace it with a no-op.
 */
vi.mock("../../src/utils/adb", async () => ({
  ...(await vi.importActual<typeof import("../../src/utils/adb")>("../../src/utils/adb")),
  runAdb: vi.fn(async () => ({ stdout: "", stderr: "" })),
  adbShell: vi.fn(async () => ""),
}));

import { readFileSync } from "fs";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { runAdb, adbShell } from "../../src/utils/adb";
import {
  startPerfetto,
  stopPerfetto,
  buildTraceConfig,
  traceConfigForApiLevel,
} from "../../src/utils/android-profiler/capture";

const runAdbMock = vi.mocked(runAdb);
const adbShellMock = vi.mocked(adbShell);

// Poll on a wall-clock deadline rather than a fixed tick budget: startPerfetto
// does real async work (resolveAndroidBinary + buildTraceConfig's fs.readFile)
// before it calls spawn. A fixed setImmediate count can elapse before that I/O
// lands on a loaded/cold-cache CI box, leaving lastSpawn null and the test
// dereferencing it (TypeError reading 'child') or hanging to the 5s timeout. A
// timed poll waits for the actual spawn regardless of host speed.
async function waitForSpawn(): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!lastSpawnRef() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  if (!lastSpawnRef()) {
    throw new Error("waitForSpawn: spawn was never called within 4s");
  }
}

describe("buildTraceConfig", () => {
  it("substitutes both target placeholders", async () => {
    const tpl =
      'target_cmdline: "TARGET_CMDLINE_PLACEHOLDER"\natrace_apps: "TARGET_PACKAGE_PLACEHOLDER"';
    const out = await buildTraceConfig("com.example.app", tpl);
    expect(out).toContain('target_cmdline: "com.example.app"');
    expect(out).toContain('atrace_apps: "com.example.app"');
  });

  it("replaces all occurrences (replaceAll, not just the first)", async () => {
    const tpl = "TARGET_PACKAGE_PLACEHOLDER TARGET_PACKAGE_PLACEHOLDER";
    const out = await buildTraceConfig("pkg.a", tpl);
    expect(out).toBe("pkg.a pkg.a");
  });
});

/** The `adb push` calls, with the host file's content read while it still exists. */
function recordPushes(): { args: string[]; content: string }[] {
  const pushes: { args: string[]; content: string }[] = [];
  runAdbMock.mockImplementation(async (args: string[]) => {
    if (args.includes("push")) {
      pushes.push({ args, content: readFileSync(args[args.indexOf("push") + 1], "utf8") });
    }
    return { stdout: "", stderr: "" };
  });
  return pushes;
}

const CONFIG_PATH = /^\/data\/local\/tmp\/argent-20260101-000000-[0-9a-f]{8}\.pbtxt$/;
function mockApiLevel(apiLevel: string): void {
  adbShellMock.mockImplementation(async (_serial: string, command: string) =>
    command === "getprop ro.build.version.sdk" ? `${apiLevel}\n` : ""
  );
}

function start(): ReturnType<typeof startPerfetto> {
  return startPerfetto({
    serial: "emulator-5554",
    appPackage: "com.example.app",
    timestamp: "20260101-000000",
  });
}

describe("traceConfigForApiLevel", () => {
  it("keeps the real template whole on Android 13", async () => {
    const full = await buildTraceConfig("com.example.app");
    expect(traceConfigForApiLevel(full, 33)).toBe(full);
  });

  it("removes only the timestamp_clock line on Android 12 and 12L", async () => {
    const full = await buildTraceConfig("com.example.app");
    for (const apiLevel of [31, 32]) {
      const out = traceConfigForApiLevel(full, apiLevel);
      expect(out).not.toMatch(/^\s*timestamp_clock:/m);
      expect(out.split("\n")).toHaveLength(full.split("\n").length - 1);
      expect(out).toContain("callstack_sampling");
    }
  });

  it("removes the CPU sampling section of the real template, and nothing else, on Android 10 and 11", async () => {
    const full = await buildTraceConfig("com.example.app");
    expect(full).toContain("linux.perf");
    for (const apiLevel of [29, 30]) {
      const out = traceConfigForApiLevel(full, apiLevel);
      expect(out).not.toContain("linux.perf");
      expect(out).not.toContain("callstack_sampling");
      expect(out).toContain("linux.ftrace");
      expect(out).toContain("android.surfaceflinger.frametimeline");
      expect(out).toContain("buffers:");
      expect(out.split("{").length).toBe(out.split("}").length);
    }
  });
});

describe("startPerfetto", () => {
  beforeEach(() => {
    captureState.lastSpawn = null;
    runAdbMock.mockReset();
    runAdbMock.mockResolvedValue({ stdout: "", stderr: "" });
    adbShellMock.mockReset();
    mockApiLevel("33");
  });

  it("pushes the config and pipes it into perfetto on the device", async () => {
    const pushes = recordPushes();
    const promise = start();
    await waitForSpawn();
    lastSpawnRef()!.child.stdout.emit("data", Buffer.from("12345\n"));
    const result = await promise;

    expect(result.pid).toBe(12345);
    expect(result.apiLevel).toBe(33);
    expect(result.warning).toBeUndefined();
    expect(pushes).toHaveLength(1);
    const pushArgs = pushes[0].args;
    expect(pushArgs.slice(0, 3)).toEqual(["-s", "emulator-5554", "push"]);
    const onDeviceConfigPath = pushArgs[4];
    expect(onDeviceConfigPath).toMatch(CONFIG_PATH);
    expect(pushes[0].content).toContain("timestamp_clock");
    expect(pushes[0].content).toContain("com.example.app");

    const args = lastSpawnRef()!.args;
    expect(args.slice(-2)[0]).toBe("shell");
    const command = args[args.length - 1];
    expect(command).toContain(`cat ${onDeviceConfigPath} | perfetto --txt -c - --background-wait`);
    expect(command).toMatch(/-o \/data\/misc\/perfetto-traces\/argent-.*\.pftrace$/);
    // adb gets no stdin: without shell_v2 it cannot pass on the end of input,
    // and perfetto would wait for more config forever.
    expect(lastSpawnRef()!.options.stdio[0]).toBe("ignore");
    // The pushed config is removed once perfetto has read it.
    expect(adbShellMock).toHaveBeenCalledWith(
      "emulator-5554",
      `rm -f ${onDeviceConfigPath}`,
      expect.anything()
    );
  });

  it("on Android 12L uses --background, checks perfetto stayed up, and keeps CPU sampling", async () => {
    mockApiLevel("32");
    const pushes = recordPushes();
    const promise = start();
    await waitForSpawn();
    lastSpawnRef()!.child.stdout.emit("data", Buffer.from("12345\n"));
    const result = await promise;

    expect(result.warning).toBeUndefined();
    expect(lastSpawnRef()!.args.at(-1)!).toContain("perfetto --txt -c - --background -o ");
    expect(pushes[0].content).toContain("callstack_sampling");
    expect(pushes[0].content).not.toMatch(/^\s*timestamp_clock:/m);
    expect(adbShellMock).toHaveBeenCalledWith(
      "emulator-5554",
      expect.stringContaining("/proc/12345"),
      expect.anything()
    );
  });

  it("on Android 11 records without CPU sampling and warns about the missing data", async () => {
    mockApiLevel("30");
    const pushes = recordPushes();
    const promise = start();
    await waitForSpawn();
    lastSpawnRef()!.child.stdout.emit("data", Buffer.from("12345\n"));
    const result = await promise;

    expect(pushes).toHaveLength(1);
    expect(pushes[0].content).not.toContain("linux.perf");
    expect(lastSpawnRef()!.args.at(-1)!).toContain("--background -o ");
    expect(result.warning).toMatch(/no CPU hotspots and no UI hangs/);
    expect(result.warning).not.toMatch(/stays on the device/);
  });

  it("on Android 10 also warns that the trace stays on the device", async () => {
    mockApiLevel("29");
    const promise = start();
    await waitForSpawn();
    lastSpawnRef()!.child.stdout.emit("data", Buffer.from("12345\n"));
    const result = await promise;

    expect(result.warning).toMatch(/no CPU hotspots and no UI hangs/);
    expect(result.warning).toContain(
      "stays on the device at /data/misc/perfetto-traces/argent-20260101-000000.pftrace"
    );
  });

  it("reports a backgrounded perfetto that died right after printing its PID", async () => {
    adbShellMock.mockImplementation(async (_serial: string, command: string) => {
      if (command === "getprop ro.build.version.sdk") return "30\n";
      return command.includes("/proc/") ? "gone\n" : "";
    });
    const promise = start();
    await waitForSpawn();
    lastSpawnRef()!.child.stdout.emit("data", Buffer.from("12345\n"));
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/persist\.traced\.enable/);
    expect(err.message).not.toMatch(/adb/);
  });

  it("stops an on-device perfetto when the start fails", async () => {
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    lastSpawnRef()!.child.emit("exit", 1, null);
    await expect(promise).rejects.toThrow(/perfetto exited/);
    expect(adbShellMock).toHaveBeenCalledWith(
      "emulator-5554",
      "pkill -f '[a]rgent-20260101-000000.pftrace'",
      expect.anything()
    );
  });

  it("refuses Android 9, before pushing anything", async () => {
    mockApiLevel("28");
    const err = await start().catch((e: unknown) => e);
    expect((err as Error).message).toContain("needs Android 10 (API level 29) or newer");
    expect((err as Error).message).toContain("API level 28");
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.NATIVE_PROFILER_PERFETTO_UNSUPPORTED
    );
    expect(runAdbMock).not.toHaveBeenCalled();
    expect(lastSpawnRef()).toBeNull();
  });

  it("fails when the API level cannot be read, before pushing anything", async () => {
    mockApiLevel("");
    await expect(start()).rejects.toThrow(/Could not read the Android API level/);
    expect(runAdbMock).not.toHaveBeenCalled();
  });

  it("removes the pushed config when perfetto fails to start", async () => {
    const pushes = recordPushes();
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    lastSpawnRef()!.child.emit("exit", 1, null);
    await expect(promise).rejects.toThrow(/perfetto exited/);
    expect(adbShellMock).toHaveBeenCalledWith(
      "emulator-5554",
      `rm -f ${pushes[0].args[4]}`,
      expect.anything()
    );
  });

  it("fails clearly when the push fails, without starting perfetto", async () => {
    runAdbMock.mockRejectedValue(new Error("remote couldn't create file: Permission denied"));
    await expect(
      startPerfetto({
        serial: "emulator-5554",
        appPackage: "com.example.app",
        timestamp: "20260101-000000",
      })
    ).rejects.toThrow(/Failed to push the perfetto config.*Permission denied/);
    expect(lastSpawnRef()).toBeNull();
  });

  it("tolerates warning text preceding the PID — parses the last non-empty stdout line", async () => {
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    lastSpawnRef()!.child.stdout.emit(
      "data",
      Buffer.from("[warning] something benign happened\n67890\n")
    );
    const result = await promise;
    expect(result.pid).toBe(67890);
  });

  it("rejects when perfetto exits without printing a PID", async () => {
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    lastSpawnRef()!.child.stderr.emit("data", Buffer.from("ERROR: target_cmdline not found\n"));
    lastSpawnRef()!.child.emit("exit", 1, null);
    await expect(promise).rejects.toThrow(/perfetto exited|did not return a PID/);
  });

  // stability_analysis.md #4 — a chunk split mid-number must NOT resolve a
  // truncated PID, or stop signals the wrong process and the daemon orphans.
  it("does not resolve a partial PID when a chunk ends mid-number", async () => {
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    const child = lastSpawnRef()!.child;
    // First chunk ends mid-number, no trailing newline — must be ignored.
    child.stdout.emit("data", Buffer.from("123"));
    // Second chunk completes the line.
    child.stdout.emit("data", Buffer.from("45\n"));
    const result = await promise;
    expect(result.pid).toBe(12345);
  });

  it("parses a trailing PID with no newline once the process exits", async () => {
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    const child = lastSpawnRef()!.child;
    child.stdout.emit("data", Buffer.from("4242"));
    child.emit("exit", 0, null);
    const result = await promise;
    expect(result.pid).toBe(4242);
  });

  // stability_analysis.md #1 — a spawn/exec 'error' with no listener throws as
  // an uncaught exception; it must reject the start promise instead.
  it("rejects (does not throw uncaught) when the child emits 'error'", async () => {
    const promise = startPerfetto({
      serial: "emulator-5554",
      appPackage: "com.example.app",
      timestamp: "20260101-000000",
    });
    await waitForSpawn();
    lastSpawnRef()!.child.emit("error", new Error("spawn EACCES"));
    await expect(promise).rejects.toThrow(/Failed to launch adb for perfetto.*EACCES/);
  });
});

describe("stopPerfetto", () => {
  beforeEach(() => {
    runAdbMock.mockReset();
    runAdbMock.mockResolvedValue({ stdout: "", stderr: "" });
    adbShellMock.mockReset();
  });

  function mockDevice(rmOutput: string): void {
    let probes = 0;
    adbShellMock.mockImplementation(async (_serial: string, command: string) => {
      if (command.includes("/proc/")) return probes++ === 0 ? "alive\n" : "gone\n";
      return command.startsWith("rm -f") ? rmOutput : "";
    });
  }

  const opts = {
    serial: "emulator-5554",
    pid: 12345,
    onDeviceTracePath: "/data/misc/perfetto-traces/argent-20260101-000000.pftrace",
    hostTracePath: "/tmp/native-profiler-20260101-000000.pftrace",
  };

  it("warns when the trace could not be deleted from the device", async () => {
    mockDevice("kept\n");
    const result = await stopPerfetto(opts);
    expect(result.warning).toBe(
      "adb could not delete the trace on the device, so it stays at " +
        "/data/misc/perfetto-traces/argent-20260101-000000.pftrace."
    );
  });

  it("does not warn when the trace was deleted", async () => {
    mockDevice("");
    const result = await stopPerfetto(opts);
    expect(result.warning).toBeUndefined();
  });
});
