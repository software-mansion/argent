import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFailureSignal, FAILURE_CODES, Registry } from "@argent/registry";
import {
  __resetAppWaitsForTesting,
  discoverMetro,
  waitInFullAfterAppLaunch,
} from "../../src/utils/debugger/discovery";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
});

function statusResponse(projectRoot: string) {
  return new Response("packager-status:running", {
    headers: { "X-React-Native-Project-Root": projectRoot },
  });
}

function targetsResponse(targets: unknown[]) {
  return new Response(JSON.stringify(targets), {
    headers: { "Content-Type": "application/json" },
  });
}

describe("discoverMetro", () => {
  it("discovers a running Metro server", async () => {
    const targets = [
      {
        id: "page1",
        title: "React Native",
        description: "some desc",
        webSocketDebuggerUrl: "ws://localhost:8081/inspector/debug?device=0&page=1",
        deviceName: "iPhone 16",
      },
    ];

    mockFetch
      .mockResolvedValueOnce(statusResponse("/Users/dev/myapp"))
      .mockResolvedValueOnce(targetsResponse(targets));

    const info = await discoverMetro(8081);
    expect(info.port).toBe(8081);
    expect(info.projectRoot).toBe("/Users/dev/myapp");
    expect(info.targets).toHaveLength(1);
    expect(info.targets[0].id).toBe("page1");
  });

  describe("project root header encoding", () => {
    const target = {
      id: "page1",
      title: "React Native",
      description: "some desc",
      webSocketDebuggerUrl: "ws://localhost:8081/inspector/debug?device=0&page=1",
    };
    async function rootFor(header: string): Promise<string> {
      mockFetch
        .mockResolvedValueOnce(statusResponse(header))
        .mockResolvedValueOnce(targetsResponse([target]));
      return (await discoverMetro(8081)).projectRoot;
    }

    // Expo CLI sends encodeURI(projectRoot); RN CLI 20.2 sends a file URL pathname.
    it("decodes a space", async () => {
      expect(await rootFor("/Users/dev/My%20App")).toBe("/Users/dev/My App");
    });

    it("decodes non-ASCII letters", async () => {
      expect(await rootFor("/Users/dev/%C5%BB%C3%B3%C5%82w%20App")).toBe("/Users/dev/Żółw App");
    });

    // Older RN CLIs send process.cwd() as is.
    it("keeps a raw path that exists on disk with a literal escape in its name", async () => {
      const dir = mkdtempSync(join(tmpdir(), "argent-discovery-"));
      try {
        const raw = join(dir, "My%20App");
        mkdirSync(raw);
        expect(await rootFor(raw)).toBe(raw);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps a raw path whose percent sign is not an escape", async () => {
      expect(await rootFor("/Users/dev/100%done")).toBe("/Users/dev/100%done");
    });
  });

  it("throws when Metro is not running", async () => {
    mockFetch.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    await expect(discoverMetro(8081)).rejects.toThrow("not running");
  });

  it("tolerates a missing project root header (RN 0.72 / Vega Metro never sends it)", async () => {
    const targets = [
      {
        id: "page1",
        title: "Hermes React Native",
        description: "com.example.vega",
        webSocketDebuggerUrl: "ws://localhost:8081/inspector/debug?device=0&page=1",
        deviceName: "kepler-device",
      },
    ];

    mockFetch
      .mockResolvedValueOnce(new Response("packager-status:running"))
      .mockResolvedValueOnce(targetsResponse(targets));

    // Only source-map / file:line resolution needs projectRoot, so discovery
    // degrades to "" instead of taking the whole debugger session down.
    const info = await discoverMetro(8081);
    expect(info.projectRoot).toBe("");
    expect(info.targets).toHaveLength(1);
  });

  // Metro dying BETWEEN probes: every network read in the sequence must land
  // on the same classified failure as the initial connect — an unclassified
  // fetch/stream error here surfaces as an opaque 500 that debugger-status /
  // debugger-log-registry cannot map to a structured result.
  describe("mid-sequence connection loss classifies as METRO_NOT_RUNNING", () => {
    it("socket dies while reading the /status body", async () => {
      const dyingBody = new ReadableStream({
        start(controller) {
          controller.error(new TypeError("terminated: other side closed"));
        },
      });
      mockFetch.mockResolvedValueOnce(new Response(dyingBody));
      let thrown: unknown;
      try {
        await discoverMetro(8081);
      } catch (err) {
        thrown = err;
      }
      expect((thrown as Error).message).toMatch(/^Metro at port 8081 is not running \(got: /);
      expect((thrown as Error).message).toContain("Do not retry in a loop");
      expect(getFailureSignal(thrown)?.error_code).toBe(FAILURE_CODES.DEBUGGER_METRO_NOT_RUNNING);
    });

    it("socket dies on the /json/list fetch", async () => {
      mockFetch
        .mockResolvedValueOnce(statusResponse("/Users/dev/myapp"))
        .mockRejectedValueOnce(new TypeError("fetch failed"));
      let thrown: unknown;
      try {
        await discoverMetro(8081);
      } catch (err) {
        thrown = err;
      }
      expect((thrown as Error).message).toMatch(/^Metro at port 8081 is not running \(got: /);
      expect((thrown as Error).message).toContain("Do not retry in a loop");
      expect(getFailureSignal(thrown)?.error_code).toBe(FAILURE_CODES.DEBUGGER_METRO_NOT_RUNNING);
    });
  });

  it("throws when no targets are found", async () => {
    mockFetch
      .mockResolvedValueOnce(statusResponse("/Users/dev/myapp"))
      .mockResolvedValueOnce(targetsResponse([]));
    await expect(discoverMetro(8081)).rejects.toThrow("no CDP targets");
  });

  describe("waiting for an app to attach", () => {
    const target = { id: "page1", title: "React Native", webSocketDebuggerUrl: "ws://x" };
    let attachesAt: number;

    beforeEach(() => {
      vi.useFakeTimers();
      __resetAppWaitsForTesting();
      attachesAt = Infinity;
      mockFetch.mockImplementation(async (url: string) =>
        url.endsWith("/status")
          ? statusResponse("/Users/dev/myapp")
          : targetsResponse(Date.now() < attachesAt ? [] : [target])
      );
      return () => {
        vi.useRealTimers();
      };
    });

    async function timed(call: Promise<unknown>): Promise<{ ok: boolean; ms: number }> {
      const start = Date.now();
      const done = call.then(
        () => ({ ok: true, ms: Date.now() - start }),
        () => ({ ok: false, ms: Date.now() - start })
      );
      await vi.advanceTimersByTimeAsync(20_000);
      return done;
    }

    it("returns soon after the app attaches", async () => {
      attachesAt = Date.now() + 3_000;
      const { ok, ms } = await timed(discoverMetro(8081, { waitForApp: true }));
      expect(ok).toBe(true);
      expect(ms).toBeLessThan(3_500);
    });

    it("does not repeat an expired wait for the next call, and waits again later", async () => {
      const first = discoverMetro(8081, { waitForApp: true });
      const second = first.catch(() => discoverMetro(8081, { waitForApp: true }));
      expect((await timed(second)).ms).toBeLessThan(16_000);

      attachesAt = Date.now() + 3_000;
      expect((await timed(discoverMetro(8081, { waitForApp: true }))).ok).toBe(true);
    });

    describe("when Argent launches the app", () => {
      let registry: Registry;

      beforeEach(() => {
        registry = new Registry();
        waitInFullAfterAppLaunch(registry);
        registry.registerTool({ id: "restart-app", services: () => ({}), execute: async () => {} });
      });

      async function restartApp(): Promise<void> {
        await vi.advanceTimersByTimeAsync(3_000);
        await registry.invokeTool("restart-app", {});
        attachesAt = Date.now() + 8_000;
      }

      it("waits in full again after an expired wait", async () => {
        const expired = expect(discoverMetro(8081, { waitForApp: true })).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(15_250);
        await expired;
        await restartApp();
        expect((await timed(discoverMetro(8081, { waitForApp: true }))).ok).toBe(true);
      });

      it("extends a wait in progress", async () => {
        const waiting = discoverMetro(8081, { waitForApp: true });
        await vi.advanceTimersByTimeAsync(9_000);
        await restartApp();
        expect((await timed(waiting)).ok).toBe(true);
      });
    });
  });

  it("non-Metro responder: appends the find-the-right-port guidance", async () => {
    mockFetch.mockResolvedValueOnce(new Response("<html>hello</html>"));
    await expect(discoverMetro(8081)).rejects.toThrow(/something else is listening/i);
  });
});
