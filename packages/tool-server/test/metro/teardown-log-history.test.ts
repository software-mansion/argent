/**
 * `stop-all-simulator-servers` reaps every device-owned service, and since the
 * `devices` scope landed that set includes `JsRuntimeDebugger`. Its dispose
 * calls `logWriter.close()`, which unlinks the console-log file — up to 50,000
 * captured entries.
 *
 * The deletion itself is fine: the next resolve builds a new writer over a new
 * path, so nothing could ever read the old file again. What was not fine is
 * that the victim's `debugger-log-registry` transparently reconnected and
 * reported `totalEntries: 0` with no error and no warning — indistinguishable
 * from an app that has logged nothing, which is the opposite conclusion.
 *
 * Drives the real Registry → JsRuntimeDebugger → debugger-log-registry path
 * against a mock Metro, disposing the service exactly as the teardown does.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Registry, ServiceState } from "@argent/registry";
import {
  jsRuntimeDebuggerBlueprint,
  type JsRuntimeDebuggerApi,
} from "../../src/blueprints/js-runtime-debugger";
import { debuggerConnectTool } from "../../src/tools/debugger/debugger-connect";
import { createDebuggerLogRegistryTool } from "../../src/tools/debugger/debugger-log-registry";
import { __resetReapedSessionsForTesting } from "../../src/utils/reaped-sessions";
import { scopeTempHome } from "../helpers/temp-home";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeSync: vi.fn(actual.writeSync), openSync: vi.fn(actual.openSync) };
});

// The JS-runtime-debugger / network blueprints build a real LogFileWriter,
// whose constructor mkdir -p's os.homedir()/.argent/tmp. Keep that out of the
// developer's real home.
scopeTempHome("argent-metro-teardown-log-home-");

let mockServer: http.Server;
let wss: WebSocketServer;
let mockPort: number;
let registry: Registry;
let appRunning = true;

const LOGICAL_ID = "logical-only-device";

function handleCDPMessage(ws: WebSocket, raw: string) {
  const { id } = JSON.parse(raw) as { id: number; method: string };
  ws.send(JSON.stringify({ id, result: {} }));
}

interface MockMetro {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
}

function startMockMetro(): Promise<MockMetro> {
  return new Promise((resolve) => {
    let port = 0;
    const server = http.createServer((req, res) => {
      if (req.url === "/status") {
        res.setHeader("X-React-Native-Project-Root", "/mock/project");
        res.end("packager-status:running");
        return;
      }
      if (req.url === "/json/list") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(
            appRunning
              ? [
                  {
                    id: "page-0",
                    title: "app (Test Device)",
                    description: "[C++ connection]",
                    webSocketDebuggerUrl: `ws://localhost:${port}/inspector/debug?device=${LOGICAL_ID}&page=1`,
                    deviceName: "Test Device",
                    reactNative: {
                      logicalDeviceId: LOGICAL_ID,
                      capabilities: { prefersFuseboxFrontend: true },
                    },
                  },
                ]
              : []
          )
        );
        return;
      }
      res.statusCode = 404;
      res.end("Not found");
    });

    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => ws.on("message", (raw) => handleCDPMessage(ws, raw.toString())));

    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as { port: number }).port;
      resolve({ server, wss, port });
    });
  });
}

function stopMockMetro(metro: MockMetro): Promise<void> {
  return new Promise((resolve) => metro.wss.close(() => metro.server.close(() => resolve())));
}

beforeAll(async () => {
  ({ server: mockServer, wss, port: mockPort } = await startMockMetro());

  registry = new Registry();
  registry.registerBlueprint(jsRuntimeDebuggerBlueprint);
  registry.registerTool(debuggerConnectTool);
  registry.registerTool(createDebuggerLogRegistryTool(registry));
});

afterAll(async () => {
  await registry.dispose();
  await stopMockMetro({ server: mockServer, wss, port: mockPort });
});

beforeEach(async () => {
  // The registry caches the service, so a session a previous case left
  // connected would be reused — carrying its entry count into the next case.
  await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${LOGICAL_ID}`).catch(() => {});
  __resetReapedSessionsForTesting();
  appRunning = true;
});

async function connectAndCapture(deviceId: string, entries: number): Promise<string> {
  await registry.invokeTool("debugger-connect", { port: mockPort, device_id: deviceId });
  const urn = `JsRuntimeDebugger:${mockPort}:${deviceId}`;
  const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
  for (let i = 0; i < entries; i++) {
    api.logWriter.write({
      id: i,
      timestamp: new Date(1710000000000 + i * 1000).toISOString(),
      level: "log",
      message: `captured ${i}`,
    });
  }
  expect(api.logWriter.getStats().totalEntries).toBe(entries);
  return urn;
}

describe("a debugger session reaped by stop-all-simulator-servers", () => {
  it("says the console history was deleted rather than reporting a silent app", async () => {
    const urn = await connectAndCapture(LOGICAL_ID, 60);
    const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);

    // Exactly what the teardown does to this device's debugger.
    await registry.disposeService(urn);
    expect(fs.existsSync(api.logWriter.getFilePath())).toBe(false);

    // The registry reconnects transparently — a brand new writer over a new
    // file. The count really is 0; the question is whether anything says why.
    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { totalEntries: number; note?: string };

    expect(result.totalEntries).toBe(0);
    expect(result.note).toBeDefined();
    expect(result.note).toContain("60 captured console entries");
    expect(result.note).toContain("the log file is deleted on teardown");
    expect(result.note).not.toContain("no log file held them");
    expect(result.note).toContain("stop-all-simulator-servers");
    expect(result.note).toContain("torn down");
  });

  it("stays silent when the previous session had captured nothing", async () => {
    // A teardown that destroyed no history has nothing to explain, and saying
    // otherwise would make every empty registry look like a lost one.
    await registry.invokeTool("debugger-connect", { port: mockPort, device_id: LOGICAL_ID });
    await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${LOGICAL_ID}`);

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { totalEntries: number; note?: string };

    expect(result.totalEntries).toBe(0);
    expect(result.note).toBeUndefined();
  });

  it("reports the loss even when the reconnected runtime replayed logs of its own", async () => {
    const urn = await connectAndCapture(LOGICAL_ID, 5);
    await registry.disposeService(urn);
    // The read reconnects without debugger-connect, and the runtime replays
    // its buffer (or a relaunched app's startup logs) to the new session.
    const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
    for (const message of ["Running app", "launch warning", "replayed"]) {
      api.logWriter.write({ id: 0, timestamp: new Date().toISOString(), level: "log", message });
    }

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { totalEntries: number; note?: string };

    expect(result.totalEntries).toBe(3);
    expect(result.note).toContain("5 captured console entries");
    expect(result.note).toContain("torn down");
    expect(result.note).toContain("holds only what the runtime replayed or logged since");
  });

  it("reports the loss once, not on every later empty read", async () => {
    const urn = await connectAndCapture(LOGICAL_ID, 12);
    await registry.disposeService(urn);

    const first = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { note?: string };
    const second = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { note?: string };

    expect(first.note).toBeDefined();
    expect(second.note).toBeUndefined();
  });

  it("is dropped by an explicit debugger-connect, which starts a capture of its own", async () => {
    // From an explicit connect on, the capture is this session's own, so empty
    // honestly means nothing has been logged since. Same discipline as the
    // screen-recording and native-profiler starts.
    const urn = await connectAndCapture(LOGICAL_ID, 40);
    await registry.disposeService(urn);

    const connect = (await registry.invokeTool("debugger-connect", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { note?: string };

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { totalEntries: number; note?: string };

    expect(connect.note).toBeUndefined();
    expect(result.totalEntries).toBe(0);
    expect(result.note).toBeUndefined();
  });

  it("keeps the note with its own Metro when two apps on one device use two ports", async () => {
    const other = await startMockMetro();
    try {
      await connectAndCapture(LOGICAL_ID, 4);
      await registry.invokeTool("debugger-connect", { port: other.port, device_id: LOGICAL_ID });
      const otherUrn = `JsRuntimeDebugger:${other.port}:${LOGICAL_ID}`;
      const otherApi = await registry.resolveService<JsRuntimeDebuggerApi>(otherUrn);
      otherApi.logWriter.write({
        id: 0,
        timestamp: new Date().toISOString(),
        level: "log",
        message: "b",
      });
      await registry.disposeService(otherUrn);

      const healthy = (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: LOGICAL_ID,
      })) as { totalEntries: number; note?: string };
      const reaped = (await registry.invokeTool("debugger-log-registry", {
        port: other.port,
        device_id: LOGICAL_ID,
      })) as { note?: string };
      await registry.disposeService(otherUrn);

      expect(healthy.totalEntries).toBe(4);
      expect(healthy.note).toBeUndefined();
      expect(reaped.note).toContain("1 captured console entry");
      expect(reaped.note).toContain(`for device ${LOGICAL_ID} `);
    } finally {
      await stopMockMetro(other);
    }
  });

  describe("when the connect id and the logicalDeviceId differ", () => {
    // Every case above connects with LOGICAL_ID (the Chromium/Vega shape). On
    // iOS/Android the caller connects with a udid/serial and Metro echoes its
    // own logical id, so the disposer files one breadcrumb under both ids.
    const CONNECT_ID = "00000000-0000-0000-0000-0000000000ab";

    beforeEach(async () => {
      await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${CONNECT_ID}`).catch(() => {});
      __resetReapedSessionsForTesting();
    });

    // A live CONNECT_ID session keeps LOGICAL_ID aliased onto it for later cases.
    afterEach(async () => {
      await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${CONNECT_ID}`).catch(() => {});
    });

    it("explains the loss whichever of the two ids the read uses", async () => {
      const urn = await connectAndCapture(CONNECT_ID, 29);
      const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
      // The premise: this really is the two-id shape, so both keys get written.
      expect(api.logicalDeviceId).toBe(LOGICAL_ID);
      expect(api.logicalDeviceId).not.toBe(CONNECT_ID);
      await registry.disposeService(urn);

      const viaConnectId = (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: CONNECT_ID,
      })) as { totalEntries: number; note?: string };

      expect(viaConnectId.totalEntries).toBe(0);
      expect(viaConnectId.note).toContain("29 captured console entries");
    });

    it("spends BOTH breadcrumbs on that one read, so no copy outlives the event", async () => {
      // The read consumed one key and left the other, so a later unrelated
      // empty read — a fresh session that genuinely logged nothing — collected
      // the leftover and blamed a teardown that had already been explained.
      const urn = await connectAndCapture(CONNECT_ID, 7);
      await registry.disposeService(urn);

      const first = (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: CONNECT_ID,
      })) as { note?: string };
      expect(first.note).toBeDefined();

      // The other spelling of the same device, and the same spelling again:
      // neither may still be holding a copy of that one teardown.
      const viaLogicalId = (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: LOGICAL_ID,
      })) as { note?: string };
      const again = (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: CONNECT_ID,
      })) as { note?: string };

      expect(viaLogicalId.note).toBeUndefined();
      expect(again.note).toBeUndefined();
    });

    it("drops BOTH breadcrumbs on an explicit connect, under either spelling", async () => {
      const urn = await connectAndCapture(CONNECT_ID, 11);
      await registry.disposeService(urn);

      await registry.invokeTool("debugger-connect", { port: mockPort, device_id: CONNECT_ID });

      for (const device_id of [CONNECT_ID, LOGICAL_ID]) {
        const result = (await registry.invokeTool("debugger-log-registry", {
          port: mockPort,
          device_id,
        })) as { note?: string };
        expect(result.note).toBeUndefined();
      }
    });
  });
});

describe("a debugger session whose app crashed", () => {
  async function crash(urn: string): Promise<string> {
    const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
    appRunning = false;
    for (const ws of wss.clients) ws.terminate();
    await vi.waitFor(() =>
      expect(registry.getSnapshot().services.get(urn)?.state).toBe(ServiceState.ERROR)
    );
    return api.logWriter.getFilePath();
  }

  it("keeps the log file and names it on the not-connected read", async () => {
    const file = await crash(await connectAndCapture(LOGICAL_ID, 3));

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { status: string; note?: string };

    expect(result.status).toBe("not_connected");
    expect(fs.readFileSync(file, "utf-8")).toContain("captured 2");
    expect(result.note).toContain(`kept at ${file}`);
    expect(result.note).not.toContain("stop-all-simulator-servers");
  });

  it("names no log file when its file was removed before the crash", async () => {
    const urn = await connectAndCapture(LOGICAL_ID, 3);
    const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
    fs.rmSync(api.logWriter.getFilePath(), { force: true });
    await crash(urn);

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { status: string; note?: string };

    expect(result.status).toBe("not_connected");
    expect(result.note).toContain("3 captured console entries went with it: no log file");
    expect(result.note).not.toContain("kept at");
  });

  it("names the kept file on the next debugger-connect", async () => {
    const file = await crash(await connectAndCapture(LOGICAL_ID, 3));
    appRunning = true;

    const result = (await registry.invokeTool("debugger-connect", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { note?: string };

    expect(result.note).toContain(`kept at ${file}`);
  });

  it("names the kept file even when the relaunched app has logged since", async () => {
    const file = await crash(await connectAndCapture(LOGICAL_ID, 3));
    appRunning = true;
    // The next debugger call reconnects without debugger-connect, and the
    // relaunched runtime replays its own startup logs to the new session.
    const api = await registry.resolveService<JsRuntimeDebuggerApi>(
      `JsRuntimeDebugger:${mockPort}:${LOGICAL_ID}`
    );
    for (const message of ["Running app", "launch warning"]) {
      api.logWriter.write({ id: 0, timestamp: new Date().toISOString(), level: "log", message });
    }

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { status: string; totalEntries: number; note?: string };

    expect(result.status).toBe("connected");
    expect(result.totalEntries).toBe(2);
    expect(result.note).toContain(`kept at ${file}`);
  });

  it("names the kept file to a read by the logicalDeviceId of a udid connect", async () => {
    const CONNECT_ID = "00000000-0000-0000-0000-0000000000ab";
    await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${CONNECT_ID}`).catch(() => {});
    const file = await crash(await connectAndCapture(CONNECT_ID, 3));

    const result = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: LOGICAL_ID,
    })) as { status: string; note?: string };

    expect(result.status).toBe("not_connected");
    expect(result.note).toContain(`kept at ${file}`);
  });

  it("reports the crash once when the connect id and the logicalDeviceId differ", async () => {
    const CONNECT_ID = "00000000-0000-0000-0000-0000000000ab";
    await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${CONNECT_ID}`).catch(() => {});
    const file = await crash(await connectAndCapture(CONNECT_ID, 3));

    const first = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: CONNECT_ID,
    })) as { status: string; note?: string };
    expect(first.status).toBe("not_connected");
    expect(first.note).toContain(`kept at ${file}`);

    appRunning = true;
    const emptyRead = (await registry.invokeTool("debugger-log-registry", {
      port: mockPort,
      device_id: CONNECT_ID,
    })) as { status: string; note?: string };
    const reconnect = (await registry.invokeTool("debugger-connect", {
      port: mockPort,
      device_id: CONNECT_ID,
    })) as { note?: string };

    expect(emptyRead.status).toBe("connected");
    expect(emptyRead.note).toBeUndefined();
    expect(reconnect.note).toBeUndefined();
    await registry.disposeService(`JsRuntimeDebugger:${mockPort}:${CONNECT_ID}`);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a debugger session that cannot write its log file",
  () => {
    const argentDir = () => path.join(os.homedir(), ".argent");

    function makeArgentUnwritable() {
      fs.rmSync(path.join(argentDir(), "tmp"), { recursive: true, force: true });
      fs.mkdirSync(argentDir(), { recursive: true });
      fs.chmodSync(argentDir(), 0o500);
    }

    afterEach(() => {
      fs.chmodSync(argentDir(), 0o700);
    });

    async function readRegistry() {
      return (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: LOGICAL_ID,
      })) as { status: string; file: string; totalEntries: number; note?: string };
    }

    it("connects, and the registry says its log file does not exist and how to get one", async () => {
      makeArgentUnwritable();
      await connectAndCapture(LOGICAL_ID, 2);

      const result = await readRegistry();

      expect(result.status).toBe("connected");
      expect(result.totalEntries).toBe(2);
      expect(fs.existsSync(result.file)).toBe(false);
      expect(result.note).toContain(`No log file exists at ${result.file}`);
      expect(result.note).toContain(`stop-all-simulator-servers with devices: ["${LOGICAL_ID}"]`);
    });

    it("names a full disk alongside permissions when the log file could not be created", async () => {
      // A full APFS disk refuses the open itself with ENOSPC.
      vi.mocked(fs.openSync).mockImplementation(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device, open"), {
          code: "ENOSPC",
        });
      });
      try {
        await connectAndCapture(LOGICAL_ID, 2);
      } finally {
        vi.mocked(fs.openSync).mockReset();
      }

      const result = await readRegistry();

      expect(fs.existsSync(result.file)).toBe(false);
      expect(result.note).toBe(
        `No log file exists at ${result.file}, so there is nothing to grep: the counts, clusters and { entries } are all that was captured. ` +
          `Usually the disk was full or ${path.join(argentDir(), "tmp")} was not writable when this session started (if root owns ${argentDir()}: sudo chown -R "$USER" "${argentDir()}"). ` +
          `Only a new debugger session gets a file: once that is fixed, call stop-all-simulator-servers with devices: ["${LOGICAL_ID}"], then debugger-connect again.`
      );
    });

    it("names the session's connect id in the recovery scope when read by its logical id", async () => {
      const CONNECT_ID = "00000000-0000-0000-0000-0000000000ab";
      makeArgentUnwritable();
      const urn = await connectAndCapture(CONNECT_ID, 2);

      const result = await readRegistry();

      expect(result.note).toContain(`stop-all-simulator-servers with devices: ["${CONNECT_ID}"]`);
      await registry.disposeService(urn);
    });

    it("says a crashed session's entries were in no log file, not that one was kept", async () => {
      makeArgentUnwritable();
      const urn = await connectAndCapture(LOGICAL_ID, 3);
      appRunning = false;
      for (const ws of wss.clients) ws.terminate();
      await vi.waitFor(() =>
        expect(registry.getSnapshot().services.get(urn)?.state).toBe(ServiceState.ERROR)
      );

      const result = await readRegistry();

      expect(result.status).toBe("not_connected");
      expect(result.note).toContain("lost its connection");
      expect(result.note).toContain("3 captured console entries went with it: no log file");
      expect(result.note).not.toContain("kept at");
    });

    it("says a crashed session whose log writes all failed kept no log file", async () => {
      // A full disk: the file opens, then every write throws.
      vi.mocked(fs.writeSync).mockImplementation(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      });
      const urn = await connectAndCapture(LOGICAL_ID, 3);
      appRunning = false;
      for (const ws of wss.clients) ws.terminate();
      await vi.waitFor(() =>
        expect(registry.getSnapshot().services.get(urn)?.state).toBe(ServiceState.ERROR)
      );
      vi.mocked(fs.writeSync).mockReset();

      const result = await readRegistry();

      expect(result.note).toContain("3 captured console entries went with it: no log file");
      expect(result.note).not.toContain("kept at");
    });

    it("says a live session's log file holds none of its entries when every write failed", async () => {
      vi.mocked(fs.writeSync).mockImplementation(() => {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      });
      try {
        await connectAndCapture(LOGICAL_ID, 3);
      } finally {
        vi.mocked(fs.writeSync).mockReset();
      }

      const result = await readRegistry();

      expect(result.status).toBe("connected");
      expect(fs.statSync(result.file).size).toBe(0);
      expect(result.note).toContain(
        `The log file at ${result.file} holds none of the 3 captured entries`
      );
    });

    /** The disk fills partway: entries before `captured <from>` reach the file, the rest throw. */
    async function failWritesFrom(from: number) {
      const real = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(fs.writeSync).mockImplementation(((fd: number, buf: Buffer) => {
        if (Number(/captured (\d+)/.exec(String(buf))?.[1]) >= from) {
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC",
          });
        }
        return real.writeSync(fd, buf);
      }) as typeof fs.writeSync);
    }

    it("says a live session's log file holds only the entries written before writes failed", async () => {
      await failWritesFrom(2);
      try {
        await connectAndCapture(LOGICAL_ID, 3);
      } finally {
        vi.mocked(fs.writeSync).mockReset();
      }

      const result = await readRegistry();

      expect(result.status).toBe("connected");
      expect(result.totalEntries).toBe(3);
      expect(fs.readFileSync(result.file, "utf-8").trim().split("\n")).toHaveLength(2);
      expect(result.note).toContain(
        `The log file at ${result.file} holds only 2 of the 3 captured entries`
      );
    });

    it("says a crashed session's kept log file holds only the entries written to it", async () => {
      await failWritesFrom(2);
      const urn = await connectAndCapture(LOGICAL_ID, 3);
      appRunning = false;
      for (const ws of wss.clients) ws.terminate();
      await vi.waitFor(() =>
        expect(registry.getSnapshot().services.get(urn)?.state).toBe(ServiceState.ERROR)
      );
      vi.mocked(fs.writeSync).mockReset();

      const result = await readRegistry();

      expect(result.note).toMatch(
        /The log file with 2 of its 3 captured console entries is kept at/
      );
    });

    it("adds no file note once every entry reached the log file", async () => {
      await connectAndCapture(LOGICAL_ID, 3);

      const result = await readRegistry();

      expect(fs.statSync(result.file).size).toBeGreaterThan(0);
      expect(result.note).toBeUndefined();
    });

    it("keeps the reaped-session explanation alongside the missing-file one", async () => {
      const urn = await connectAndCapture(LOGICAL_ID, 7);
      await registry.disposeService(urn);
      makeArgentUnwritable();

      const result = await readRegistry();

      expect(result.totalEntries).toBe(0);
      expect(result.note).toContain("7 captured console entries");
      expect(result.note).toContain(`No log file exists at ${result.file}`);
    });
  }
);

describe("debugger-log-registry entries", () => {
  type EntriesResult = { entries: Array<{ id: number; level: string }> };
  const readEntries = async (params: object) =>
    (
      (await registry.invokeTool("debugger-log-registry", {
        port: mockPort,
        device_id: LOGICAL_ID,
        ...params,
      })) as EntriesResult
    ).entries.map((e) => e.id);

  it("returns no entries for a connected session that has logged nothing", async () => {
    await connectAndCapture(LOGICAL_ID, 0);

    expect(await readEntries({})).toEqual([]);
  });

  it("returns the newest entries, honouring tail and levels", async () => {
    const urn = await connectAndCapture(LOGICAL_ID, 30);

    expect(await readEntries({})).toEqual(Array.from({ length: 20 }, (_, i) => i + 10));
    expect(await readEntries({ tail: "3" })).toEqual([27, 28, 29]);

    const api = await registry.resolveService<JsRuntimeDebuggerApi>(urn);
    api.logWriter.write({
      id: 30,
      timestamp: new Date(1710000030000).toISOString(),
      level: "error",
      message: "boom",
    });
    api.logWriter.write({
      id: 31,
      timestamp: new Date(1710000031000).toISOString(),
      level: "log",
      message: "after",
    });
    expect(await readEntries({ levels: ["error"] })).toEqual([30]);
  });
});
