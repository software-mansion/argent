import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { FAILURE_CODES, Registry, callerDeadlineReason, withFailureSignal } from "@argent/registry";
import { attachRegistryTelemetry } from "../src/registry-listener.js";
import { sanitize } from "../src/sanitize.js";
import { scopeHome } from "./helpers.js";
import * as telemetry from "../src/index.js";

const INVOCATION_ID_1 = "11111111-1111-4111-8111-111111111111";
const INVOCATION_ID_2 = "22222222-2222-4222-8222-222222222222";

describe("attachRegistryTelemetry", () => {
  scopeHome();

  beforeEach(() => {
    telemetry.init("tool_server");
    // Reset the in-memory consent cache so each test starts fresh.
    telemetry.markEnabled();
    (globalThis as Record<string, unknown>).__ARGENT_OTEL_TOKEN_TEST = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits tool:invoke + tool:complete on a successful invocation", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();

    const handle = attachRegistryTelemetry(registry);
    handle.recordInvocation(INVOCATION_ID_1, { platform: "ios" });

    registry.events.emit("toolInvoked", "gesture-tap", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolCompleted", "gesture-tap", INVOCATION_ID_1, 42.5, "Completed tool.");

    expect(trackSpy).toHaveBeenCalledTimes(2);
    expect(trackSpy.mock.calls[0]![0]).toBe("tool:invoke");
    expect(trackSpy.mock.calls[0]![1]).toMatchObject({
      tool: "gesture-tap",
      tool_invocation_id: INVOCATION_ID_1,
      platform: "ios",
    });
    expect(trackSpy.mock.calls[0]![1]).not.toHaveProperty("device_id_hash");

    expect(trackSpy.mock.calls[1]![0]).toBe("tool:complete");
    expect(trackSpy.mock.calls[1]![1]).toMatchObject({
      tool: "gesture-tap",
      tool_invocation_id: INVOCATION_ID_1,
      duration_ms: 42.5,
    });

    handle.detach();
  });

  it("threads the device kind through invoke / complete / fail events", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_1, { platform: "ios", device_kind: "device" });
    registry.events.emit("toolInvoked", "gesture-tap", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolCompleted", "gesture-tap", INVOCATION_ID_1, 10, "Completed tool.");

    handle.recordInvocation(INVOCATION_ID_2, { platform: "ios", device_kind: "device" });
    registry.events.emit("toolInvoked", "gesture-tap", INVOCATION_ID_2, "Starting tool.");
    registry.events.emit(
      "toolFailed",
      "gesture-tap",
      INVOCATION_ID_2,
      withFailureSignal(new Error("boom"), {
        error_code: FAILURE_CODES.REGISTRY_TOOL_FAILURE_UNCLASSIFIED,
        failure_stage: "test",
        failure_area: "registry",
        error_kind: "unknown",
      }),
      5,
      "Failed tool."
    );

    expect(trackSpy).toHaveBeenCalledTimes(4);
    for (const call of trackSpy.mock.calls) {
      expect(call[1]).toMatchObject({ platform: "ios", device_kind: "device" });
    }

    handle.detach();
  });

  it("omits device_kind when the invocation meta carries none", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_1, { platform: "android" });
    registry.events.emit("toolInvoked", "boot-device", INVOCATION_ID_1, "Starting tool.");

    expect(trackSpy.mock.calls[0]![1]).toEqual({
      tool: "boot-device",
      tool_invocation_id: INVOCATION_ID_1,
      platform: "android",
    });
    expect(trackSpy.mock.calls[0]![1]).not.toHaveProperty("device_kind");

    handle.detach();
  });

  it("threads the AI client through invoke / complete / fail events", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_1, { platform: "ios", ai_client: "codex" });
    registry.events.emit("toolInvoked", "gesture-tap", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolCompleted", "gesture-tap", INVOCATION_ID_1, 10, "Completed tool.");

    handle.recordInvocation(INVOCATION_ID_2, { ai_client: "other" });
    registry.events.emit("toolInvoked", "screenshot", INVOCATION_ID_2, "Starting tool.");
    registry.events.emit(
      "toolFailed",
      "screenshot",
      INVOCATION_ID_2,
      new Error("boom"),
      5,
      "Failed tool."
    );

    expect(trackSpy.mock.calls[0]![1]).toMatchObject({ ai_client: "codex" });
    expect(trackSpy.mock.calls[1]![1]).toMatchObject({ ai_client: "codex" });
    expect(trackSpy.mock.calls[3]![1]).toMatchObject({ ai_client: "other" });

    handle.detach();
  });

  it("omits the AI client key entirely when no client metadata was recorded", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_1, { platform: "ios" });
    registry.events.emit("toolInvoked", "gesture-tap", INVOCATION_ID_1, "Starting tool.");

    expect(trackSpy.mock.calls[0]![1]).not.toHaveProperty("ai_client");

    handle.detach();
  });

  it("emits tool:fail with tool metadata and real duration", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_1, { platform: "android" });

    registry.events.emit("toolInvoked", "screenshot", INVOCATION_ID_1, "Starting tool.");

    class TimeoutError extends Error {}
    emitToolFailed(
      registry,
      "screenshot",
      INVOCATION_ID_1,
      new TimeoutError("ETIMEDOUT 1.2.3.4"),
      17.25
    );

    expect(trackSpy).toHaveBeenCalledTimes(2);
    expect(trackSpy.mock.calls[1]![0]).toBe("tool:fail");
    expect(trackSpy.mock.calls[1]![1]).toMatchObject({
      tool: "screenshot",
      tool_invocation_id: INVOCATION_ID_1,
      platform: "android",
      duration_ms: 17.25,
      error_code: "REGISTRY_TOOL_FAILURE_UNCLASSIFIED",
      failure_stage: "registry_tool_failed_event",
      failure_area: "registry",
      error_kind: "unknown",
    });
    // The error MESSAGE must never reach the payload.
    expect(JSON.stringify(trackSpy.mock.calls[1]![1])).not.toContain("ETIMEDOUT");
    expect(JSON.stringify(trackSpy.mock.calls[1]![1])).not.toContain("1.2.3.4");

    handle.detach();
  });

  it("forwards static failure signals from wrapped errors", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    const error = withFailureSignal(new Error("private /Users/alice/project failure"), {
      error_code: FAILURE_CODES.TOOL_DEPENDENCY_MISSING,
      failure_stage: "screenshot_execute",
      failure_area: "tool_server",
      error_kind: "unknown",
    });

    emitToolFailed(registry, "screenshot", INVOCATION_ID_1, error, 9);

    expect(trackSpy).toHaveBeenCalledWith(
      "tool:fail",
      expect.objectContaining({
        tool: "screenshot",
        tool_invocation_id: INVOCATION_ID_1,
        duration_ms: 9,
        error_code: FAILURE_CODES.TOOL_DEPENDENCY_MISSING,
        failure_stage: "screenshot_execute",
        failure_area: "tool_server",
        error_kind: "unknown",
      })
    );
    expect(JSON.stringify(trackSpy.mock.calls[0]![1])).not.toContain("/Users/alice");

    handle.detach();
  });

  it.each([
    {
      ended: "cancelled",
      reason: () => undefined,
      signal: {
        error_code: FAILURE_CODES.REGISTRY_TOOL_CALL_CANCELLED,
        failure_stage: "registry_tool_cancelled",
        error_kind: "cancelled",
      },
    },
    {
      ended: "timed out",
      reason: callerDeadlineReason,
      signal: {
        error_code: FAILURE_CODES.REGISTRY_TOOL_CALL_TIMED_OUT,
        failure_stage: "registry_tool_timed_out",
        error_kind: "timeout",
      },
    },
  ])(
    "tracks a call its caller $ended as a $signal.error_kind tool:fail",
    async ({ reason, signal }) => {
      const trackSpy = vi.spyOn(telemetry, "track");
      const registry = new Registry();
      const controller = new AbortController();
      registry.registerTool({
        id: "gesture-swipe",
        services: () => ({}),
        execute: async () => {
          controller.abort(reason());
          throw Object.assign(new Error("Swipe cancelled"), { name: "AbortError" });
        },
      });
      const handle = attachRegistryTelemetry(registry);

      await expect(
        registry.invokeTool("gesture-swipe", {}, { signal: controller.signal })
      ).rejects.toThrow("Swipe cancelled");

      const failProps = trackSpy.mock.calls.find(([event]) => event === "tool:fail")![1];
      expect(sanitize("tool:fail", failProps as Record<string, unknown>)).toMatchObject({
        tool: "gesture-swipe",
        ...signal,
        failure_area: "registry",
      });
      handle.detach();
    }
  );

  it("totalToolCalls counter increments per invocation", () => {
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    expect(handle.getTotalToolCalls()).toBe(0);
    registry.events.emit("toolInvoked", "x", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolInvoked", "y", INVOCATION_ID_2, "Starting tool.");
    expect(handle.getTotalToolCalls()).toBe(2);
    handle.detach();
  });

  it("neither tracks nor counts an invocation whose caller opted out", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_1, { platform: "ios", telemetryOff: true });
    registry.events.emit("toolInvoked", "x", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolCompleted", "x", INVOCATION_ID_1, 1, "Completed tool.");
    handle.recordInvocation(INVOCATION_ID_1, { telemetryOff: true });
    registry.events.emit("toolInvoked", "x", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolFailed", "x", INVOCATION_ID_1, new Error("boom"), 1, "Failed tool.");
    expect(handle.getTotalToolCalls()).toBe(0);
    expect(trackSpy).not.toHaveBeenCalled();

    registry.events.emit("toolInvoked", "y", INVOCATION_ID_2, "Starting tool.");
    expect(handle.getTotalToolCalls()).toBe(1);
    expect(trackSpy).toHaveBeenCalledOnce();
    handle.detach();
  });

  it("detach unsubscribes — no further events emitted", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);
    handle.detach();
    registry.events.emit("toolInvoked", "x", INVOCATION_ID_1, "Starting tool.");
    expect(trackSpy).not.toHaveBeenCalled();
  });

  it("omits platform when no device metadata was recorded", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);
    registry.events.emit("toolInvoked", "screenshot", INVOCATION_ID_1, "Starting tool.");
    expect(trackSpy.mock.calls[0]![1]).toEqual({
      tool: "screenshot",
      tool_invocation_id: INVOCATION_ID_1,
    });
    handle.detach();
  });

  it("release function drops pending metadata before invocation", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);
    const release = handle.recordInvocation(INVOCATION_ID_1, { platform: "android" });

    release();
    registry.events.emit("toolInvoked", "screenshot", INVOCATION_ID_1, "Starting tool.");

    expect(trackSpy.mock.calls[0]![1]).toEqual({
      tool: "screenshot",
      tool_invocation_id: INVOCATION_ID_1,
    });
    handle.detach();
  });

  it("keeps same-tool invocation metadata separate by caller-provided invocation id", () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = new Registry();
    const handle = attachRegistryTelemetry(registry);

    handle.recordInvocation(INVOCATION_ID_2, { platform: "android" });
    handle.recordInvocation(INVOCATION_ID_1, { platform: "ios" });

    registry.events.emit("toolInvoked", "screenshot", INVOCATION_ID_1, "Starting tool.");
    registry.events.emit("toolInvoked", "screenshot", INVOCATION_ID_2, "Starting tool.");
    registry.events.emit("toolCompleted", "screenshot", INVOCATION_ID_2, 20, "Completed tool.");
    registry.events.emit("toolCompleted", "screenshot", INVOCATION_ID_1, 10, "Completed tool.");

    expect(trackSpy.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({
        tool_invocation_id: INVOCATION_ID_1,
        platform: "ios",
      }),
      expect.objectContaining({
        tool_invocation_id: INVOCATION_ID_2,
        platform: "android",
      }),
      expect.objectContaining({
        tool_invocation_id: INVOCATION_ID_2,
        platform: "android",
        duration_ms: 20,
      }),
      expect.objectContaining({
        tool_invocation_id: INVOCATION_ID_1,
        platform: "ios",
        duration_ms: 10,
      }),
    ]);

    handle.detach();
  });
});

describe("attachRegistryTelemetry with a tool called by a former id", () => {
  scopeHome();

  beforeEach(() => {
    telemetry.init("tool_server");
    telemetry.markEnabled();
    (globalThis as Record<string, unknown>).__ARGENT_OTEL_TOKEN_TEST = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function registryWith(execute: () => Promise<unknown>): Registry {
    const registry = new Registry();
    registry.registerTool({
      id: "e2e-execute",
      aliases: ["flow-execute"],
      services: () => ({}),
      execute,
    });
    return registry;
  }

  it("logs the current id plus alias_used on invoke, complete and fail", async () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    let fail = false;
    const registry = registryWith(async () => {
      if (fail) throw new Error("boom");
      return { ok: true };
    });
    const handle = attachRegistryTelemetry(registry);

    await registry.invokeTool("flow-execute", {});
    fail = true;
    await expect(registry.invokeTool("flow-execute", {})).rejects.toThrow("boom");

    expect(trackSpy.mock.calls.map(([event, props]) => [event, props])).toEqual([
      ["tool:invoke", expect.objectContaining({ tool: "e2e-execute", alias_used: true })],
      ["tool:complete", expect.objectContaining({ tool: "e2e-execute", alias_used: true })],
      ["tool:invoke", expect.objectContaining({ tool: "e2e-execute", alias_used: true })],
      ["tool:fail", expect.objectContaining({ tool: "e2e-execute", alias_used: true })],
    ]);
    handle.detach();
  });

  it("sends no alias_used when the tool is called by its current id", async () => {
    const trackSpy = vi.spyOn(telemetry, "track");
    const registry = registryWith(async () => ({ ok: true }));
    const handle = attachRegistryTelemetry(registry);

    await registry.invokeTool("e2e-execute", {});

    expect(trackSpy).toHaveBeenCalledTimes(2);
    for (const [, props] of trackSpy.mock.calls) {
      expect(props).toMatchObject({ tool: "e2e-execute" });
      expect(props).not.toHaveProperty("alias_used");
    }
    handle.detach();
  });
});

function emitToolFailed(
  registry: Registry,
  toolId: string,
  toolInvocationId: string,
  error: Error,
  durationMs: number
): void {
  const emit = registry.events.emit.bind(registry.events) as (
    event: "toolFailed",
    toolId: string,
    toolInvocationId: string,
    error: Error,
    durationMs: number,
    msg: string
  ) => void;
  emit("toolFailed", toolId, toolInvocationId, error, durationMs, "Failed tool.");
}
