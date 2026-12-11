import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import { TypedEventEmitter } from "@argent/registry";
import {
  chromiumJsRuntimeDebuggerBlueprint,
  chromiumJsRuntimeDebuggerRef,
  CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE,
} from "../src/blueprints/chromium-js-runtime-debugger";
import { resolveDevice } from "../src/utils/device-info";
import type { ChromiumCdpApi } from "../src/blueprints/chromium-cdp";
import type { CDPClientEvents } from "../src/utils/debugger/cdp-client";
import { takeReapedSession, __resetReapedSessionsForTesting } from "../src/utils/reaped-sessions";
import { readLogFile } from "./helpers/read-log-file";
import { scopeTempHome } from "./helpers/temp-home";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, writeSync: vi.fn(actual.writeSync) };
});

// The JS-runtime-debugger / network blueprints build a real LogFileWriter,
// whose constructor mkdir -p's os.homedir()/.argent/tmp. Keep that out of the
// developer's real home.
scopeTempHome("argent-chromium-jsdbg-home-");

function makeFakeChromiumCdpApi(): {
  api: ChromiumCdpApi;
  events: TypedEventEmitter<CDPClientEvents>;
  sendSpy: ReturnType<typeof vi.fn>;
  addBindingSpy: ReturnType<typeof vi.fn>;
  tab: { targetId: string };
} {
  const events = new TypedEventEmitter<CDPClientEvents>();
  const sendSpy = vi.fn().mockResolvedValue({});
  const addBindingSpy = vi.fn().mockResolvedValue(undefined);
  const cdp = {
    events,
    isConnected: () => true,
    send: sendSpy,
    evaluate: vi.fn().mockResolvedValue(null),
    addBinding: addBindingSpy,
    getLoadedScripts: () => new Map(),
    getEnabledDomains: () => new Set<string>(),
  };
  // Cast through unknown: the blueprint only touches `cdp`, `port`, the
  // active tab id and the events the test exercises, so a partial fake is fine.
  const tab = { targetId: "tab-a" };
  const api = {
    port: 19222,
    cdp,
    server: { tabs: { activeTargetId: () => tab.targetId } },
  } as unknown as ChromiumCdpApi;
  return { api, events, sendSpy, addBindingSpy, tab };
}

describe("ChromiumJsRuntimeDebugger blueprint", () => {
  const chromiumDevice = resolveDevice("chromium-cdp-19222");

  it("namespace + URN + ref are stable", () => {
    expect(CHROMIUM_JS_RUNTIME_DEBUGGER_NAMESPACE).toBe("ChromiumJsRuntimeDebugger");
    expect(chromiumJsRuntimeDebuggerBlueprint.namespace).toBe("ChromiumJsRuntimeDebugger");
    expect(chromiumJsRuntimeDebuggerBlueprint.getURN("chromium-cdp-9222")).toBe(
      "ChromiumJsRuntimeDebugger:chromium-cdp-9222"
    );
    const ref = chromiumJsRuntimeDebuggerRef(chromiumDevice);
    expect(ref.urn).toBe("ChromiumJsRuntimeDebugger:chromium-cdp-19222");
    expect(ref.options.device).toEqual(chromiumDevice);
  });

  it("declares ChromiumCdp as its dep so the registry resolves the page session first", () => {
    const deps = chromiumJsRuntimeDebuggerBlueprint.getDependencies!("chromium-cdp-19222");
    expect(deps).toEqual({ chromium: "ChromiumCdp:chromium-cdp-19222" });
  });

  it("factory rejects without options.device", async () => {
    await expect(
      chromiumJsRuntimeDebuggerBlueprint.factory(
        { chromium: makeFakeChromiumCdpApi().api },
        "chromium-cdp-19222",
        undefined
      )
    ).rejects.toThrow(/requires a resolved DeviceInfo/);
  });

  it("factory rejects when options.device.id disagrees with the payload", async () => {
    await expect(
      chromiumJsRuntimeDebuggerBlueprint.factory(
        { chromium: makeFakeChromiumCdpApi().api },
        "chromium-cdp-19222",
        { device: resolveDevice("chromium-cdp-9999") }
      )
    ).rejects.toThrow(/payload .* does not match/);
  });

  it("factory: produces a JsRuntimeDebuggerApi-shaped object and subscribes to consoleAPICalled", async () => {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    try {
      expect(instance.api.port).toBe(19222);
      expect(instance.api.projectRoot).toBe("");
      expect(instance.api.logicalDeviceId).toBe("chromium-cdp-19222");
      expect(instance.api.isNewDebugger).toBe(true);
      expect(instance.api.cdp).toBe(fake.api.cdp);
      // sourceResolver / sourceMaps stubs exist (only used by locked-out
      // inspect-element, but the type contract must hold).
      expect(typeof instance.api.sourceResolver.symbolicate).toBe("function");
      expect(typeof instance.api.sourceMaps.waitForPending).toBe("function");
      await expect(instance.api.sourceMaps.waitForPending()).resolves.toBeUndefined();

      fake.events.emit("consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "hello" }],
        timestamp: Date.now(),
        stackTrace: {
          callFrames: [
            { functionName: "f", url: "http://localhost/app.js", lineNumber: 7, columnNumber: 0 },
          ],
        },
      });
      fake.events.emit("consoleAPICalled", {
        type: "warning",
        args: [{ type: "string", value: "careful" }],
        timestamp: Date.now(),
      });
      const logged = readLogFile(instance.api.logWriter);
      expect(logged.map(({ id, level }) => [id, level])).toEqual([
        [0, "LOG"],
        [1, "WARNING"],
      ]);
      expect(logged[0].message).toBe("hello");
      expect(logged[0].source).toBe("app.js:7");

      // Binding is registered best-effort so future tools using
      // evaluateWithBinding don't need their own setup.
      expect(fake.addBindingSpy).toHaveBeenCalledWith("__argent_callback");
    } finally {
      await instance.dispose();
    }
  });

  it("factory opens no listening socket of its own", async () => {
    const listening = () =>
      process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
    const before = listening();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: makeFakeChromiumCdpApi().api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    try {
      expect(listening()).toBe(before);
    } finally {
      await instance.dispose();
    }
  });

  it("dispose unsubscribes from the underlying CDP — events do NOT keep firing", async () => {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    const write = vi.spyOn(instance.api.logWriter, "write");
    await instance.dispose();
    fake.events.emit("consoleAPICalled", {
      type: "log",
      args: [{ type: "string", value: "after-dispose" }],
      timestamp: Date.now(),
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("dispose leaves a reaped-session breadcrumb when it deletes captured history", async () => {
    // `debugger-log-registry` documents itself as working against Hermes AND
    // V8, and promises that an empty registry with no `note` means the app
    // logged nothing. `logWriter.close()` here unlinks the log file, and since
    // ChromiumJsRuntimeDebugger joined DEVICE_OWNED_NAMESPACES a
    // stop-all-simulator-servers (or a stop-simulator-server cascading through
    // ChromiumCdp) routinely triggers this dispose. Without the breadcrumb the
    // promise is false on V8: destroyed history reads as a silent app.
    __resetReapedSessionsForTesting();
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    for (let i = 0; i < 18; i++) {
      instance.api.logWriter.write({
        id: i,
        timestamp: new Date(1710000000000 + i * 1000).toISOString(),
        level: "log",
        message: `captured ${i}`,
      });
    }
    await instance.dispose();

    const reaped = takeReapedSession("js-runtime-debugger", "chromium-cdp-19222");
    expect(reaped).toBeDefined();
    expect(reaped!.salvage).toContain("18 captured console entries");
    expect(reaped!.salvage).toContain("the log file is deleted on teardown");
    expect(reaped!.salvage).not.toContain("no log file held them");
    expect(fs.existsSync(instance.api.logWriter.getFilePath())).toBe(false);
  });

  it("dispose after the CDP socket dropped keeps the log file and names it", async () => {
    __resetReapedSessionsForTesting();
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    instance.api.logWriter.write({
      id: 0,
      timestamp: new Date(1710000000000).toISOString(),
      level: "error",
      message: "before the crash",
    });
    (fake.api.cdp as { isConnected: () => boolean }).isConnected = () => false;
    await instance.dispose();

    const file = instance.api.logWriter.getFilePath();
    expect(fs.readFileSync(file, "utf-8")).toContain("before the crash");
    const reaped = takeReapedSession("js-runtime-debugger", "chromium-cdp-19222");
    expect(reaped!.connectionLost).toBe(true);
    expect(reaped!.salvage).toContain(`kept at ${file}`);
  });

  it("dispose after the CDP socket dropped names no log file when there is none", async () => {
    __resetReapedSessionsForTesting();
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    instance.api.logWriter.write({
      id: 0,
      timestamp: new Date(1710000000000).toISOString(),
      level: "error",
      message: "before the crash",
    });
    fs.rmSync(instance.api.logWriter.getFilePath(), { force: true });
    (fake.api.cdp as { isConnected: () => boolean }).isConnected = () => false;
    await instance.dispose();

    const reaped = takeReapedSession("js-runtime-debugger", "chromium-cdp-19222");
    expect(reaped!.connectionLost).toBe(true);
    expect(reaped!.salvage).toContain("no log file held them");
    expect(reaped!.salvage).not.toContain("kept at");
  });

  it("dispose after the CDP socket dropped keeps no file that every write failed to fill", async () => {
    __resetReapedSessionsForTesting();
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    vi.mocked(fs.writeSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    });
    instance.api.logWriter.write({
      id: 0,
      timestamp: new Date(1710000000000).toISOString(),
      level: "error",
      message: "before the crash",
    });
    (fake.api.cdp as { isConnected: () => boolean }).isConnected = () => false;
    await instance.dispose();

    const reaped = takeReapedSession("js-runtime-debugger", "chromium-cdp-19222");
    expect(reaped!.salvage).toContain("no log file held them");
    expect(reaped!.salvage).not.toContain("kept at");
  });

  it("dispose after the CDP socket dropped says how many entries the kept file holds", async () => {
    __resetReapedSessionsForTesting();
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    for (let id = 0; id < 3; id++) {
      if (id > 0) {
        vi.mocked(fs.writeSync).mockImplementationOnce(() => {
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC",
          });
        });
      }
      instance.api.logWriter.write({
        id,
        timestamp: new Date(1710000000000).toISOString(),
        level: "error",
        message: `entry ${id}`,
      });
    }
    (fake.api.cdp as { isConnected: () => boolean }).isConnected = () => false;
    await instance.dispose();

    const reaped = takeReapedSession("js-runtime-debugger", "chromium-cdp-19222");
    expect(reaped!.salvage).toContain(
      `The log file with 1 of its 3 captured console entries is kept at ${instance.api.logWriter.getFilePath()}`
    );
  });

  it("dispose leaves NO breadcrumb when there was no history to lose", async () => {
    // A dispose of a session that captured nothing destroyed nothing, and
    // claiming otherwise would make every empty registry look like a lost one.
    __resetReapedSessionsForTesting();
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    await instance.dispose();
    expect(takeReapedSession("js-runtime-debugger", "chromium-cdp-19222")).toBeUndefined();
  });

  it("dispose does NOT disconnect the underlying CDP — that belongs to ChromiumCdp", async () => {
    const fake = makeFakeChromiumCdpApi();
    // Track whether anything calls disconnect on the cdp.
    const disconnect = vi.fn();
    (fake.api.cdp as unknown as { disconnect: typeof disconnect }).disconnect = disconnect;
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    await instance.dispose();
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("cdp.disconnected → events.terminated propagation, with the original error preserved", async () => {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    try {
      const terminated: Array<Error | undefined> = [];
      instance.events.on("terminated", (err) => terminated.push(err));
      const cause = new Error("websocket closed by peer");
      fake.events.emit("disconnected", cause);
      expect(terminated).toHaveLength(1);
      expect(terminated[0]).toBe(cause);
    } finally {
      await instance.dispose();
    }
  });

  it("cdp.disconnected with no error still emits a terminated event with a synthetic Error", async () => {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    try {
      const terminated: Array<Error | undefined> = [];
      instance.events.on("terminated", (err) => terminated.push(err));
      fake.events.emit("disconnected", undefined);
      expect(terminated).toHaveLength(1);
      expect(terminated[0]).toBeInstanceOf(Error);
      expect((terminated[0] as Error).message).toMatch(/Chromium CDP disconnected/);
    } finally {
      await instance.dispose();
    }
  });

  it("dispose detaches the disconnected listener — no terminated emission after dispose", async () => {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    const terminated: unknown[] = [];
    instance.events.on("terminated", (err) => terminated.push(err));
    await instance.dispose();
    fake.events.emit("disconnected", new Error("late"));
    expect(terminated).toHaveLength(0);
  });

  it("a non-finite consoleAPICalled.timestamp is coerced — entry is captured, not silently dropped", async () => {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    try {
      const before = Date.now();
      fake.events.emit("consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "nan-test" }],
        timestamp: Number.NaN,
      });
      const after = Date.now();
      const logged = readLogFile(instance.api.logWriter);
      expect(logged).toHaveLength(1);
      expect(logged[0].message).toBe("nan-test");
      // Coerced to Date.now(), so it lands within the call window.
      const loggedAt = Date.parse(logged[0].timestamp);
      expect(loggedAt).toBeGreaterThanOrEqual(before);
      expect(loggedAt).toBeLessThanOrEqual(after);
    } finally {
      await instance.dispose();
    }
  });

  async function captureLogs() {
    const fake = makeFakeChromiumCdpApi();
    const instance = await chromiumJsRuntimeDebuggerBlueprint.factory(
      { chromium: fake.api },
      "chromium-cdp-19222",
      { device: chromiumDevice }
    );
    const write = vi.spyOn(instance.api.logWriter, "write");
    const received = () =>
      write.mock.results
        .filter((r) => r.type === "return")
        .map((r) => {
          const { level, message } = r.value as { level: string; message: string };
          return { level, message };
        });
    return { fake, instance, write, received };
  }

  it("records a failed load from Log.entryAdded with its URL first", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      fake.events.emit("event", "Log.entryAdded", {
        entry: {
          source: "network",
          level: "error",
          text: "Failed to load resource: the server responded with a status of 500 (Internal Server Error)",
          url: "http://127.0.0.1/missing.png",
          timestamp: 1710000000000.5,
        },
      });
      expect(received()).toEqual([
        {
          level: "error",
          message:
            "http://127.0.0.1/missing.png Failed to load resource: the server responded with a status of 500 (Internal Server Error)",
        },
      ]);
    } finally {
      await instance.dispose();
    }
  });

  describe("with a secret exposed to argent", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("puts the secret placeholder in place of its value in a browser message", async () => {
      vi.stubEnv("ARGENT_SECRET_APIKEY", "zq7SECRETval991");
      const { fake, instance, received } = await captureLogs();
      try {
        fake.events.emit("event", "Log.entryAdded", {
          entry: {
            source: "network",
            level: "error",
            text: "Failed to load resource: the server responded with a status of 404 (Not Found)",
            url: "http://127.0.0.1/api?api_key=zq7SECRETval991",
            timestamp: 1710000000000.5,
          },
        });
        expect(received()[0].message).toContain("api_key={{secret:APIKEY}}");
        expect(readLogFile(instance.api.logWriter)[0].message).not.toContain("zq7SECRETval991");
      } finally {
        await instance.dispose();
      }
    });

    it("keeps the secret out of a browser message's stack in the written entry and the log file", async () => {
      vi.stubEnv("ARGENT_SECRET_APIKEY", "zq7SECRETval991");
      const { fake, instance, write } = await captureLogs();
      try {
        fake.events.emit("event", "Log.entryAdded", {
          entry: {
            source: "javascript",
            level: "warning",
            text: "Deprecated API",
            timestamp: 1710000000000.5,
            stackTrace: {
              callFrames: [
                {
                  functionName: "load",
                  url: "http://127.0.0.1/app.js?api_key=zq7SECRETval991",
                  lineNumber: 3,
                  columnNumber: 1,
                  scriptId: "1",
                },
              ],
            },
          },
        });
        expect(write).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(write.mock.calls)).not.toContain("zq7SECRETval991");
        const file = fs.readFileSync(instance.api.logWriter.getFilePath(), "utf8");
        expect(file).toContain("Deprecated API");
        expect(file).not.toContain("zq7SECRETval991");
      } finally {
        await instance.dispose();
      }
    });

    it("drops the replay of a browser message after the secrets change", async () => {
      const { fake, instance, received } = await captureLogs();
      try {
        const failedLoad = () =>
          fake.events.emit("event", "Log.entryAdded", {
            entry: {
              source: "network",
              level: "error",
              text: "Failed to load resource",
              url: "http://127.0.0.1/api?api_key=zq7SECRETval991",
              timestamp: 1710000000000.5,
            },
          });
        failedLoad();
        vi.stubEnv("ARGENT_SECRET_APIKEY", "zq7SECRETval991");
        fake.events.emit("connected");
        failedLoad();
        expect(received()).toHaveLength(1);
      } finally {
        await instance.dispose();
      }
    });

    it("redacts secrets from Runtime.consoleAPICalled messages and source paths without percent-encoding placeholders", async () => {
      vi.stubEnv("ARGENT_SECRET_APIKEY", "zq7SECRETval991");
      const { fake, instance, received } = await captureLogs();
      try {
        fake.events.emit("consoleAPICalled", {
          type: "log",
          timestamp: 1710000001.5,
          args: [{ type: "string", value: "token=zq7SECRETval991" }],
          stackTrace: {
            description: "async fetch zq7SECRETval991",
            callFrames: [
              {
                functionName: "submit_zq7SECRETval991",
                url: "http://127.0.0.1/zq7SECRETval991/app.js?api_key=zq7SECRETval991",
                lineNumber: 12,
                columnNumber: 4,
                scriptId: "1",
              },
            ],
            parent: {
              callFrames: [
                {
                  functionName: "parentFn",
                  url: "http://127.0.0.1/parent.js?k=zq7SECRETval991",
                  lineNumber: 1,
                  columnNumber: 1,
                  scriptId: "2",
                },
              ],
            },
          },
        });
        expect(received()[0].message).toBe("token={{secret:APIKEY}}");
        const clusters = instance.api.logWriter.getClusters();
        expect(clusters[0]?.sourceFile).toBe("{{secret:APIKEY}}/app.js");
        const file = fs.readFileSync(instance.api.logWriter.getFilePath(), "utf8");
        expect(file).toContain("{{secret:APIKEY}}/app.js:12 | token={{secret:APIKEY}}");
        expect(file).not.toContain("%7B%7Bsecret:");
        expect(file).not.toContain("zq7SECRETval991");
      } finally {
        await instance.dispose();
      }
    });

    it("redacts secrets from Runtime.exceptionThrown messages and source paths", async () => {
      vi.stubEnv("ARGENT_SECRET_APIKEY", "zq7SECRETval991");
      const { fake, instance, received } = await captureLogs();
      try {
        fake.events.emit("event", "Runtime.exceptionThrown", {
          timestamp: 1710000002.5,
          exceptionDetails: {
            text: "Uncaught",
            exception: {
              type: "object",
              description: "Error: rejected zq7SECRETval991\n    at http://127.0.0.1/app.js:1:1",
            },
            stackTrace: {
              callFrames: [
                {
                  functionName: "auth",
                  url: "http://127.0.0.1/zq7SECRETval991/app.js?api_key=zq7SECRETval991",
                  lineNumber: 7,
                  columnNumber: 2,
                  scriptId: "2",
                },
              ],
            },
          },
        });
        expect(received()[0].message).toBe("Uncaught Error: rejected {{secret:APIKEY}}");
        expect(instance.api.logWriter.getClusters()[0]?.sourceFile).toBe(
          "{{secret:APIKEY}}/app.js"
        );
        const file = fs.readFileSync(instance.api.logWriter.getFilePath(), "utf8");
        expect(file).toContain(
          "{{secret:APIKEY}}/app.js:7 | Uncaught Error: rejected {{secret:APIKEY}}"
        );
        expect(file).not.toContain("zq7SECRETval991");
      } finally {
        await instance.dispose();
      }
    });

    it("redacts multiline secrets split by the first-line cut in Runtime.exceptionThrown", async () => {
      vi.stubEnv("ARGENT_SECRET_MULTI", "secret-line-1\nsecret-line-2");
      const { fake, instance, received } = await captureLogs();
      try {
        fake.events.emit("event", "Runtime.exceptionThrown", {
          timestamp: 1710000003.5,
          exceptionDetails: {
            text: "Uncaught",
            exception: {
              type: "object",
              description:
                "Error: secret-line-1\nsecret-line-2\n    at http://127.0.0.1/app.js:1:1",
            },
          },
        });
        expect(received()[0].message).toBe("Uncaught Error: {{secret:MULTI}}");
        const file = fs.readFileSync(instance.api.logWriter.getFilePath(), "utf8");
        expect(file).not.toContain("secret-line-1");
      } finally {
        await instance.dispose();
      }
    });
  });

  it("records uncaught errors and unhandled rejections from Runtime.exceptionThrown", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      fake.events.emit("event", "Runtime.exceptionThrown", {
        timestamp: 1710000000000.25,
        exceptionDetails: {
          text: "Uncaught",
          exception: { type: "object", description: "Error: boom\n    at http://x/app.js:1:1" },
        },
      });
      fake.events.emit("event", "Runtime.exceptionThrown", {
        timestamp: 1710000000001.25,
        exceptionDetails: {
          text: "Uncaught (in promise)",
          exception: { type: "string", value: "plain reason" },
        },
      });
      expect(received()).toEqual([
        { level: "error", message: "Uncaught Error: boom" },
        { level: "error", message: "Uncaught (in promise) plain reason" },
      ]);
    } finally {
      await instance.dispose();
    }
  });

  it("drops only as many copies of a message as the tab logged before it was selected again", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      const log = () =>
        fake.events.emit("consoleAPICalled", {
          type: "log",
          args: [{ type: "string", value: "same" }],
          timestamp: 1710000000000.125,
        });
      log();
      log();
      fake.events.emit("connected");
      log();
      log();
      fake.events.emit("domainEnabled", "Runtime");
      expect(received().map((r) => r.message)).toEqual(["same", "same"]);
      log();
      expect(received()).toHaveLength(3);
    } finally {
      await instance.dispose();
    }
  });

  it("records a live copy once the tab's Runtime.enable answers, even if fewer copies replayed", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      const log = () =>
        fake.events.emit("consoleAPICalled", {
          type: "log",
          args: [{ type: "string", value: "same" }],
          timestamp: 1710000000000.125,
        });
      log();
      log();
      log();
      fake.events.emit("connected");
      log();
      fake.events.emit("domainEnabled", "Runtime");
      log();
      expect(received()).toHaveLength(4);
    } finally {
      await instance.dispose();
    }
  });

  it("keeps a message another tab logged with the same timestamp", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      const log = () =>
        fake.events.emit("consoleAPICalled", {
          type: "log",
          args: [{ type: "string", value: "same" }],
          timestamp: 1710000000000.125,
        });
      log();
      fake.tab.targetId = "tab-b";
      fake.events.emit("connected");
      log();
      fake.tab.targetId = "tab-a";
      fake.events.emit("connected");
      log();
      expect(received()).toHaveLength(2);
    } finally {
      await instance.dispose();
    }
  });

  it("drops replayed Log.entryAdded and Runtime.exceptionThrown messages", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      const replayBoth = () => {
        fake.events.emit("event", "Log.entryAdded", {
          entry: { level: "error", text: "Failed to load resource", timestamp: 1710000000000.5 },
        });
        fake.events.emit("event", "Runtime.exceptionThrown", {
          timestamp: 1710000000000.75,
          exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom" } },
        });
      };
      replayBoth();
      fake.events.emit("connected");
      replayBoth();
      fake.events.emit("domainEnabled", "Runtime");
      fake.events.emit("domainEnabled", "Log");
      expect(received().map((r) => r.message)).toEqual([
        "Failed to load resource",
        "Uncaught Error: boom",
      ]);
    } finally {
      await instance.dispose();
    }
  });

  it("records every message that has no timestamp", async () => {
    const { fake, instance, received } = await captureLogs();
    try {
      const entry = { entry: { level: "warning", text: "no time" } };
      fake.events.emit("event", "Log.entryAdded", entry);
      fake.events.emit("event", "Log.entryAdded", entry);
      expect(received()).toEqual([
        { level: "warning", message: "no time" },
        { level: "warning", message: "no time" },
      ]);
    } finally {
      await instance.dispose();
    }
  });

  it("dispose stops recording browser messages", async () => {
    const { fake, instance, received } = await captureLogs();
    await instance.dispose();
    fake.events.emit("event", "Runtime.exceptionThrown", {
      timestamp: 1710000000000,
      exceptionDetails: { text: "Uncaught" },
    });
    expect(received()).toHaveLength(0);
  });
});
