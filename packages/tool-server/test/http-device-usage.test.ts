import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Registry, ServiceState, type ServiceSnapshot } from "@argent/registry";
import { z } from "zod";
import { createHttpApp } from "../src/http";
import { DeviceNotConnectedError } from "../src/utils/device-presence";
import { deviceClaims } from "../src/utils/device-claims";

const UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

function stubRegistry(services: Record<string, Partial<ServiceSnapshot>>): Registry {
  return {
    getSnapshot: vi.fn(() => ({
      services: new Map(
        Object.entries(services).map(([urn, entry]) => [
          urn,
          { state: ServiceState.RUNNING, dependents: [], ...entry },
        ])
      ),
      namespaces: [],
      tools: [],
    })),
    getTool: vi.fn(() => undefined),
    invokeTool: vi.fn(),
  } as unknown as Registry;
}

describe("GET /device-usage", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists the devices tool calls used", async () => {
    const handle = createHttpApp(
      stubRegistry({
        [`SimulatorServer:${UDID}`]: { lastUsedAt: 100, busy: true },
        "AndroidDevtools:emulator-5554": { lastUsedAt: 50 },
        "SimulatorServer:emulator-5556": {},
      })
    );

    const res = await request(handle.app).get("/device-usage").expect(200);

    expect(res.body).toEqual({
      devices: [
        { id: UDID, platform: "ios", lastUsedAt: 100, busy: true },
        { id: "emulator-5554", platform: "android", lastUsedAt: 50, busy: false },
      ],
    });
    handle.dispose();
  });

  it("needs the tool-server's token", async () => {
    const saved = process.env.ARGENT_AUTH_TOKEN;
    process.env.ARGENT_AUTH_TOKEN = "t0ken";
    try {
      const handle = createHttpApp(stubRegistry({}));
      await request(handle.app).get("/device-usage").expect(401);
      await request(handle.app)
        .get("/device-usage")
        .set("Authorization", "Bearer t0ken")
        .expect(200);
      handle.dispose();
    } finally {
      if (saved === undefined) delete process.env.ARGENT_AUTH_TOKEN;
      else process.env.ARGENT_AUTH_TOKEN = saved;
    }
  });

  it("lets the tool-server go idle while a program polls it, and is not a tool call", async () => {
    const onIdle = vi.fn();
    const handle = createHttpApp(stubRegistry({}), { idleTimeoutMs: 5 * 60_000, onIdle });
    const createdAt = handle.getLastToolCallAt();

    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(60_000);
      await request(handle.app).get("/device-usage").expect(200);
    }

    expect(onIdle).toHaveBeenCalled();
    expect(handle.getLastToolCallAt()).toBe(createdAt);
    handle.dispose();
  });
});

describe("GET /device-usage after tool calls", () => {
  function app() {
    const registry = new Registry();
    const ids = [
      "terminate-app",
      "screen-recording-start",
      "screen-recording-stop",
      "claim-device",
      "release-device",
    ];
    for (const id of ids) {
      registry.registerTool({
        id,
        zodSchema: z.object({ udid: z.string(), bundleId: z.string().optional() }),
        services: () => ({}),
        async execute() {
          return {};
        },
      });
    }
    registry.registerTool({
      id: "launch-app",
      zodSchema: z.object({ udid: z.string() }),
      services: () => ({}),
      async execute(_services, params) {
        throw new DeviceNotConnectedError((params as unknown as { udid: string }).udid);
      },
    });
    return createHttpApp(registry);
  }

  async function usageOf(handle: ReturnType<typeof createHttpApp>, id: string) {
    const res = await request(handle.app).get("/device-usage").expect(200);
    return (res.body.devices as Array<{ id: string }>).find((device) => device.id === id);
  }

  it("lists a device a call without a session used through a tool with no services", async () => {
    const handle = app();
    const udid = "BBBBBBBB-0000-0000-0000-000000000001";
    // Refused before it reached the tool.
    await request(handle.app).post("/tools/terminate-app").send({ udid, bundleId: 1 }).expect(400);
    expect(await usageOf(handle, udid)).toBeUndefined();

    const before = Date.now();
    await request(handle.app)
      .post("/tools/terminate-app")
      .send({ udid: udid.toLowerCase(), bundleId: "com.example" })
      .expect(200);

    const use = await usageOf(handle, udid);
    expect(use).toMatchObject({ platform: "ios", busy: false });
    expect((use as unknown as { lastUsedAt: number }).lastUsedAt).toBeGreaterThanOrEqual(before);
    handle.dispose();
  });

  it("records no use for claiming or releasing a device, or for a device that is not connected", async () => {
    const handle = app();
    const serial = "emulator-5592";
    await request(handle.app).post("/tools/claim-device").send({ udid: serial }).expect(200);
    await request(handle.app)
      .post("/tools/release-device")
      .set("x-argent-session", "s1")
      .send({ udid: serial })
      .expect(200);
    expect(await usageOf(handle, serial)).toBeUndefined();

    await request(handle.app)
      .post("/tools/screen-recording-start")
      .send({ udid: serial })
      .expect(200);
    await request(handle.app).post("/tools/launch-app").send({ udid: "emulator-5594" }).expect(409);
    await request(handle.app).post("/tools/launch-app").send({ udid: serial }).expect(409);
    expect(await usageOf(handle, "emulator-5594")).toBeUndefined();
    // The capture ended with the device.
    expect(await usageOf(handle, serial)).toMatchObject({ busy: false });
    handle.dispose();
  });

  it("records no use for a call whose caller hung up before it reached the tool", async () => {
    const handle = app();
    const serial = "emulator-5596";
    const enter = deviceClaims.callWithoutSession.bind(deviceClaims);
    const entered = vi
      .spyOn(deviceClaims, "callWithoutSession")
      .mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return enter(...args);
      });
    try {
      await request(handle.app)
        .post("/tools/terminate-app")
        .send({ udid: serial })
        .timeout(50)
        .catch(() => undefined);
      await vi.waitFor(() => expect(entered).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(await usageOf(handle, serial)).toBeUndefined();
    } finally {
      entered.mockRestore();
      handle.dispose();
    }
  });

  it("ends a call whose setup throws before its tool runs", async () => {
    const registry = new Registry();
    registry.registerTool({
      id: "terminate-app",
      zodSchema: z.object({ udid: z.string() }),
      services: () => ({}),
      async execute() {
        return {};
      },
    });
    const handle = createHttpApp(registry, {
      recordInvocation: () => {
        throw new Error("telemetry broke");
      },
    });
    const serial = "emulator-5588";
    // The AI client header makes the tool-server record the invocation.
    await request(handle.app)
      .post("/tools/terminate-app")
      .set("x-argent-ai-client", "claude_code")
      .send({ udid: serial })
      .expect(500);
    await request(handle.app)
      .post("/tools/terminate-app")
      .set("x-argent-ai-client", "claude_code")
      .set("x-argent-session", "s1")
      .send({ udid: serial })
      .expect(500);
    await vi.waitFor(async () => expect(await usageOf(handle, serial)).toBeUndefined());
    // The session's claim has no call in flight left, so it lapses as usual.
    expect(deviceClaims.holdOf(serial)?.until).toBe("idle");
    deviceClaims.release("s1");
    handle.dispose();
  });

  it("keeps a device busy from a capture start without a session until its stop", async () => {
    const handle = app();
    const serial = "emulator-5590";
    await request(handle.app)
      .post("/tools/screen-recording-start")
      .send({ udid: serial })
      .expect(200);
    expect(await usageOf(handle, serial)).toMatchObject({ busy: true });

    await request(handle.app)
      .post("/tools/screen-recording-stop")
      .send({ udid: serial })
      .expect(200);
    expect(await usageOf(handle, serial)).toMatchObject({ platform: "android", busy: false });
    handle.dispose();
  });
});
