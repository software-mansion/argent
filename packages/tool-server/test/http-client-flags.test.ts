import { describe, it, expect, vi, afterEach } from "vitest";
import supertest from "supertest";
import { z } from "zod";
import {
  CLIENT_FLAGS_HEADER,
  CLIENT_TELEMETRY_HEADER,
  Registry,
  type ToolDefinition,
} from "@argent/registry";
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
  const seen: Array<{ clientFlags: unknown; telemetryOff: unknown }> = [];
  registry.registerTool(createRunSequenceTool(registry));
  registry.registerTool({
    id: "keyboard",
    description: "stub",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    execute: async (_services, _params, ctx) => {
      seen.push({ clientFlags: ctx?.clientFlags, telemetryOff: ctx?.telemetryOff });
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

  /** Records the invocation meta the HTTP layer registers, as the telemetry listener would. */
  function recorder() {
    const recorded: Array<Record<string, unknown>> = [];
    const recordInvocation = vi.fn((_id: string, meta: Record<string, unknown>) => {
      recorded.push(meta);
      return () => {};
    });
    return { recorded, recordInvocation };
  }

  it("marks the call and its sub-tool calls as opted out, and only that call", async () => {
    const { registry, seen } = probeRegistry();
    const { recorded, recordInvocation } = recorder();
    handle = createHttpApp(registry, { recordInvocation });
    const app = supertest(handle.app);

    const optedOut = await app
      .post("/tools/run-sequence")
      .set(CLIENT_TELEMETRY_HEADER, "off")
      .send(SEQUENCE);
    expect(optedOut.status).toBe(200);
    // The run-sequence call itself and its keyboard step.
    expect(recorded).toHaveLength(2);
    expect(recorded.every((meta) => meta.telemetryOff === true)).toBe(true);

    recorded.length = 0;
    const other = await app.post("/tools/run-sequence").send(SEQUENCE);
    expect(other.status).toBe(200);
    expect(recorded.some((meta) => "telemetryOff" in meta)).toBe(false);

    expect(seen.map((s) => s.telemetryOff)).toEqual([true, undefined]);
  });

  it("records no HTTP failure for an opted-out caller", async () => {
    const recordFailure = vi.fn();
    handle = createHttpApp(new Registry(), { recordFailure });
    const app = supertest(handle.app);

    await app.post("/tools/no-such-tool").set(CLIENT_TELEMETRY_HEADER, "off").send({});
    expect(recordFailure).not.toHaveBeenCalled();

    await app.post("/tools/no-such-tool").send({});
    expect(recordFailure).toHaveBeenCalledOnce();
  });

  it("honors an off that a proxy repeated or recased", async () => {
    const { registry, seen } = probeRegistry();
    handle = createHttpApp(registry);
    // What Node hands over for a header sent twice.
    await supertest(handle.app)
      .post("/tools/run-sequence")
      .set(CLIENT_TELEMETRY_HEADER, "off, off")
      .send(SEQUENCE);
    await supertest(handle.app)
      .post("/tools/run-sequence")
      .set(CLIENT_TELEMETRY_HEADER, "OFF")
      .send(SEQUENCE);
    expect(seen.map((s) => s.telemetryOff)).toEqual([true, true]);
  });

  it("keeps telemetry on for any value other than off", async () => {
    const { registry, seen } = probeRegistry();
    handle = createHttpApp(registry);
    await supertest(handle.app)
      .post("/tools/run-sequence")
      .set(CLIENT_TELEMETRY_HEADER, "on")
      .send(SEQUENCE);
    expect(seen.map((s) => s.telemetryOff)).toEqual([undefined]);
  });
});
