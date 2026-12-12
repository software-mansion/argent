import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { ServiceState, type Registry, type ServiceSnapshot } from "@argent/registry";
import { createHttpApp } from "../src/http";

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
        { id: UDID, lastUsedAt: 100, busy: true },
        { id: "emulator-5554", lastUsedAt: 50, busy: false },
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
