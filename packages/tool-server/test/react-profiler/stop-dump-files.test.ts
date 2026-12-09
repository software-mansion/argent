import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ServiceState, type Registry } from "@argent/registry";
import { createReactProfilerStopTool } from "../../src/tools/profiler/react/react-profiler-stop";
import { profilerLoadTool } from "../../src/tools/profiler/query/profiler-load";
import {
  clearCachedProfilerPaths,
  getCachedProfilerPaths,
} from "../../src/blueprints/react-profiler-session";
import { readCommitTree } from "../../src/utils/react-profiler/debug/dump";
import { redirectTmpdir } from "../helpers/tmpdir-env";

const PORT = 18_093;
const DEVICES = ["stop-dump-device-a", "stop-dump-device-b"];

let scratch = "";
let restoreTmpdir: () => void = () => {};

beforeEach(async () => {
  scratch = await fs.mkdtemp(join(tmpdir(), "argent-stop-dump-files-"));
  restoreTmpdir = redirectTmpdir(scratch);
});

afterEach(async () => {
  vi.useRealTimers();
  restoreTmpdir();
  for (const id of DEVICES) clearCachedProfilerPaths(PORT, id);
  await fs.rm(scratch, { recursive: true, force: true });
});

/** A registry whose session for `deviceId` recorded one 40ms commit of `componentName`. */
function stopRegistry(deviceId: string, componentName: string): Registry {
  const live = {
    dataForRoots: [
      {
        commitData: [
          {
            timestamp: 0,
            duration: 40,
            fiberActualDurations: [[1, 40]],
            fiberSelfDurations: [[1, 40]],
            changeDescriptions: [[1, null]],
          },
        ],
      },
    ],
  };
  const cdp = {
    isConnected: () => true,
    send: async (method: string, params?: { expression?: string }) => {
      if (method === "Profiler.stop") {
        return {
          profile: {
            nodes: [{ id: 1, callFrame: {}, hitCount: 0 }],
            samples: [1],
            timeDeltas: [0],
            startTime: 0,
            endTime: 100_000,
          },
        };
      }
      if (method === "Runtime.evaluate" && params?.expression?.includes("getProfilingData")) {
        return {
          result: {
            value: JSON.stringify({
              live,
              displayNameById: { "1": componentName },
              displayNameApiAvailable: true,
            }),
          },
        };
      }
      return { result: { value: JSON.stringify({}) } };
    },
  };
  const api = {
    cdp,
    port: PORT,
    deviceId,
    profilingActive: true,
    sessionId: null,
    ownerToolServerPid: null,
    detectedArchitecture: "bridgeless",
    profileStartWallMs: 0,
    projectRoot: "/app",
    appName: "app",
    deviceName: deviceId,
    disposeSession: () => {},
  };
  return {
    getSnapshot: () => ({
      services: new Map([
        [`ReactProfilerSession:${PORT}:${deviceId}`, { state: ServiceState.RUNNING }],
      ]),
      namespaces: [],
      tools: [],
    }),
    resolveService: async () => api,
  } as unknown as Registry;
}

describe("react-profiler-stop session dump files", () => {
  it("keeps the dumps of two devices stopped in the same second apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T10:00:00.000Z"));

    for (const [deviceId, component] of [
      [DEVICES[0], "ScreenA"],
      [DEVICES[1], "ScreenB"],
    ] as const) {
      await createReactProfilerStopTool(stopRegistry(deviceId, component)).execute!(
        {},
        { port: PORT, device_id: deviceId }
      );
    }

    const a = getCachedProfilerPaths(PORT, DEVICES[0])!;
    const b = getCachedProfilerPaths(PORT, DEVICES[1])!;
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.commitsPath).not.toBe(b.commitsPath);
    expect(a.cpuProfilePath).not.toBe(b.cpuProfilePath);
    const aCommits = await readCommitTree(a.commitsPath!);
    const bCommits = await readCommitTree(b.commitsPath!);
    expect(aCommits.commits.map((c) => c.componentName)).toEqual(["ScreenA"]);
    expect(bCommits.commits.map((c) => c.componentName)).toEqual(["ScreenB"]);

    // profiler-load lists both, and loads the later one by its suffixed id.
    const listed = (await profilerLoadTool.execute!(
      {} as never,
      { mode: "list", device_id: DEVICES[0] } as never
    )) as string;
    expect(listed).toContain(`\`${a.sessionId}\``);
    expect(listed).toContain(`\`${b.sessionId}\``);
    clearCachedProfilerPaths(PORT, DEVICES[1]);
    await profilerLoadTool.execute!(
      {} as never,
      { mode: "load_react", session_id: b.sessionId, port: PORT, device_id: DEVICES[1] } as never
    );
    expect(getCachedProfilerPaths(PORT, DEVICES[1])!.commitsPath).toBe(b.commitsPath);
  });

  it("keeps a temp file left by an interrupted write out of the session list", async () => {
    await createReactProfilerStopTool(stopRegistry(DEVICES[0], "ScreenA")).execute!(
      {},
      { port: PORT, device_id: DEVICES[0] }
    );
    const { sessionId, debugDir } = getCachedProfilerPaths(PORT, DEVICES[0])!;
    await fs.writeFile(
      join(debugDir, "react-profiler-20261208-130000_commits.json.0123456789abcdef.tmp"),
      '{"commits":['
    );

    const listed = (await profilerLoadTool.execute!(
      {} as never,
      { mode: "list", device_id: DEVICES[0] } as never
    )) as string;
    expect(listed).toContain(`\`${sessionId}\``);
    expect(listed).not.toContain("20261208-130000");
  });
});
