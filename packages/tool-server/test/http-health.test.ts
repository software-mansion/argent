import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Registry } from "@argent/registry";
import { createHttpApp } from "../src/http";
import { version } from "../package.json";

function stubRegistry(): Registry {
  return {
    getSnapshot: vi.fn(),
    getTool: vi.fn(() => undefined),
    invokeTool: vi.fn(),
  } as unknown as Registry;
}

describe("GET /health", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers with the version and does not touch the registry", async () => {
    const registry = stubRegistry();
    const handle = createHttpApp(registry);

    const res = await request(handle.app).get("/health").expect(200);

    expect(res.body).toEqual({ status: "ok", version });
    expect(registry.getSnapshot).not.toHaveBeenCalled();
    handle.dispose();
  });

  it("lets the tool-server go idle while a program polls it", async () => {
    const onIdle = vi.fn();
    const handle = createHttpApp(stubRegistry(), { idleTimeoutMs: 5 * 60_000, onIdle });

    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(60_000);
      await request(handle.app).get("/health").expect(200);
    }

    expect(onIdle).toHaveBeenCalled();
    handle.dispose();
  });
});
