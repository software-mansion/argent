import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { promises as fs, linkSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { getFailureSignal, FAILURE_CODES, Registry, TypedEventEmitter } from "@argent/registry";

vi.mock("../src/utils/macos-apps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/macos-apps")>();
  return {
    ...actual,
    getTrackedMacosApp: vi.fn(),
    issueSandboxExtension: vi.fn(),
    joinVideos: vi.fn(),
  };
});

import {
  screenRecordingSessionBlueprint,
  screenRecordingSessionRef,
  type ScreenRecordingSessionApi,
} from "../src/blueprints/screen-recording-session";
import { MACOS_APP_NAMESPACE, type MacosAppApi } from "../src/blueprints/macos-app";
import { startMacosCapture, stopMacosCapture } from "../src/tools/screen-recording/capture-macos";
import { createScreenRecordingStartTool } from "../src/tools/screen-recording/screen-recording-start";
import { recordingOutputPath } from "../src/tools/screen-recording/session-guards";
import { WATERMARK_PNG_BASE64 } from "../src/tools/screen-recording/watermark-asset";
import {
  getTrackedMacosApp,
  issueSandboxExtension,
  joinVideos,
  macosFailure,
} from "../src/utils/macos-apps";
import { resolveDevice } from "../src/utils/device-info";
import {
  __resetActiveScreenRecordingsForTesting,
  getActiveScreenRecordings,
} from "../src/utils/screen-recording-reminder";
import { __resetReapedSessionsForTesting } from "../src/utils/reaped-sessions";
import { redirectTmpdir } from "./helpers/tmpdir-env";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import {
  MAC_ID,
  MAC_PID,
  MAC_URN,
  errorOf,
  fakeMacosApp,
  macosToolRegistry,
} from "./helpers/macos-input-fake";

const flag = useMacosAppsFlag();
const mockTracked = vi.mocked(getTrackedMacosApp);
const mockIssue = vi.mocked(issueSandboxExtension);
const mockJoin = vi.mocked(joinVideos);

/** The record of the app process the fake connection reaches. */
const TRACKED = { pid: MAC_PID, sandboxed: false } as never;

/** Where the app is told to write the video of a recording whose output is `outputFile`. */
const appFileOf = (outputFile: string) => outputFile.replace(/\.mp4$/, ".from-app.mp4");

const STOP_REPLY = {
  durationMs: 4200,
  wallClockMs: 9800,
  trimmedMs: 5600,
  timedOut: false,
  warnings: [],
};

/**
 * A fake library whose stop writes `bytes` to the path its start was given,
 * as the app does.
 */
function recordingApp(
  stopReply: Record<string, unknown> = STOP_REPLY,
  bytes: string | Buffer = "mp4 bytes",
  extra: Parameters<typeof fakeMacosApp>[0] = {}
) {
  let outputPath = "";
  return fakeMacosApp({
    "ScreenRecording.start": (params) => {
      outputPath = params.outputPath as string;
      return { width: 1600, height: 1000 };
    },
    "ScreenRecording.stop": () => {
      writeFileSync(outputPath, bytes);
      return stopReply;
    },
    ...extra,
  });
}

async function makeSession() {
  const device = resolveDevice(MAC_ID);
  const instance = await screenRecordingSessionBlueprint.factory({}, device, {
    device,
  } as never);
  return { api: instance.api as ScreenRecordingSessionApi, dispose: instance.dispose };
}

const START = { timeLimitSeconds: 60, watermark: true, trimStatic: true, showTouches: true };

/**
 * Has each write to a file opened with "wx", which is how the video is copied
 * out, write only `take(length, n)` of its `length` bytes (n counts the
 * writes), or fail when `take` returns an error.
 */
function limitOutputWrites(take: (length: number, n: number) => number | Error) {
  const open = fs.open.bind(fs);
  let writes = 0;
  const spy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (flags !== "wx") return handle;
    const write = handle.write.bind(handle) as (
      buffer: Buffer,
      offset: number,
      length: number,
      position?: number
    ) => Promise<{ bytesWritten: number; buffer: Buffer }>;
    handle.write = (async (buffer: Buffer, offset: number, length: number, position?: number) => {
      const n = take(length, writes++);
      if (n instanceof Error) throw n;
      return write(buffer, offset, Math.min(n, length), position);
    }) as typeof handle.write;
    return handle;
  });
  return { restore: () => spy.mockRestore(), writes: () => writes };
}

/**
 * A real registry whose Mac app connection is `app`; its dispose (what
 * stop-simulator-server and a shutdown do) notes the library calls made by
 * then, since the app discards its recording once the connection closes, and
 * runs `onClose`.
 */
async function registryWithConnection(
  app: MacosAppApi,
  calls: { method: string }[],
  onClose: () => void = () => {}
) {
  const registry = new Registry();
  const closedAfter: string[][] = [];
  registry.registerBlueprint({
    namespace: MACOS_APP_NAMESPACE,
    getURN: (deviceId: string) => `${MACOS_APP_NAMESPACE}:${deviceId}`,
    factory: async () => ({
      api: app,
      dispose: async () => {
        closedAfter.push(calls.map((c) => c.method));
        onClose();
      },
      events: new TypedEventEmitter(),
    }),
  });
  registry.registerBlueprint(screenRecordingSessionBlueprint);
  // As in use: the connection exists before a recording session does.
  await registry.resolveService(MAC_URN);
  const ref = screenRecordingSessionRef(resolveDevice(MAC_ID)) as {
    urn: string;
    options: Record<string, unknown>;
  };
  const session = await registry.resolveService<ScreenRecordingSessionApi>(ref.urn, ref.options);
  return { registry, session, closedAfter };
}

describe("Mac app screen recording", () => {
  let tmpDir = "";
  let restoreTmpdir: () => void = () => {};

  beforeEach(async () => {
    vi.clearAllMocks();
    __resetActiveScreenRecordingsForTesting();
    __resetReapedSessionsForTesting();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-macos-recording-"));
    restoreTmpdir = redirectTmpdir(tmpDir);
    mockTracked.mockReturnValue(TRACKED);
  });

  afterEach(async () => {
    vi.useRealTimers();
    restoreTmpdir();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("records in the app and hands over a copy of the video the app wrote", async () => {
    const { api } = await makeSession();
    const { app, calls, connection } = recordingApp();

    const started = await startMacosCapture(api, app, START);
    expect(started.status).toBe("recording");
    // The app is given the resolved path: a sandboxed app is granted that one.
    expect(path.dirname(started.outputFile)).toBe(realpathSync(tmpDir));
    const appFile = appFileOf(started.outputFile);
    expect(calls[0]).toMatchObject({
      method: "ScreenRecording.start",
      params: {
        outputPath: appFile,
        timeLimitSeconds: 60,
        trimStatic: true,
        showPointer: true,
        watermark: WATERMARK_PNG_BASE64,
      },
    });
    expect(calls[0]!.params).not.toHaveProperty("tokens");
    expect(getActiveScreenRecordings()).toHaveLength(1);

    const stopped = await stopMacosCapture(api);
    expect(calls.map((c) => c.method)).toEqual(["ScreenRecording.start", "ScreenRecording.stop"]);
    // Both over the connection that started the recording.
    expect(calls.map((c) => c.opts?.connection)).toEqual([connection, connection]);
    expect(stopped).toEqual({
      outputFile: started.outputFile,
      sizeBytes: "mp4 bytes".length,
      durationMs: 4200,
      wallClockMs: 9800,
      trimmedMs: 5600,
    });
    // The video was copied out of the path the app can still write.
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("mp4 bytes");
    await expect(fs.lstat(appFile)).rejects.toThrow();
    expect(getActiveScreenRecordings()).toHaveLength(0);
    // Startable again.
    expect(api.recordingActive || api.startPending || api.stopPending).toBe(false);
    expect(api.macos).toBeNull();
  });

  it("sends no watermark when the flag is off, and the pointer setting as asked", async () => {
    const { api } = await makeSession();
    const { app, calls } = recordingApp();
    await startMacosCapture(api, app, { ...START, watermark: false, showTouches: false });
    expect(calls[0]!.params).not.toHaveProperty("watermark");
    expect(calls[0]!.params.showPointer).toBe(false);
    await stopMacosCapture(api);
  });

  it("reports no trim when nothing was cut, and passes the app's warnings on", async () => {
    const { api } = await makeSession();
    const { app } = recordingApp({
      ...STOP_REPLY,
      durationMs: 3000,
      wallClockMs: 3000,
      trimmedMs: 0,
      warnings: [
        "For part of the recording the window was minimized, so the video holds the last frame there.",
      ],
    });
    await startMacosCapture(api, app, START);
    const stopped = await stopMacosCapture(api);
    expect(stopped.durationMs).toBe(3000);
    expect(stopped).not.toHaveProperty("trimmedMs");
    expect(stopped).not.toHaveProperty("wallClockMs");
    expect(stopped.warning).toMatch(/minimized/);
  });

  it("gives a sandboxed app access to the file it writes", async () => {
    mockTracked.mockReturnValue({ pid: MAC_PID, sandboxed: true } as never);
    mockIssue.mockResolvedValue("token-1");
    const { api } = await makeSession();
    const { app, calls } = recordingApp();
    const started = await startMacosCapture(api, app, START);
    expect(mockIssue).toHaveBeenCalledWith(appFileOf(started.outputFile));
    expect(calls[0]!.params.tokens).toEqual(["token-1"]);
    await stopMacosCapture(api);
  });

  it("reads the sandbox from the record of the process it connected to, after a launch settles", async () => {
    const { api } = await makeSession();
    const { app, calls } = recordingApp();
    let launched = false;
    // A launch in flight writes the record before connect() resolves.
    vi.mocked(app.connect).mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 5));
      launched = true;
      return { pid: MAC_PID, isOpen: true };
    });
    mockTracked.mockImplementation(() =>
      launched ? ({ pid: MAC_PID, sandboxed: true } as never) : undefined
    );
    mockIssue.mockResolvedValue("token-1");
    await startMacosCapture(api, app, START);
    expect(calls[0]!.params.tokens).toEqual(["token-1"]);
    await stopMacosCapture(api);
  });

  it("asks for a new start when the connection closes before the start reaches the app", async () => {
    mockTracked.mockReturnValue({ pid: MAC_PID, sandboxed: true } as never);
    const { api } = await makeSession();
    const { app, calls, closeConnection } = recordingApp();
    // Another tool-server connects while the sandbox access is being set up.
    mockIssue.mockImplementation(async () => {
      closeConnection();
      return "token-1";
    });
    const err = await errorOf(startMacosCapture(api, app, START));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.MACOS_APP_CONNECTION_LOST);
    expect(err?.message).toMatch(/closed before the recording started.*Start the recording again/);
    expect(calls).toHaveLength(0);
    expect(api.startPending).toBe(false);
    expect(await fs.readdir(tmpDir)).toEqual([]);
  });

  it("refuses a start when no record names the process it connected to", async () => {
    mockTracked.mockReturnValue({ pid: MAC_PID + 1, sandboxed: false } as never);
    const { api } = await makeSession();
    const { app, calls } = recordingApp();
    const err = await errorOf(startMacosCapture(api, app, START));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.MACOS_APP_FILE_ACCESS_FAILED);
    expect(err?.message).toMatch(/restart-app/);
    expect(calls).toHaveLength(0);
    expect(api.startPending).toBe(false);
  });

  it("asks for a restart when the app's library predates recording, and stays startable", async () => {
    const { api } = await makeSession();
    const { app } = fakeMacosApp({
      "ScreenRecording.start": () => {
        throw macosFailure(
          "Unsupported method: ScreenRecording.start",
          FAILURE_CODES.MACOS_APP_RPC_ERROR,
          "macos_app_rpc",
          "unknown"
        );
      },
    });
    const err = await errorOf(startMacosCapture(api, app, START));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.MACOS_APP_LIBRARY_OUTDATED);
    expect(err?.message).toMatch(/restart-app/);
    expect(api.startPending).toBe(false);
    expect(api.recordingActive).toBe(false);
    expect(getActiveScreenRecordings()).toHaveLength(0);
  });

  it("passes the app's refusal on unchanged", async () => {
    const { api } = await makeSession();
    const refusal = macosFailure(
      "The app window is minimized, and a minimized window cannot be recorded.",
      FAILURE_CODES.MACOS_APP_RPC_ERROR,
      "macos_app_rpc",
      "unknown"
    );
    const { app } = fakeMacosApp({
      "ScreenRecording.start": () => {
        throw refusal;
      },
    });
    expect(await errorOf(startMacosCapture(api, app, START))).toBe(refusal);
    expect(api.startPending).toBe(false);
  });

  it("refuses a second start while one records", async () => {
    const { api } = await makeSession();
    const { app } = recordingApp();
    await startMacosCapture(api, app, START);
    const err = await errorOf(startMacosCapture(api, app, START));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_ALREADY_ACTIVE);
    await stopMacosCapture(api);
  });

  it("has the app write the video at the time limit; the stop then returns it once", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls } = recordingApp({ ...STOP_REPLY, timedOut: true });
    await startMacosCapture(api, app, { ...START, timeLimitSeconds: 5 });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.map((c) => c.method)).toEqual(["ScreenRecording.start", "ScreenRecording.stop"]);
    expect(api.pendingRetrieval).toBe(true);
    expect(getActiveScreenRecordings()[0]?.status).toBe("finalized");

    const stopped = await stopMacosCapture(api);
    // The stop joined the cap's, it did not ask the app again.
    expect(calls.filter((c) => c.method === "ScreenRecording.stop")).toHaveLength(1);
    expect(stopped.warning).toMatch(/5s time limit/);
    expect(getActiveScreenRecordings()).toHaveLength(0);
  });

  it("reports the recording lost when the app quits during the stop, and stays startable", async () => {
    const { api } = await makeSession();
    // The app's connection closes as it quits, which fails the call in flight.
    const { app, closeConnection } = recordingApp(STOP_REPLY, "", {
      "ScreenRecording.stop": () => {
        closeConnection();
        throw macosFailure(
          "The connection to com.example.Probe closed: the app quit or crashed.",
          FAILURE_CODES.MACOS_APP_CONNECTION_LOST,
          "macos_app_connection",
          "unknown"
        );
      },
    });
    const started = await startMacosCapture(api, app, START);
    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
    expect(err?.message).toMatch(/was lost: the connection that started it closed/);
    await expect(fs.stat(started.outputFile)).rejects.toThrow();
    expect(api.recordingActive || api.stopPending || api.pendingRetrieval).toBe(false);
    expect(getActiveScreenRecordings()).toHaveLength(0);
  });

  it("copies out a video the app finished just before its connection closed", async () => {
    const { api } = await makeSession();
    let outputPath = "";
    const { app, closeConnection } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return {};
      },
      // The app wrote the video; the connection closed before its answer arrived.
      "ScreenRecording.stop": () => {
        writeFileSync(outputPath, "mp4 bytes");
        closeConnection();
        throw macosFailure(
          "closed",
          FAILURE_CODES.MACOS_APP_CONNECTION_LOST,
          "macos_app_connection",
          "unknown"
        );
      },
    });
    const started = await startMacosCapture(api, app, START);
    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
    expect(err?.message).toMatch(/closed as the recording ended/);
    expect(err?.message).toContain(`is at ${started.outputFile}`);
    expect(err?.message).not.toContain(outputPath);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("mp4 bytes");
    await expect(fs.lstat(outputPath)).rejects.toThrow();
  });

  it("copies out what the app wrote when its stop still fails, and names the copy", async () => {
    const { api } = await makeSession();
    let outputPath = "";
    const { app } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return {};
      },
      "ScreenRecording.stop": () => {
        writeFileSync(outputPath, "mp4 bytes");
        throw macosFailure("late", FAILURE_CODES.MACOS_APP_RPC_ERROR, "macos_app_rpc", "unknown");
      },
    });
    const started = await startMacosCapture(api, app, START);
    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.MACOS_APP_RPC_ERROR);
    expect(err?.message).toContain(`before the failure is at ${started.outputFile}`);
    expect(err?.message).not.toContain(outputPath);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("mp4 bytes");
    await expect(fs.lstat(outputPath)).rejects.toThrow();
  });

  it.each([
    [
      "a symbolic link to another file",
      (file: string, other: string) => symlinkSync(other, file),
      /symbolic link/,
    ],
    [
      "a second link to another file",
      (file: string, other: string) => linkSync(other, file),
      /one link/,
    ],
    [
      "a FIFO, which an open would wait on",
      (file: string) => execFileSync("mkfifo", [file]),
      /not a plain file/,
    ],
  ])("refuses %s at the app's path, and hands over nothing", async (_what, plant, reason) => {
    const other = path.join(tmpDir, "other-file");
    writeFileSync(other, "not the video");
    const { api } = await makeSession();
    let outputPath = "";
    const { app } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return {};
      },
      "ScreenRecording.stop": () => {
        plant(outputPath, other);
        return STOP_REPLY;
      },
    });
    const started = await startMacosCapture(api, app, START);
    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
    expect(err?.message).toMatch(reason);
    // A path the app can still change is never named.
    expect(err?.message).not.toContain(outputPath);
    await expect(fs.lstat(started.outputFile)).rejects.toThrow();
    // The app's entry goes; what it pointed at stays.
    await expect(fs.lstat(outputPath)).rejects.toThrow();
    expect(await fs.readFile(other, "utf8")).toBe("not the video");
    expect(api.recordingActive || api.stopPending || api.pendingRetrieval).toBe(false);
  });

  it("never reconnects for a recording whose connection closed, and reports it lost", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls, closeConnection } = recordingApp();
    const started = await startMacosCapture(api, app, { ...START, timeLimitSeconds: 5 });
    // Another tool-server connected to the app, which dropped this recording.
    closeConnection();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.pendingRetrieval).toBe(true);
    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
    expect(err?.message).toMatch(/was lost: the connection that started it closed/);
    // The time limit and the stop asked the app nothing: no call went over a new connection.
    expect(calls.map((c) => c.method)).toEqual(["ScreenRecording.start"]);
    expect(vi.mocked(app.call).mock.calls.every(([, , opts]) => opts?.connection)).toBe(true);
    await expect(fs.lstat(started.outputFile)).rejects.toThrow();
    expect(api.recordingActive || api.stopPending || api.pendingRetrieval).toBe(false);
  });

  it("fails a stop when the app wrote no video", async () => {
    const { api } = await makeSession();
    const { app } = fakeMacosApp({ "ScreenRecording.stop": () => STOP_REPLY });
    await startMacosCapture(api, app, START);
    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
  });

  it("hands over the whole video when each write of the copy takes only part of it", async () => {
    // Longer than one copy chunk, with no two chunks alike.
    const video = Buffer.alloc((1 << 20) * 2 + 12_345);
    for (let i = 0; i < video.length; i++) video[i] = (i * 31 + (i >> 11)) & 0xff;
    const { api } = await makeSession();
    const { app } = recordingApp(STOP_REPLY, video);
    const started = await startMacosCapture(api, app, START);
    const short = limitOutputWrites((length) => Math.ceil(length / 3));
    try {
      const stopped = await stopMacosCapture(api);
      const copy = await fs.readFile(started.outputFile);
      expect(copy.length).toBe(video.length);
      expect(copy.equals(video)).toBe(true);
      expect(stopped.sizeBytes).toBe(video.length);
      // Each of the three chunks took many writes.
      expect(short.writes()).toBeGreaterThan(30);
    } finally {
      short.restore();
    }
  });

  it.each([
    ["takes none of a write", () => 0, /could not be written to/],
    [
      "takes part of a write and refuses the rest, as at a file size limit",
      (length: number, n: number) =>
        n === 0
          ? Math.floor(length / 2)
          : Object.assign(new Error("EFBIG: file too large, write"), { code: "EFBIG" }),
      /EFBIG/,
    ],
  ])("fails the stop and leaves no file when the copy %s", async (_what, take, reason) => {
    const { api } = await makeSession();
    const { app } = recordingApp();
    const started = await startMacosCapture(api, app, START);
    const appFile = appFileOf(started.outputFile);
    const short = limitOutputWrites(take);
    try {
      const err = await errorOf(stopMacosCapture(api));
      expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
      expect(err?.message).toMatch(reason);
      expect(err?.message).not.toContain(appFile);
    } finally {
      short.restore();
    }
    // No part of the video is handed over as if it were all of it.
    await expect(fs.lstat(started.outputFile)).rejects.toThrow();
    await expect(fs.lstat(appFile)).rejects.toThrow();
    expect(api.recordingActive || api.stopPending || api.pendingRetrieval).toBe(false);
  });

  it("ends the in-app recording when the session is torn down", async () => {
    const { api, dispose } = await makeSession();
    const { app, calls } = recordingApp();
    const started = await startMacosCapture(api, app, START);

    await dispose?.();
    expect(calls.map((c) => c.method)).toEqual(["ScreenRecording.start", "ScreenRecording.stop"]);
    // The video is where the breadcrumb that the next stop reads says it is.
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("mp4 bytes");
    expect(getActiveScreenRecordings()).toHaveLength(0);
    const { api: next } = await makeSession();
    const err = await errorOf(stopMacosCapture(next));
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.SCREEN_RECORDING_SERVER_SHUTTING_DOWN
    );
    expect(err?.message).toContain(started.outputFile);
  });

  it("ends the app's recording when the session is torn down mid-start, and leaves no file", async () => {
    const { api, dispose } = await makeSession();
    let finishStart: () => void = () => {};
    let outputPath = "";
    const { app, calls } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return new Promise<void>((resolve) => (finishStart = resolve));
      },
      "ScreenRecording.stop": () => {
        writeFileSync(outputPath, "mp4 bytes");
        return STOP_REPLY;
      },
    });
    const starting = startMacosCapture(api, app, START);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await dispose?.();
    finishStart();
    const err = await errorOf(starting);
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.SCREEN_RECORDING_SERVER_SHUTTING_DOWN
    );
    expect(calls.map((c) => c.method)).toEqual(["ScreenRecording.start", "ScreenRecording.stop"]);
    expect(await fs.readdir(tmpDir)).toEqual([]);
    expect(getActiveScreenRecordings()).toHaveLength(0);
  });

  it("reports the teardown, not the closed connection, when a teardown cuts a start short", async () => {
    const { api, dispose } = await makeSession();
    let closeConnection: () => void = () => {};
    const { app, calls } = fakeMacosApp({
      "ScreenRecording.start": () =>
        new Promise((_resolve, reject) => {
          closeConnection = () =>
            reject(
              macosFailure(
                "argent closed its connection to the app.",
                FAILURE_CODES.MACOS_APP_CONNECTION_CLOSED,
                "macos_app_connection",
                "unknown"
              )
            );
        }),
    });
    const starting = startMacosCapture(api, app, START);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // The session goes first, then the connection it depends on.
    await dispose?.();
    closeConnection();
    const err = await errorOf(starting);
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.SCREEN_RECORDING_SERVER_SHUTTING_DOWN
    );
    expect(api.startPending).toBe(false);
  });

  it("ties only a Mac app's session to the app's connection", () => {
    // The registry passes the URN's payload, the device id, as a string.
    const deps = (id: string) => screenRecordingSessionBlueprint.getDependencies!(id as never);
    expect(deps(MAC_ID)).toEqual({ macosApp: MAC_URN });
    expect(screenRecordingSessionBlueprint.getDependencies!(resolveDevice(MAC_ID))).toEqual({
      macosApp: MAC_URN,
    });
    for (const id of [
      "11111111-2222-3333-4444-555555555555",
      "emulator-5554",
      "remote:11111111-2222-3333-4444-555555555555",
      "chromium-cdp-9222",
    ]) {
      expect(deps(id)).toEqual({});
    }
  });

  it.each([
    ["stop-simulator-server disposes the connection", (r: Registry) => r.disposeService(MAC_URN)],
    ["the tool-server shuts down", (r: Registry) => r.dispose()],
  ])(
    "has the app write the video before the connection closes when %s",
    async (_when, teardown) => {
      const { app, calls } = recordingApp();
      const { registry, session, closedAfter } = await registryWithConnection(app, calls);
      const started = await startMacosCapture(session, app, START);

      await teardown(registry);
      expect(closedAfter).toEqual([["ScreenRecording.start", "ScreenRecording.stop"]]);
      expect(await fs.readFile(started.outputFile, "utf8")).toBe("mp4 bytes");
    }
  );

  it("keeps the connection open until an app that takes long to write the video is done", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let outputPath = "";
    const { app, calls } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return {};
      },
      // An app that takes 15 s to finish a long video.
      "ScreenRecording.stop": () =>
        new Promise((resolve) =>
          setTimeout(() => {
            writeFileSync(outputPath, "mp4 bytes");
            order.push("video written");
            resolve(STOP_REPLY);
          }, 15_000)
        ),
    });
    const { registry, session } = await registryWithConnection(app, calls, () =>
      order.push("connection closed")
    );
    const started = await startMacosCapture(session, app, START);

    const teardown = registry.disposeService(MAC_URN);
    await vi.advanceTimersByTimeAsync(15_000);
    await teardown;
    expect(order).toEqual(["video written", "connection closed"]);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("mp4 bytes");
  });

  it("removes the app's file when the copy at the time limit fails, before any stop", async () => {
    vi.useFakeTimers();
    const other = path.join(tmpDir, "other-file");
    writeFileSync(other, "not the video");
    const { api } = await makeSession();
    let outputPath = "";
    const { app } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return {};
      },
      "ScreenRecording.stop": () => {
        symlinkSync(other, outputPath);
        return STOP_REPLY;
      },
    });
    const started = await startMacosCapture(api, app, { ...START, timeLimitSeconds: 5 });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(fs.lstat(outputPath)).rejects.toThrow());
    await expect(fs.lstat(started.outputFile)).rejects.toThrow();
    expect(await fs.readFile(other, "utf8")).toBe("not the video");
  });

  it("names the video in the next stop after stop-simulator-server, in the same tool-server", async () => {
    const { app, calls } = recordingApp();
    const { registry, session } = await registryWithConnection(app, calls);
    const started = await startMacosCapture(session, app, START);

    await registry.disposeService(MAC_URN);
    const { api: next } = await makeSession();
    expect((await errorOf(stopMacosCapture(next)))?.message).toContain(started.outputFile);
  });
});

describe("Mac app screen recording across restarts", () => {
  let tmpDir = "";
  let restoreTmpdir: () => void = () => {};

  beforeEach(async () => {
    vi.clearAllMocks();
    __resetActiveScreenRecordingsForTesting();
    __resetReapedSessionsForTesting();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-macos-recording-"));
    restoreTmpdir = redirectTmpdir(tmpDir);
    mockTracked.mockReturnValue(TRACKED);
    // Joins as the helper does: the parts, in order, into a new file.
    mockJoin.mockImplementation(async (parts, output) => {
      const bodies = await Promise.all(parts.map((part) => fs.readFile(part, "utf8")));
      await fs.writeFile(output, bodies.join("|"), { flag: "wx" });
      return { durationMs: 7000 };
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    restoreTmpdir();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * A fake library whose stop writes `video-<n>` for the n-th recording to the
   * path that recording's start was given. `startFails(n)` refuses the n-th start.
   */
  function partsApp(startFails: (n: number) => Error | undefined = () => undefined) {
    let outputPath = "";
    let starts = 0;
    return fakeMacosApp({
      "ScreenRecording.start": (params) => {
        const err = startFails(++starts);
        if (err) throw err;
        outputPath = params.outputPath as string;
        return { width: 1600, height: 1000 };
      },
      "ScreenRecording.stop": () => {
        writeFileSync(outputPath, `video-${starts}`);
        return STOP_REPLY;
      },
    });
  }

  const startsOf = (calls: { method: string; params: Record<string, unknown> }[]) =>
    calls.filter((c) => c.method === "ScreenRecording.start");

  it("writes the part out before argent quits the app, records on in the new process, and joins the parts", async () => {
    const { api } = await makeSession();
    const { app, calls, connection, relaunch, currentConnection, observerCount } = partsApp();
    const started = await startMacosCapture(api, app, START);

    await relaunch();
    const next = currentConnection();
    expect(next).not.toBe(connection);
    expect(calls.map((c) => c.method)).toEqual([
      "ScreenRecording.start",
      "ScreenRecording.stop",
      "ScreenRecording.start",
    ]);
    // The part ended over its own connection while it was still open; the next
    // one started over the new process's connection, into a file of its own.
    expect(calls.map((c) => c.opts?.connection)).toEqual([connection, connection, next]);
    expect(calls[2]!.params.outputPath).not.toBe(calls[0]!.params.outputPath);
    expect(api.recordingActive).toBe(true);

    const stopped = await stopMacosCapture(api);
    expect(calls.at(-1)).toMatchObject({
      method: "ScreenRecording.stop",
      opts: { connection: next },
    });
    expect(mockJoin).toHaveBeenCalledTimes(1);
    const [parts, output] = mockJoin.mock.calls[0]!;
    expect(parts).toHaveLength(2);
    expect(output).toBe(started.outputFile);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1|video-2");
    expect(stopped).toMatchObject({
      outputFile: started.outputFile,
      sizeBytes: "video-1|video-2".length,
      durationMs: 7000,
      wallClockMs: 2 * STOP_REPLY.wallClockMs,
      trimmedMs: 2 * STOP_REPLY.trimmedMs,
    });
    expect(stopped.warning).toMatch(
      /^The video joins 2 parts, cut where argent restarted the app\.$/
    );
    // Only the joined video is left, and a later restart has nothing to end.
    expect(await fs.readdir(tmpDir)).toEqual([path.basename(started.outputFile)]);
    expect(observerCount()).toBe(0);
    expect(api.macos).toBeNull();
  });

  it("counts the time limit across restarts", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls, relaunch } = partsApp();
    await startMacosCapture(api, app, { ...START, timeLimitSeconds: 10 });

    await vi.advanceTimersByTimeAsync(4_000);
    await relaunch();
    expect(startsOf(calls).map((c) => c.params.timeLimitSeconds)).toEqual([10, 6]);

    // The cap ends the recording 10 s after its start, not 10 s after the restart.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(api.pendingRetrieval).toBe(true);
    expect(calls.filter((c) => c.method === "ScreenRecording.stop")).toHaveLength(2);

    const stopped = await stopMacosCapture(api);
    // The stop joined what the cap ended, without asking the app again.
    expect(calls.filter((c) => c.method === "ScreenRecording.stop")).toHaveLength(2);
    expect(mockJoin).toHaveBeenCalledTimes(1);
    expect(stopped.warning).toMatch(/10s time limit/);
  });

  it("starts no part when the time limit ran out while the app restarted", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls, relaunch } = partsApp();
    const started = await startMacosCapture(api, app, { ...START, timeLimitSeconds: 5 });

    await relaunch(MAC_PID, async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(startsOf(calls)).toHaveLength(1);

    const stopped = await stopMacosCapture(api);
    expect(mockJoin).not.toHaveBeenCalled();
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped.warning).toMatch(/5s time limit/);
    expect(stopped.warning).toMatch(/The recording ended while argent was restarting the app\./);
  });

  it("starts no part with less than a second of the time limit left", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls, relaunch } = partsApp();
    await startMacosCapture(api, app, { ...START, timeLimitSeconds: 10 });

    await relaunch(MAC_PID, async () => {
      await vi.advanceTimersByTimeAsync(9_500);
    });
    expect(startsOf(calls)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);

    const stopped = await stopMacosCapture(api);
    expect(stopped.warning).toMatch(
      /The recording did not go on after argent restarted the app: less than a second of the time limit was left\./
    );
  });

  it("ends the video at the restart and says why when the next part cannot start", async () => {
    const { api } = await makeSession();
    const { app, relaunch } = partsApp((n) =>
      n === 2 ? new Error("The window is protected from screen capture.") : undefined
    );
    const started = await startMacosCapture(api, app, START);
    await relaunch();

    const stopped = await stopMacosCapture(api);
    expect(mockJoin).not.toHaveBeenCalled();
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped.warning).toMatch(
      /^The recording did not go on after argent restarted the app: The window is protected/
    );
    expect(await fs.readdir(tmpDir)).toEqual([path.basename(started.outputFile)]);
  });

  it("starts nothing after a stop that came while the app restarted", async () => {
    const { api } = await makeSession();
    const { app, calls, relaunch } = partsApp();
    const started = await startMacosCapture(api, app, START);

    let stopped: Awaited<ReturnType<typeof stopMacosCapture>> | undefined;
    await relaunch(MAC_PID, async () => {
      stopped = await stopMacosCapture(api);
    });
    expect(startsOf(calls)).toHaveLength(1);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped?.outputFile).toBe(started.outputFile);
  });

  it("waits for the part being written out when a stop comes during the quit", async () => {
    const { api } = await makeSession();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let outputPath = "";
    const { app, calls, relaunch } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return { width: 1600, height: 1000 };
      },
      "ScreenRecording.stop": async () => {
        await held;
        writeFileSync(outputPath, "video-1");
        return STOP_REPLY;
      },
    });
    const started = await startMacosCapture(api, app, START);

    const restarting = relaunch();
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "ScreenRecording.stop")).toBe(true)
    );
    const stopping = stopMacosCapture(api);
    release();
    await restarting;

    const stopped = await stopping;
    expect(stopped.outputFile).toBe(started.outputFile);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(startsOf(calls)).toHaveLength(1);
  });

  it("holds a restart that comes during the stop until the part is written out", async () => {
    const { api } = await makeSession();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const events: string[] = [];
    let outputPath = "";
    const { app, calls, relaunch } = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        outputPath = params.outputPath as string;
        return { width: 1600, height: 1000 };
      },
      "ScreenRecording.stop": async () => {
        await held;
        writeFileSync(outputPath, "video-1");
        events.push("written");
        return STOP_REPLY;
      },
    });
    const started = await startMacosCapture(api, app, START);

    const stopping = stopMacosCapture(api);
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "ScreenRecording.stop")).toBe(true)
    );
    const restarting = relaunch(MAC_PID, async () => {
      events.push("quit");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([]);
    release();
    await restarting;

    expect(events).toEqual(["written", "quit"]);
    expect((await stopping).outputFile).toBe(started.outputFile);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(startsOf(calls)).toHaveLength(1);
  });

  it("keeps the time left when the wall clock steps back", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls, relaunch } = partsApp();
    await startMacosCapture(api, app, { ...START, timeLimitSeconds: 600 });

    await vi.advanceTimersByTimeAsync(10_000);
    vi.setSystemTime(Date.now() - 60_000);
    await relaunch();
    expect(startsOf(calls).map((c) => c.params.timeLimitSeconds)).toEqual([600, 590]);
  });

  it("goes on in the same process when the app refuses to quit", async () => {
    const { api } = await makeSession();
    const { app, calls, connection, refuseQuit } = partsApp();
    await startMacosCapture(api, app, START);

    await refuseQuit();
    expect(startsOf(calls)).toHaveLength(2);
    expect(startsOf(calls).map((c) => (c as { opts?: unknown }).opts)).toEqual([
      expect.objectContaining({ connection }),
      expect.objectContaining({ connection }),
    ]);
    const stopped = await stopMacosCapture(api);
    expect(mockJoin).toHaveBeenCalledTimes(1);
    expect(stopped.warning).toBe(
      "The video joins 2 parts, cut where argent tried to restart the app and it refused to quit. It misses what the app showed while argent waited for it to quit."
    );
  });

  it("records on when argent starts the app again after it quit by itself", async () => {
    const { api } = await makeSession();
    const { app, calls, launch } = partsApp();
    const started = await startMacosCapture(api, app, START);

    // The app crashed; launch-app starts it with no quit for argent to make.
    await launch();
    expect(startsOf(calls)).toHaveLength(2);

    const stopped = await stopMacosCapture(api);
    expect(mockJoin).not.toHaveBeenCalled();
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-2");
    expect(stopped.warning).toBe(
      "Part 1 is not in the video: the app quit outside argent or crashed while recording it."
    );
    expect(await fs.readdir(tmpDir)).toEqual([path.basename(started.outputFile)]);
  });

  it("names the run of the app the video skips when a part failed to start before a later restart", async () => {
    const { api } = await makeSession();
    const { app, relaunch } = partsApp((n) =>
      n === 2 ? new Error("The window is protected from screen capture.") : undefined
    );
    const started = await startMacosCapture(api, app, START);
    await relaunch();
    await relaunch();

    const stopped = await stopMacosCapture(api);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1|video-3");
    expect(stopped.warning).toBe(
      "The video joins 2 parts, cut where argent restarted the app. After argent restarted the app, the recording did not go on right away: The window is protected from screen capture."
    );
  });

  it("says the recording ended during the restart when the cap comes before the app runs again", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, calls, closeConnection } = partsApp();
    const started = await startMacosCapture(api, app, { ...START, timeLimitSeconds: 10 });
    await vi.advanceTimersByTimeAsync(2_000);
    // argent quits the app, and the new process never connects.
    const observer = vi.mocked(app.observeRelaunch).mock.calls[0]![0];
    await observer.beforeQuit();
    closeConnection();
    await vi.advanceTimersByTimeAsync(8_000);

    const stopped = await stopMacosCapture(api);
    expect(startsOf(calls)).toHaveLength(1);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped.warning).toMatch(/The recording ended while argent was restarting the app\./);
  });

  it("reports a failed start after a crash as every part lost, with both reasons", async () => {
    const { api } = await makeSession();
    const { app, launch } = partsApp((n) =>
      n === 2 ? new Error("The window is protected from screen capture.") : undefined
    );
    await startMacosCapture(api, app, START);
    await launch();

    const err = await errorOf(stopMacosCapture(api));
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.SCREEN_RECORDING_OUTPUT_MISSING);
    expect(err?.message).toBe(
      "Every part of the recording in com.example.Probe was lost. The recording did not go on after the app quit outside argent or crashed: The window is protected from screen capture. Part 1 is not in the video: the app quit outside argent or crashed while recording it."
    );
  });

  it("names the restart the video ends at when two restarts in a row cannot start a part", async () => {
    const { api } = await makeSession();
    const { app, relaunch } = partsApp((n) =>
      n === 2 ? new Error("first failure.") : n === 3 ? new Error("second failure.") : undefined
    );
    const started = await startMacosCapture(api, app, START);
    await relaunch();
    await relaunch();

    const stopped = await stopMacosCapture(api);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped.warning).toBe(
      "The recording did not go on after argent restarted the app: first failure."
    );
  });

  it("says the app refused to quit when the part after a refused quit cannot start", async () => {
    const { api } = await makeSession();
    const { app, refuseQuit } = partsApp((n) =>
      n === 2 ? new Error("The window is protected from screen capture.") : undefined
    );
    await startMacosCapture(api, app, START);
    await refuseQuit();

    const stopped = await stopMacosCapture(api);
    expect(stopped.warning).toBe(
      "The recording did not go on after argent tried to restart the app and it refused to quit: The window is protected from screen capture."
    );
  });

  it("says why the recording did not go on when the cap ends it after a failed restart", async () => {
    vi.useFakeTimers();
    const { api } = await makeSession();
    const { app, relaunch } = partsApp((n) =>
      n === 2 ? new Error("The window is protected from screen capture.") : undefined
    );
    await startMacosCapture(api, app, { ...START, timeLimitSeconds: 10 });
    await vi.advanceTimersByTimeAsync(2_000);
    await relaunch();
    await vi.advanceTimersByTimeAsync(8_000);

    const stopped = await stopMacosCapture(api);
    expect(stopped.warning).toMatch(
      /The recording did not go on after argent restarted the app: The window is protected/
    );
  });

  it("returns the first part and names the others when the parts cannot be joined", async () => {
    mockJoin.mockRejectedValue(
      new Error("the argent-macos-helper of this Argent build cannot join videos")
    );
    const { api } = await makeSession();
    const { app, relaunch } = partsApp();
    const started = await startMacosCapture(api, app, START);
    await relaunch();

    const stopped = await stopMacosCapture(api);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    const second = (await fs.readdir(tmpDir)).find((name) => name.endsWith(".part2.mp4"));
    expect(second).toBeDefined();
    expect(await fs.readFile(path.join(tmpDir, second!), "utf8")).toBe("video-2");
    expect(stopped.warning).toBe(
      "The recording has 2 parts, cut where argent restarted the app, and they could not be " +
        "joined (the argent-macos-helper of this Argent build cannot join videos), so the video " +
        `holds only the first one. The other part is at ${path.join(path.dirname(started.outputFile), second!)}.`
    );
    // The numbers are those of the video it returns: the first part.
    expect(stopped).toMatchObject({
      durationMs: STOP_REPLY.durationMs,
      wallClockMs: STOP_REPLY.wallClockMs,
      trimmedMs: STOP_REPLY.trimmedMs,
    });
  });

  it("keeps the parts it has when the app quits by itself during a later part", async () => {
    const { api } = await makeSession();
    const { app, relaunch, closeConnection } = partsApp();
    const started = await startMacosCapture(api, app, START);
    await relaunch();
    // The new process crashes: its part is lost with its connection.
    closeConnection();

    const stopped = await stopMacosCapture(api);
    expect(mockJoin).not.toHaveBeenCalled();
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped.warning).toBe(
      "Part 2 is not in the video: its connection closed: the app quit outside argent or crashed, or another tool-server connected to it."
    );
  });

  it("names only the restart between the parts it joins after a crash", async () => {
    const { api } = await makeSession();
    const { app, launch, relaunch } = partsApp();
    const started = await startMacosCapture(api, app, START);
    await launch();
    await relaunch();

    const stopped = await stopMacosCapture(api);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-2|video-3");
    expect(stopped.warning).toBe(
      "The video joins 2 parts, cut where argent restarted the app. Part 1 is not in the " +
        "video: the app quit outside argent or crashed while recording it."
    );
  });

  it("counts no cut after the last part it joins when a later part is lost", async () => {
    const { api } = await makeSession();
    const { app, relaunch, closeConnection } = partsApp();
    const started = await startMacosCapture(api, app, START);
    await relaunch();
    await relaunch();
    closeConnection();

    const stopped = await stopMacosCapture(api);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1|video-2");
    expect(stopped.warning).toBe(
      "The video joins 2 parts, cut where argent restarted the app. Part 3 is not in the " +
        "video: its connection closed: the app quit outside argent or crashed, or another " +
        "tool-server connected to it."
    );
  });

  it("says in short that a later part was lost when its connection closes during its stop", async () => {
    const { api } = await makeSession();
    let outputPath = "";
    let starts = 0;
    let close: () => void = () => {};
    const fake = fakeMacosApp({
      "ScreenRecording.start": (params) => {
        starts++;
        outputPath = params.outputPath as string;
        return { width: 1600, height: 1000 };
      },
      "ScreenRecording.stop": () => {
        if (starts === 2) {
          close();
          throw new Error("The connection closed.");
        }
        writeFileSync(outputPath, `video-${starts}`);
        return STOP_REPLY;
      },
    });
    close = fake.closeConnection;
    const started = await startMacosCapture(api, fake.app, START);
    await fake.relaunch();

    const stopped = await stopMacosCapture(api);
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1");
    expect(stopped.warning).toBe(
      "Part 2 is not in the video: its connection closed: the app quit outside argent or " +
        "crashed, or another tool-server connected to it."
    );
  });

  it("joins the parts when the session is torn down after a restart", async () => {
    const { app, relaunch } = partsApp();
    const { api, dispose } = await makeSession();
    const started = await startMacosCapture(api, app, START);
    await relaunch();

    await dispose();
    expect(await fs.readFile(started.outputFile, "utf8")).toBe("video-1|video-2");
  });
});

describe("recordingOutputPath", () => {
  it("keeps the file name short enough to create for a very long Mac bundle id", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-recording-name-"));
    try {
      const label = (c: string) => c.repeat(63);
      // 213 characters, each label at most 63: a valid bundle id.
      const long = (last: string) =>
        `macos-app-${["com", label("a"), label("b"), label("c"), last.repeat(17)].join(".")}`;
      expect(long("d")).toHaveLength("macos-app-".length + 213);
      const file = recordingOutputPath(long("d"), dir);
      expect(path.basename(appFileOf(file)).length).toBeLessThan(160);
      await fs.writeFile(appFileOf(file), "mp4 bytes");
      await fs.writeFile(file, "mp4 bytes");
      // Ids that differ only past the cut still get different names.
      const name = (id: string) =>
        path.basename(recordingOutputPath(id, dir)).replace(/-\d+\.mp4$/, "");
      expect(name(long("d"))).not.toBe(name(long("e")));
      expect(name("macos-app-com.example.Probe")).toBe(
        "argent-screen-recording-macos-app-com.example.Probe"
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("screen-recording-start on a Mac app", () => {
  let tmpDir = "";
  let restoreTmpdir: () => void = () => {};

  beforeEach(async () => {
    vi.clearAllMocks();
    __resetActiveScreenRecordingsForTesting();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "argent-macos-recording-tool-"));
    restoreTmpdir = redirectTmpdir(tmpDir);
    mockTracked.mockReturnValue(TRACKED);
  });

  afterEach(async () => {
    restoreTmpdir();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  /** The start tool on a registry with the fake app and a real session; records every URN. */
  async function harness() {
    const { app, calls } = recordingApp();
    const sessionUrn = screenRecordingSessionBlueprint.getURN(resolveDevice(MAC_ID));
    const { api: session } = await makeSession();
    const { registry, urns } = macosToolRegistry(app, (r) => [createScreenRecordingStartTool(r)], {
      [sessionUrn]: session,
    });
    return { registry, calls, urns, session, sessionUrn };
  }

  it("records through the app's library, with no simulator-server", async () => {
    const { registry, calls, urns, session, sessionUrn } = await harness();
    const result = await registry.invokeTool<{ status: string }>("screen-recording-start", {
      udid: MAC_ID,
      showTouches: false,
    });
    expect(result.status).toBe("recording");
    expect(calls[0]).toMatchObject({
      method: "ScreenRecording.start",
      params: { timeLimitSeconds: 180, trimStatic: true, showPointer: false },
    });
    expect(new Set(urns)).toEqual(new Set([sessionUrn, MAC_URN]));
    await stopMacosCapture(session);
  });

  it("refuses a Mac app while the macos-apps flag is off", async () => {
    const { registry, calls } = await harness();
    flag.off();
    const err = await errorOf(registry.invokeTool("screen-recording-start", { udid: MAC_ID }));
    expect(err?.message).toMatch(/macos-apps/);
    expect(calls).toHaveLength(0);
  });
});
