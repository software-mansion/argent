import { describe, it, expect, vi, afterEach } from "vitest";
import supertest from "supertest";
import { z } from "zod";
import {
  CLIENT_FLAGS_HEADER,
  CLIENT_TELEMETRY_HEADER,
  Registry,
  type ToolDefinition,
} from "@argent/registry";
import { isTelemetrySuppressed } from "@argent/telemetry";
import { createHttpApp, type HttpAppHandle } from "../src/http";
import { createRunSequenceTool } from "../src/tools/run-sequence";

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    updateInstallable: false,
    installableVersion: null,
    latestVersion: null,
    latestPublishedAt: null,
    minReleaseAgeMs: 0,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => false),
  suppressUpdateNote: vi.fn(),
}));

function stubRegistry(): Registry {
  return {
    getSnapshot: vi.fn(() => ({ services: new Map(), namespaces: [], tools: ["test-tool"] })),
    getTool: vi.fn((name: string) =>
      name === "test-tool"
        ? {
            id: "test-tool",
            description: "A stub tool for testing",
            inputSchema: { type: "object", properties: {} },
            services: () => ({}),
            execute: async () => ({}),
          }
        : undefined
    ),
    invokeTool: vi.fn(async () => ({ ok: true })),
  } as unknown as Registry;
}

/** A registry with run-sequence and a stub `keyboard` step that records what each call saw. */
function probeRegistry() {
  const registry = new Registry();
  const seen: Array<{ clientFlags: unknown; suppressed: boolean; suppressedLater: boolean }> = [];
  registry.registerTool(createRunSequenceTool(registry));
  registry.registerTool({
    id: "keyboard",
    description: "stub",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    execute: async (_services, _params, ctx) => {
      const suppressed = isTelemetrySuppressed();
      // Past a timer, so the mark has to survive the async hop, as a tool's own
      // track() calls after its first await do.
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push({
        clientFlags: ctx?.clientFlags,
        suppressed,
        suppressedLater: isTelemetrySuppressed(),
      });
      return {};
    },
  } as ToolDefinition<{ udid: string }>);
  return { registry, seen };
}

const SEQUENCE = { udid: "chromium-cdp-9222", steps: [{ tool: "keyboard", args: {} }] };

describe(`HTTP ${CLIENT_FLAGS_HEADER} header`, () => {
  let handle: HttpAppHandle;

  afterEach(() => {
    handle?.dispose();
    vi.clearAllMocks();
  });

  it("hands the caller's perCaller flags to the tool as clientFlags, and nothing else", async () => {
    const registry = stubRegistry();
    handle = createHttpApp(registry);
    const res = await supertest(handle.app)
      .post("/tools/test-tool")
      .set(CLIENT_FLAGS_HEADER, "video-watermark=0,argent-lens=1,flag-from-a-newer-client=1")
      .send({});
    expect(res.status).toBe(200);
    expect(vi.mocked(registry.invokeTool).mock.calls[0]![2]?.clientFlags).toEqual({
      "video-watermark": false,
    });
  });

  it("passes no clientFlags without the header", async () => {
    const registry = stubRegistry();
    handle = createHttpApp(registry);
    await supertest(handle.app).post("/tools/test-tool").send({});
    expect(vi.mocked(registry.invokeTool).mock.calls[0]![2]).not.toHaveProperty("clientFlags");
  });

  it("rejects a malformed header with a 400 before the tool runs", async () => {
    const registry = stubRegistry();
    handle = createHttpApp(registry);
    const res = await supertest(handle.app)
      .post("/tools/test-tool")
      .set(CLIENT_FLAGS_HEADER, "video-watermark=yes")
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(
      `The ${CLIENT_FLAGS_HEADER} header must be comma-separated name=1 or name=0 entries, ` +
        `got "video-watermark=yes".`
    );
    expect(registry.invokeTool).not.toHaveBeenCalled();
  });

  it("reaches a step of run-sequence", async () => {
    const { registry, seen } = probeRegistry();
    handle = createHttpApp(registry);
    const res = await supertest(handle.app)
      .post("/tools/run-sequence")
      .set(CLIENT_FLAGS_HEADER, "video-watermark=0")
      .send(SEQUENCE);
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.clientFlags)).toEqual([{ "video-watermark": false }]);
  });
});

describe(`HTTP ${CLIENT_TELEMETRY_HEADER} header`, () => {
  let handle: HttpAppHandle;

  afterEach(() => {
    handle?.dispose();
  });

  it("turns telemetry off for the call and its sub-tool calls, and only for that call", async () => {
    const { registry, seen } = probeRegistry();
    handle = createHttpApp(registry);
    const app = supertest(handle.app);

    const optedOut = await app
      .post("/tools/run-sequence")
      .set(CLIENT_TELEMETRY_HEADER, "off")
      .send(SEQUENCE);
    const other = await app.post("/tools/run-sequence").send(SEQUENCE);

    expect([optedOut.status, other.status]).toEqual([200, 200]);
    expect(seen.map(({ suppressed, suppressedLater }) => [suppressed, suppressedLater])).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it("keeps telemetry on for any value other than off", async () => {
    const { registry, seen } = probeRegistry();
    handle = createHttpApp(registry);
    await supertest(handle.app)
      .post("/tools/run-sequence")
      .set(CLIENT_TELEMETRY_HEADER, "on")
      .send(SEQUENCE);
    expect(seen.map((s) => s.suppressed)).toEqual([false]);
  });
});
