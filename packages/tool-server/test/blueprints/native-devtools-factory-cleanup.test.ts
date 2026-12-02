import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";

const execFileMock = vi.fn();

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (
      cmd: string,
      args: readonly string[],
      opts: unknown,
      cb?: (err: Error | null, out: { stdout: string; stderr: string }) => void
    ) => {
      const callback = typeof opts === "function" ? opts : cb!;
      const result = execFileMock(cmd, args);
      if (result instanceof Error) {
        const e = result as Error & { stderr?: string; stdout?: string };
        callback(e, { stdout: e.stdout ?? "", stderr: e.stderr ?? "" });
      } else {
        callback(null, result ?? { stdout: "", stderr: "" });
      }
    },
  };
});

// Stub the dylib resolver so the test runs on CI runners where the signed
// native binaries are not downloaded. The path value is never read — ensureEnv
// only feeds it to the (mocked) simctl spawn invocation.
vi.mock("@argent/native-devtools-ios", async () => {
  const actual = await vi.importActual<typeof import("@argent/native-devtools-ios")>(
    "@argent/native-devtools-ios"
  );
  return {
    ...actual,
    bootstrapDylibPath: () => "/tmp/fake-bootstrap.dylib",
  };
});

// These tests exercise the iOS factory's failure tolerance, not tvOS routing.
// ensureEnv probes isTvOsSimulator() (an `xcrun simctl list`) before injecting;
// the execFileMock below intercepts only getenv/setenv, so stub the probe to
// false to keep that lookup from hanging on the mock's catch-all branch.
vi.mock("../../src/utils/ios-devices", async () => {
  const actual = await vi.importActual<typeof import("../../src/utils/ios-devices")>(
    "../../src/utils/ios-devices"
  );
  return {
    ...actual,
    isTvOsSimulator: vi.fn(async () => false),
  };
});

import type { DeviceInfo } from "@argent/registry";
import {
  getNativeDevtoolsSocketPath,
  MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS,
  NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS,
  nativeDevtoolsBlueprint,
} from "../../src/blueprints/native-devtools";
import { audioDir } from "../../src/utils/ios-host";
import { processScopedUdid } from "../helpers/process-scoped-udid";

const UDID = processScopedUdid("-1111-1111-1111-111111111111");
// Arming creates the simulator's audio control directory in /tmp: remove what this file's fake simulator left.
afterAll(() => fs.rmSync(audioDir(UDID), { recursive: true, force: true }));
const device: DeviceInfo = { id: UDID, platform: "ios", kind: "simulator" };
const SOCKET_PATH = getNativeDevtoolsSocketPath(UDID);

beforeEach(() => {
  execFileMock.mockReset();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  try {
    fs.unlinkSync(SOCKET_PATH);
  } catch {
    /* expected when dispose already unlinked */
  }
  vi.restoreAllMocks();
});

describe("nativeDevtoolsBlueprint factory — failure tolerance", () => {
  it("tolerates ensureEnv failure and records it on the api", async () => {
    execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
      if (cmd !== "xcrun") return { stdout: "", stderr: "" };
      if (args.includes("getenv")) return { stdout: "", stderr: "" };
      return new Error("simctl spawn failed: CoreSimulatorService unreachable");
    });

    const instance = await nativeDevtoolsBlueprint.factory({}, device, { device });

    const failure = instance.api.getInitFailure();
    expect(failure).not.toBeNull();
    expect(failure?.attempts).toBe(1);
    expect(failure?.givenUp).toBe(false);
    expect(failure?.lastError).toContain("simctl spawn failed");

    for (let i = 2; i <= MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS; i++) {
      await expect(instance.api.ensureEnvReady()).rejects.toThrow(/simctl spawn failed/);
      expect(instance.api.getInitFailure()?.attempts).toBe(i);
    }
    expect(instance.api.getInitFailure()?.givenUp).toBe(true);

    // Past the cap ensureEnvReady is a silent no-op.
    const callCountBefore = execFileMock.mock.calls.length;
    await expect(instance.api.ensureEnvReady()).resolves.toBeUndefined();
    expect(execFileMock.mock.calls.length).toBe(callCountBefore);

    await instance.dispose();
    expect(fs.existsSync(SOCKET_PATH)).toBe(false);
  });

  it("retries in the background once the cooldown ends, without making the caller wait", async () => {
    execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
      if (cmd !== "xcrun") return { stdout: "", stderr: "" };
      if (args.includes("getenv")) return { stdout: "", stderr: "" };
      return new Error("simctl spawn failed: Invalid device state");
    });
    const instance = await nativeDevtoolsBlueprint.factory({}, device, { device });
    for (let i = 2; i <= MAX_NATIVE_DEVTOOLS_INIT_ATTEMPTS; i++) {
      await instance.api.ensureEnvReady().catch(() => {});
    }
    expect(instance.api.getInitFailure()?.givenUp).toBe(true);

    // The monotonic clock: a change of the host clock must not move the cooldown.
    const start = performance.now();
    const now = vi.spyOn(performance, "now").mockReturnValue(start);
    try {
      const callsDuringCooldown = execFileMock.mock.calls.length;
      await instance.api.ensureEnvReady();
      await instance.api.reverifyEnv();
      expect(execFileMock.mock.calls.length).toBe(callsDuringCooldown);

      /**
       * The cause is fixed, but simctl is slow: the setenvs hang until released.
       * One attempt writes several variables at once and the endpoint exactly
       * once, so endpoint writes count attempts.
       */
      let attempts = 0;
      let released = false;
      const hanging: Array<() => void> = [];
      const release = () => {
        released = true;
        for (const resolve of hanging) resolve();
      };
      execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
        if (cmd !== "xcrun" || !args.includes("setenv")) return { stdout: "", stderr: "" };
        if (args.includes("NATIVE_DEVTOOLS_IOS_CDP_SOCKET")) attempts++;
        if (released) return { stdout: "", stderr: "" };
        return new Promise<{ stdout: string; stderr: string }>((resolve) => {
          hanging.push(() => resolve({ stdout: "", stderr: "" }));
        });
      });
      now.mockReturnValue(start + NATIVE_DEVTOOLS_INIT_RETRY_COOLDOWN_MS + 1);

      // The call answers at once from the failure on record, and the retry runs behind it.
      await expect(instance.api.ensureEnvReady()).resolves.toBeUndefined();
      expect(instance.api.getInitFailure()?.givenUp).toBe(true);
      await new Promise<void>((r) => setImmediate(r));
      expect(attempts).toBe(1);

      // retryEnvNow joins the attempt in flight rather than starting another.
      const joined = instance.api.retryEnvNow();
      release();
      await joined;
      expect(attempts).toBe(1);
      expect(instance.api.getInitFailure()).toBeNull();
      expect(instance.api.isEnvSetup()).toBe(true);
    } finally {
      now.mockRestore();
      await instance.dispose();
    }
  });

  it("collapses overlapping ensureEnvReady calls onto a single in-flight attempt", async () => {
    // Phase 1: fast failure so the factory completes and the api is available.
    execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
      if (cmd !== "xcrun") return { stdout: "", stderr: "" };
      if (args.includes("getenv")) return { stdout: "", stderr: "" };
      return new Error("simctl spawn failed: factory-init phase");
    });
    const instance = await nativeDevtoolsBlueprint.factory({}, device, { device });
    expect(instance.api.getInitFailure()?.attempts).toBe(1);

    // Phase 2: every spawn but getenv hangs until we reject it, which models
    // the simctl-hang case the in-flight guard exists to handle.
    const hanging: Array<(err: Error) => void> = [];
    execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
      if (cmd !== "xcrun") return { stdout: "", stderr: "" };
      if (args.includes("getenv")) return { stdout: "", stderr: "" };
      return new Promise<{ stdout: string; stderr: string }>((_resolve, reject) => {
        hanging.push(reject);
      });
    });

    const p1 = instance.api.ensureEnvReady();
    await new Promise<void>((r) => setImmediate(r));
    const oneAttempt = hanging.length;
    expect(oneAttempt).toBeGreaterThan(0);

    const p2 = instance.api.ensureEnvReady();
    const p3 = instance.api.ensureEnvReady();
    await new Promise<void>((r) => setImmediate(r));
    expect(hanging.length).toBe(oneAttempt);

    for (const reject of hanging) reject(new Error("simctl spawn failed: hang-mode timeout"));
    const settled = await Promise.allSettled([p1, p2, p3]);
    expect(settled.every((r) => r.status === "rejected")).toBe(true);

    expect(instance.api.getInitFailure()?.attempts).toBe(2);
    expect(hanging.length).toBe(oneAttempt);

    await instance.dispose();
  });

  /**
   * The watcher withdraws when a provider turns out to own the simulator, which
   * can land while an `ensureEnv` started before the claim is still writing
   * `DYLD_INSERT_LIBRARIES` and the endpoint variable. Undoing first and having
   * that write land second re-arms the simulator we just handed over and the
   * write's success path latches `envSetup`, so nothing afterwards would even
   * report it as armed.
   */
  it("waits out an in-flight ensureEnv before withdrawing, and does not re-arm after", async () => {
    /** Phase 1: fast failure, so the factory finishes with nothing armed. */
    execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
      if (cmd !== "xcrun") return { stdout: "", stderr: "" };
      if (args.includes("getenv")) return { stdout: "", stderr: "" };
      return new Error("simctl spawn failed: factory-init phase");
    });
    const instance = await nativeDevtoolsBlueprint.factory({}, device, { device });

    /**
     * Phase 2: the arming pass that is still in flight when the claim lands.
     * Its first setenv hangs until the test releases it.
     */
    const verbs: string[] = [];
    let releaseSetenv: (() => void) | null = null;

    execFileMock.mockImplementation((cmd: string, args: readonly string[]) => {
      if (cmd !== "xcrun") return { stdout: "", stderr: "" };

      const verb = args.find((a) => a === "getenv" || a === "setenv" || a === "unsetenv");
      if (verb !== undefined) verbs.push(verb);
      if (verb === "getenv") return { stdout: "", stderr: "" };

      if (verb === "setenv" && releaseSetenv === null) {
        return new Promise<{ stdout: string; stderr: string }>((resolve) => {
          releaseSetenv = () => resolve({ stdout: "", stderr: "" });
        });
      }

      return { stdout: "", stderr: "" };
    });

    const arming = instance.api.ensureEnvReady();
    await new Promise<void>((r) => setImmediate(r));
    expect(releaseSetenv).not.toBeNull();

    let withdrawn = false;
    const withdrawal = instance.api.withdrawEnv().then(() => {
      withdrawn = true;
    });

    await new Promise<void>((r) => setImmediate(r));

    /**
     * Nothing has come off the device yet. The withdrawal is behind the write
     * it exists to undo.
     */
    expect(withdrawn).toBe(false);
    expect(verbs).not.toContain("unsetenv");

    releaseSetenv!();
    await arming;
    await withdrawal;

    expect(verbs).toContain("unsetenv");
    /**
     * The arming pass succeeded and latched `envSetup`. The withdrawal ran
     * after it, so the latch has to read false.
     */
    expect(instance.api.isEnvSetup()).toBe(false);

    /** And the service stays retired: neither entry point may put it back. */
    const settled = verbs.length;
    await instance.api.ensureEnvReady();
    await instance.api.reverifyEnv();
    expect(verbs.length).toBe(settled);

    await instance.dispose();
  });
});
