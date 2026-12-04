import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { Registry } from "../src/registry";
import { TypedEventEmitter } from "../src/event-emitter";
import { ServiceState } from "../src/types";
import type { ServiceEvents, ServiceInstance } from "../src/types";
import {
  ServiceNotFoundError,
  ServiceInitializationError,
  ToolNotFoundError,
  ToolExecutionError,
  getFailureSignal,
} from "../src/errors";
import { FAILURE_CODES } from "../src/failure-codes";
import {
  createStaticBlueprint,
  createMockToolDef,
  createMockBlueprint,
  staticUrn,
} from "./helpers";

describe("Registry -- Service Tests (blueprint-based)", () => {
  it("resolves a service and transitions to RUNNING", async () => {
    const registry = new Registry();
    const { blueprint } = createStaticBlueprint("A");
    registry.registerBlueprint(blueprint);

    const api = await registry.resolveService(staticUrn("A"));
    expect(api).toBeDefined();
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
  });

  it("resolves a dependency chain", async () => {
    const registry = new Registry();
    const { blueprint: bBlueprint } = createStaticBlueprint("B");
    const { blueprint: aBlueprint } = createStaticBlueprint("A", {
      deps: ["B"],
    });
    registry.registerBlueprint(bBlueprint);
    registry.registerBlueprint(aBlueprint);

    await registry.resolveService(staticUrn("A"));
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.RUNNING);
  });

  it("deduplicates concurrent resolve calls", async () => {
    const registry = new Registry();
    const { blueprint } = createStaticBlueprint("A", { delay: 50 });
    registry.registerBlueprint(blueprint);

    const p1 = registry.resolveService(staticUrn("A"));
    const p2 = registry.resolveService(staticUrn("A"));
    expect(p1).toBe(p2);

    await p1;
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
  });

  it("cascades termination to dependents", async () => {
    const registry = new Registry();
    const { blueprint: bBlueprint, emitters: bEmitters } = createStaticBlueprint("B");
    const { blueprint: aBlueprint } = createStaticBlueprint("A", {
      deps: ["B"],
    });
    registry.registerBlueprint(bBlueprint);
    registry.registerBlueprint(aBlueprint);

    await registry.resolveService(staticUrn("A"));
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);

    bEmitters[0]!.emit("terminated");
    await new Promise((r) => setTimeout(r, 50));

    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.IDLE);
  });

  it("propagates initialization errors through dependency chain", async () => {
    const registry = new Registry();
    const { blueprint: bBlueprint } = createStaticBlueprint("B", {
      failOnInit: true,
    });
    const { blueprint: aBlueprint } = createStaticBlueprint("A", {
      deps: ["B"],
    });
    registry.registerBlueprint(bBlueprint);
    registry.registerBlueprint(aBlueprint);

    await expect(registry.resolveService(staticUrn("A"))).rejects.toThrow(
      ServiceInitializationError
    );
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.ERROR);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.ERROR);
  });

  it("re-initializes a service after ERROR state", async () => {
    const registry = new Registry();
    let callCount = 0;
    const { blueprint } = createStaticBlueprint("A", {
      failOnInit: () => {
        callCount++;
        return callCount === 1;
      },
    });
    registry.registerBlueprint(blueprint);

    await expect(registry.resolveService(staticUrn("A"))).rejects.toThrow();
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.ERROR);

    const api = await registry.resolveService(staticUrn("A"));
    expect(api).toBeDefined();
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
  });

  it("detects circular dependencies", async () => {
    const registry = new Registry();
    const { blueprint: aBlueprint } = createStaticBlueprint("A", {
      deps: ["B"],
    });
    const { blueprint: bBlueprint } = createStaticBlueprint("B", {
      deps: ["A"],
    });
    registry.registerBlueprint(aBlueprint);
    registry.registerBlueprint(bBlueprint);

    await expect(registry.resolveService(staticUrn("A"))).rejects.toThrow(
      ServiceInitializationError
    );
  });

  it("throws ServiceNotFoundError for unregistered service", async () => {
    const registry = new Registry();
    await expect(registry.resolveService("unknown-ns:payload")).rejects.toThrow(
      ServiceNotFoundError
    );
  });

  it("cleans up reverse dependency references after teardown", async () => {
    const registry = new Registry();
    const { blueprint: bBlueprint, emitters: bEmitters } = createStaticBlueprint("B");
    const { blueprint: aBlueprint } = createStaticBlueprint("A", {
      deps: ["B"],
    });
    registry.registerBlueprint(bBlueprint);
    registry.registerBlueprint(aBlueprint);

    await registry.resolveService(staticUrn("A"));
    const snapshot1 = registry.getSnapshot();
    expect(snapshot1.services.get(staticUrn("B"))!.dependents).toContain(staticUrn("A"));

    bEmitters[0]!.emit("terminated");
    await new Promise((r) => setTimeout(r, 50));

    const snapshot2 = registry.getSnapshot();
    expect(snapshot2.services.get(staticUrn("B"))!.dependents).not.toContain(staticUrn("A"));
  });

  it("disposes all running services", async () => {
    const registry = new Registry();
    const { blueprint: aBlueprint } = createStaticBlueprint("A");
    const { blueprint: bBlueprint } = createStaticBlueprint("B");
    registry.registerBlueprint(aBlueprint);
    registry.registerBlueprint(bBlueprint);

    await registry.resolveService(staticUrn("A"));
    await registry.resolveService(staticUrn("B"));
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.RUNNING);

    await registry.dispose();
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.IDLE);
  });
});

describe("Registry -- disposeService", () => {
  it("tears down a single running service to IDLE", async () => {
    const registry = new Registry();
    const { blueprint: aBlueprint } = createStaticBlueprint("A");
    const { blueprint: bBlueprint } = createStaticBlueprint("B");
    registry.registerBlueprint(aBlueprint);
    registry.registerBlueprint(bBlueprint);

    await registry.resolveService(staticUrn("A"));
    await registry.resolveService(staticUrn("B"));

    await registry.disposeService(staticUrn("A"));

    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.RUNNING);
  });

  it("cascades teardown to dependents", async () => {
    const registry = new Registry();
    const { blueprint: bBlueprint } = createStaticBlueprint("B");
    const { blueprint: aBlueprint } = createStaticBlueprint("A", {
      deps: ["B"],
    });
    registry.registerBlueprint(bBlueprint);
    registry.registerBlueprint(aBlueprint);

    await registry.resolveService(staticUrn("A"));
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.RUNNING);

    await registry.disposeService(staticUrn("B"));

    expect(registry.getServiceState(staticUrn("B"))).toBe(ServiceState.IDLE);
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);
  });

  it("throws ServiceNotFoundError for unknown URN", async () => {
    const registry = new Registry();
    await expect(registry.disposeService("nonexistent:urn")).rejects.toThrow(ServiceNotFoundError);
  });

  it("is a no-op for already-IDLE service", async () => {
    const registry = new Registry();
    const { blueprint } = createStaticBlueprint("A");
    registry.registerBlueprint(blueprint);

    await registry.resolveService(staticUrn("A"));
    await registry.dispose();
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);

    await registry.disposeService(staticUrn("A"));
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);
  });

  it("allows re-resolving a service after disposeService", async () => {
    const registry = new Registry();
    const { blueprint } = createStaticBlueprint("A");
    registry.registerBlueprint(blueprint);

    await registry.resolveService(staticUrn("A"));
    await registry.disposeService(staticUrn("A"));
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.IDLE);

    const api = await registry.resolveService(staticUrn("A"));
    expect(api).toBeDefined();
    expect(registry.getServiceState(staticUrn("A"))).toBe(ServiceState.RUNNING);
  });
});

describe("Registry -- Tool Tests", () => {
  it("starts required services when tool is invoked", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S");
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") })));

    await registry.invokeTool("T");
    expect(registry.getServiceState(staticUrn("S"))).toBe(ServiceState.RUNNING);
  });

  it("passes correct service APIs to tool execute", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S", {
      api: { hello: "world" },
    });
    registry.registerBlueprint(sBlueprint);

    let receivedServices: Record<string, unknown> = {};
    registry.registerTool({
      id: "T",
      services: () => ({ S: staticUrn("S") }),
      async execute(services) {
        receivedServices = services;
        return null;
      },
    });

    await registry.invokeTool("T");
    expect(receivedServices["S"]).toEqual({ hello: "world" });
  });

  it("returns the result from tool execute", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S");
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") })));

    const result = (await registry.invokeTool("T")) as {
      toolId: string;
      receivedServices: string[];
      params: unknown;
    };
    expect(result.toolId).toBe("T");
  });

  it("forwards params to tool execute", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S");
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") })));

    const result = (await registry.invokeTool("T", {
      key: "value",
    })) as { params: unknown };
    expect(result.params).toEqual({ key: "value" });
  });

  it("keeps services RUNNING after tool completes", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S");
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") })));

    await registry.invokeTool("T");
    expect(registry.getServiceState(staticUrn("S"))).toBe(ServiceState.RUNNING);
  });

  it("wraps tool execute errors in ToolExecutionError", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S");
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") }), { fail: true }));

    await expect(registry.invokeTool("T")).rejects.toThrow(ToolExecutionError);
  });

  it("wraps service init failures as ToolExecutionError", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S", {
      failOnInit: true,
    });
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") })));

    await expect(registry.invokeTool("T")).rejects.toThrow(ToolExecutionError);
  });

  it("throws ToolNotFoundError for unregistered tool", async () => {
    const registry = new Registry();
    await expect(registry.invokeTool("x")).rejects.toThrow(ToolNotFoundError);
  });

  it("emits tool lifecycle events", async () => {
    const registry = new Registry();
    const { blueprint: sBlueprint } = createStaticBlueprint("S");
    registry.registerBlueprint(sBlueprint);
    registry.registerTool(createMockToolDef("T", () => ({ S: staticUrn("S") })));

    const invokedEvents: Array<{ id: string; toolInvocationId: string }> = [];
    const completedEvents: Array<{ id: string; toolInvocationId: string; durationMs: number }> = [];

    registry.events.on("toolInvoked", (id, toolInvocationId) =>
      invokedEvents.push({ id, toolInvocationId })
    );
    registry.events.on("toolCompleted", (id, toolInvocationId, durationMs) =>
      completedEvents.push({ id, toolInvocationId, durationMs })
    );

    await registry.invokeTool("T");

    expect(invokedEvents).toHaveLength(1);
    expect(completedEvents).toHaveLength(1);
    expect(invokedEvents[0]).toMatchObject({ id: "T" });
    expect(completedEvents[0]).toMatchObject({ id: "T", durationMs: expect.any(Number) });
    expect(invokedEvents[0]!.toolInvocationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(completedEvents[0]!.toolInvocationId).toBe(invokedEvents[0]!.toolInvocationId);
  });

  it("emits toolFailed with real invocation duration", async () => {
    const registry = new Registry();
    registry.registerTool({
      id: "fail-duration",
      services: () => ({}),
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("tool failed");
      },
    });

    const invokedEvents: Array<{ id: string; toolInvocationId: string }> = [];
    const failedEvents: Array<{
      id: string;
      toolInvocationId: string;
      error: Error;
      durationMs?: number;
    }> = [];
    registry.events.on("toolInvoked", (id, toolInvocationId) => {
      invokedEvents.push({ id, toolInvocationId });
    });
    registry.events.on("toolFailed", (id, toolInvocationId, error, durationMs) => {
      failedEvents.push({ id, toolInvocationId, error, durationMs });
    });

    await expect(registry.invokeTool("fail-duration")).rejects.toThrow(ToolExecutionError);

    expect(invokedEvents).toHaveLength(1);
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]).toMatchObject({ id: "fail-duration" });
    expect(failedEvents[0]!.toolInvocationId).toBe(invokedEvents[0]!.toolInvocationId);
    expect(failedEvents[0]!.error).toBeInstanceOf(ToolExecutionError);
    expect(failedEvents[0]!.durationMs).toEqual(expect.any(Number));
    expect(failedEvents[0]!.durationMs!).toBeGreaterThan(0);
  });
});

describe("Registry -- Blueprint", () => {
  it("registers a blueprint and stores it by namespace", () => {
    const registry = new Registry();
    const blueprint = createMockBlueprint("sim-server");
    registry.registerBlueprint(blueprint);
    expect(registry.getBlueprint("sim-server")).toBe(blueprint);
  });

  it("throws when registering duplicate blueprint namespace", () => {
    const registry = new Registry();
    registry.registerBlueprint(createMockBlueprint("sim-server"));
    expect(() => registry.registerBlueprint(createMockBlueprint("sim-server"))).toThrow(
      /already registered/
    );
  });

  it("resolveService JIT-instantiates and returns RUNNING instance", async () => {
    const registry = new Registry();
    registry.registerBlueprint(createMockBlueprint("sim-server"));

    const api = (await registry.resolveService("sim-server:device1")) as { id: string };
    expect(api).toBeDefined();
    expect(api.id).toBe("device1");
    expect(registry.getServiceState("sim-server:device1")).toBe(ServiceState.RUNNING);
  });

  it("resolveService deduplicates concurrent calls for same URN", async () => {
    const registry = new Registry();
    registry.registerBlueprint(createMockBlueprint("sim-server"));

    const p1 = registry.resolveService("sim-server:device1");
    const p2 = registry.resolveService("sim-server:device1");
    expect(p1).toBe(p2);

    await p1;
    expect(registry.getServiceState("sim-server:device1")).toBe(ServiceState.RUNNING);
  });

  it("resolveService throws ServiceNotFoundError for invalid URN", async () => {
    const registry = new Registry();
    registry.registerBlueprint(createMockBlueprint("sim-server"));
    await expect(registry.resolveService("no-colon")).rejects.toThrow(ServiceNotFoundError);
  });

  it("resolveService throws ServiceNotFoundError for unknown namespace", async () => {
    const registry = new Registry();
    await expect(registry.resolveService("unknown-ns:payload")).rejects.toThrow(
      ServiceNotFoundError
    );
  });

  it("resolveService resolves blueprint with getDependencies", async () => {
    const registry = new Registry();
    registry.registerBlueprint(createMockBlueprint("B"));
    registry.registerBlueprint(
      createMockBlueprint("A", {
        dependencies: (ctx) => ({ b: `B:${ctx}` }),
      })
    );

    const api = (await registry.resolveService("A:ctx1")) as {
      id: string;
      deps: string[];
    };
    expect(api.id).toBe("ctx1");
    expect(api.deps).toContain("b");
    expect(registry.getServiceState("A:ctx1")).toBe(ServiceState.RUNNING);
    expect(registry.getServiceState("B:ctx1")).toBe(ServiceState.RUNNING);
  });

  it("invokeTool with services(params) resolves URNs and passes alias→API to execute", async () => {
    const registry = new Registry();
    const blueprint = createMockBlueprint("sim-server");
    registry.registerBlueprint(blueprint);
    registry.registerTool({
      id: "T",
      services: (params: { deviceId: string }) => ({
        server: blueprint.getURN(params.deviceId),
      }),
      async execute(services) {
        return { received: services.server };
      },
    });

    const result = (await registry.invokeTool("T", {
      deviceId: "device-1",
    })) as { received: { id: string } };
    expect(result.received.id).toBe("device-1");
    expect(registry.getServiceState("sim-server:device-1")).toBe(ServiceState.RUNNING);
  });

  it("resolveService detects circular dependency (A→B→A)", async () => {
    const registry = new Registry();
    registry.registerBlueprint(
      createMockBlueprint("A", {
        dependencies: () => ({ b: "B:y" }),
      })
    );
    registry.registerBlueprint(
      createMockBlueprint("B", {
        dependencies: () => ({ a: "A:x" }),
      })
    );

    await expect(registry.resolveService("A:x")).rejects.toThrow(ServiceInitializationError);
  });

  it("multi-scope: same blueprint different params yields distinct instances", async () => {
    const registry = new Registry();
    const blueprint = createMockBlueprint("sim-server");
    registry.registerBlueprint(blueprint);

    const apiA = (await registry.resolveService("sim-server:device-A")) as { id: string };
    const apiB = (await registry.resolveService("sim-server:device-B")) as { id: string };

    expect(apiA.id).toBe("device-A");
    expect(apiB.id).toBe("device-B");
    expect(apiA).not.toBe(apiB);

    const snapshot = registry.getSnapshot();
    expect(snapshot.services.has("sim-server:device-A")).toBe(true);
    expect(snapshot.services.has("sim-server:device-B")).toBe(true);
    expect(snapshot.services.size).toBe(2);
  });
});

describe("Registry -- getTool and extensions", () => {
  it("getTool returns definition for registered tool", () => {
    const registry = new Registry();
    const def = createMockToolDef("MyTool", () => ({}));
    registry.registerTool(def);
    expect(registry.getTool("MyTool")).toBe(def);
  });

  it("getTool returns undefined for unregistered tool", () => {
    const registry = new Registry();
    expect(registry.getTool("nonexistent")).toBeUndefined();
  });

  it("resolveService passes options to factory", async () => {
    const registry = new Registry();
    const blueprint = createMockBlueprint("opts");
    // Override factory to accept options (third arg)
    const capturedOptions: Record<string, unknown>[] = [];
    registry.registerBlueprint({
      ...blueprint,
      async factory(deps, context, options) {
        capturedOptions.push(options ?? {});
        return blueprint.factory(deps, context, options);
      },
    });

    await registry.resolveService("opts:ctx1", { token: "secret" });
    expect(capturedOptions.length).toBe(1);
    expect(capturedOptions[0]).toEqual({ token: "secret" });
  });

  it("invokeTool with ServiceRef object passes options to resolveService", async () => {
    const registry = new Registry();
    const capturedOptions: Record<string, unknown>[] = [];
    registry.registerBlueprint({
      namespace: "S",
      getURN: () => "S:only",
      async factory(_deps, _ctx, options) {
        capturedOptions.push(options ?? {});
        const events = new TypedEventEmitter<ServiceEvents>();
        return {
          api: {},
          dispose: async () => {},
          events,
        };
      },
    });
    registry.registerTool({
      id: "T",
      services: () => ({
        S: { urn: "S:only", options: { token: "xyz" } },
      }),
      async execute(services) {
        return { ok: !!services.S };
      },
    });

    await registry.invokeTool("T");
    expect(capturedOptions.length).toBe(1);
    expect(capturedOptions[0]).toEqual({ token: "xyz" });
  });
});

describe("Registry -- invokeTool zod enforcement (PR #194 injection root cause)", () => {
  it("rejects params that fail the tool's zodSchema, without calling execute", async () => {
    const registry = new Registry();
    let executed = false;
    registry.registerTool({
      id: "T",
      zodSchema: z.object({ port: z.number() }),
      services: () => ({}),
      async execute() {
        executed = true;
        return null;
      },
    });

    // A flow-execute / run-sequence style call with a string where the schema
    // says number — previously this reached execute() raw (→ shell injection).
    await expect(registry.invokeTool("T", { port: "0; touch /tmp/pwn; #" })).rejects.toThrow(
      /Invalid params for tool "T"/
    );
    expect(executed).toBe(false);
  });

  it("passes zod-parsed data (defaults applied) to execute on valid input", async () => {
    const registry = new Registry();
    let received: unknown;
    registry.registerTool({
      id: "T",
      zodSchema: z.object({ port: z.coerce.number().default(8081) }),
      services: () => ({}),
      async execute(_s, params) {
        received = params;
        return null;
      },
    });

    await registry.invokeTool("T", { port: "1234" });
    expect(received).toEqual({ port: 1234 }); // coerced, not the raw string
  });

  it("treats missing params as {} so no-arg tools (z.object({})) still invoke", async () => {
    const registry = new Registry();
    let executed = false;
    registry.registerTool({
      id: "T",
      zodSchema: z.object({}),
      services: () => ({}),
      async execute() {
        executed = true;
        return "ok";
      },
    });

    const result = await registry.invokeTool("T");
    expect(result).toBe("ok");
    expect(executed).toBe(true);
  });

  it("leaves schema-less tools untouched (params passed through)", async () => {
    const registry = new Registry();
    let received: unknown;
    registry.registerTool({
      id: "T",
      services: () => ({}),
      async execute(_s, params) {
        received = params;
        return null;
      },
    });

    await registry.invokeTool("T", { anything: "goes" });
    expect(received).toEqual({ anything: "goes" });
  });
});

describe("Registry -- invocation context id", () => {
  it("ctx.toolInvocationId is populated with the minted id when the caller passes none", async () => {
    // The id must be present on EVERY dispatch path, not only attributed HTTP
    // requests: a tool that emits its own telemetry keyed on
    // ctx.toolInvocationId (debugger:tool_outcome) otherwise produces orphaned
    // rows from flow/CLI sub-invocations while tool:invoke/complete carry an id.
    const registry = new Registry();
    let seen: string | undefined;
    registry.registerTool({
      id: "ctx-id-probe",
      services: () => ({}),
      async execute(_s, _p, ctx) {
        seen = ctx?.toolInvocationId;
        return {};
      },
    });

    const invoked: string[] = [];
    registry.events.on("toolInvoked", (_id, toolInvocationId) => invoked.push(toolInvocationId));

    await registry.invokeTool("ctx-id-probe");
    expect(seen).toBeDefined();
    expect(seen).toBe(invoked[0]);
  });

  it("ctx.toolInvocationId echoes a caller-provided id unchanged", async () => {
    const registry = new Registry();
    let seen: string | undefined;
    registry.registerTool({
      id: "ctx-id-probe",
      services: () => ({}),
      async execute(_s, _p, ctx) {
        seen = ctx?.toolInvocationId;
        return {};
      },
    });
    await registry.invokeTool("ctx-id-probe", {}, { toolInvocationId: "caller-id-1" });
    expect(seen).toBe("caller-id-1");
  });
});

describe("Registry -- terminated-during-initialization signal", () => {
  it("carries the REGISTRY_SERVICE_TERMINATING cause when a teardown races a running factory", async () => {
    // A CDP drop can cascade teardown while a dependent factory is still
    // running (see tool-server's RFC-profiler-reconnect notes); the guard that
    // discards the freshly-built instance must reject with the coded
    // terminating cause — falling back to the catch-all
    // REGISTRY_SERVICE_INITIALIZATION_FAILED would both blind telemetry and
    // turn a debugger-status "reconnecting" result back into a thrown failure.
    const registry = new Registry();
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });
    registry.registerBlueprint({
      namespace: "SlowInit",
      getURN: (payload: string) => `SlowInit:${payload}`,
      factory: async () => {
        await factoryGate;
        return {
          api: {},
          dispose: async () => {},
          events: new TypedEventEmitter<ServiceEvents>(),
        };
      },
    });

    const resolving = registry.resolveService("SlowInit:x");
    // Swallow the eventual rejection so the assertion below owns it.
    resolving.catch(() => {});

    await registry.disposeService("SlowInit:x");
    releaseFactory();

    let thrown: unknown;
    try {
      await resolving;
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ServiceInitializationError);
    expect((thrown as Error).message).toContain("terminated during initialization");
    expect(getFailureSignal(thrown)?.error_code).toBe(FAILURE_CODES.REGISTRY_SERVICE_TERMINATING);
  });
});

describe("Registry -- teardown during initialization", () => {
  /**
   * A factory that waits on something outside the process (a socket, a
   * handshake) has no instance for the registry to dispose yet, so the signal
   * is the only way a shutdown reaches it.
   */
  const registerWaitingBlueprint = (registry: Registry): { aborted: () => boolean } => {
    let sawAbort = false;

    registry.registerBlueprint({
      factory: (_deps, _payload, _options, signal) =>
        new Promise<ServiceInstance>((_resolve, reject) => {
          signal!.addEventListener("abort", () => {
            sawAbort = true;
            reject(new Error("gave up"));
          });
        }),
      getURN: (payload: string) => `Waiting:${payload}`,
      namespace: "Waiting",
    });

    return { aborted: () => sawAbort };
  };

  it("aborts the factory's signal on dispose and reports the teardown", async () => {
    const registry = new Registry();
    const waiting = registerWaitingBlueprint(registry);

    const resolving = registry.resolveService("Waiting:x");
    resolving.catch(() => {});

    await registry.dispose();

    expect(waiting.aborted()).toBe(true);

    const thrown = await resolving.then(
      () => undefined,
      (reason: unknown) => reason
    );

    expect(thrown).toBeInstanceOf(ServiceInitializationError);
    expect(getFailureSignal(thrown)?.error_code).toBe(FAILURE_CODES.REGISTRY_SERVICE_TERMINATING);
    /**
     * The teardown owns the state; the factory's own error does not flip it to
     * ERROR.
     */
    expect(registry.getServiceState("Waiting:x")).toBe(ServiceState.IDLE);
  });

  it("does not abort a factory that already resolved", async () => {
    const registry = new Registry();
    let signal: AbortSignal | undefined;

    registry.registerBlueprint({
      factory: async (_deps, _payload, _options, received) => {
        signal = received;
        return {
          api: {},
          dispose: async () => {},
          events: new TypedEventEmitter<ServiceEvents>(),
        };
      },
      getURN: (payload: string) => `Quick:${payload}`,
      namespace: "Quick",
    });

    await registry.resolveService("Quick:x");
    await registry.dispose();

    expect(signal?.aborted).toBe(false);
  });
});

describe("Registry -- factory signal across teardowns", () => {
  interface FactoryCall {
    reject: (error: Error) => void;
    resolve: (api: Record<string, unknown>) => void;
    signal: AbortSignal;
  }

  /**
   * A blueprint whose factory calls stay pending until the test settles them,
   * optionally depending on another URN.
   */
  const registerHeldBlueprint = (
    registry: Registry,
    dependencies: Record<string, string> = {}
  ): FactoryCall[] => {
    const calls: FactoryCall[] = [];

    registry.registerBlueprint({
      factory: (_deps, _payload, _options, signal) =>
        new Promise<ServiceInstance>((resolve, reject) => {
          calls.push({
            reject,
            resolve: (api) =>
              resolve({ api, dispose: async () => {}, events: new TypedEventEmitter() }),
            signal: signal!,
          });
        }),
      getDependencies: () => dependencies,
      getURN: (payload: string) => `Held:${payload}`,
      namespace: "Held",
    });

    return calls;
  };

  const settled = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      (value) => value,
      (reason: unknown) => reason
    );

  it("aborts the factory when disposeService tears down a starting service", async () => {
    const registry = new Registry();
    const calls = registerHeldBlueprint(registry);

    const resolving = settled(registry.resolveService("Held:x"));

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await registry.disposeService("Held:x");

    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.reject(new Error("gave up"));

    expect(getFailureSignal(await resolving)?.error_code).toBe(
      FAILURE_CODES.REGISTRY_SERVICE_TERMINATING
    );
  });

  it("aborts a starting dependent's factory when its dependency is torn down", async () => {
    const registry = new Registry();
    registry.registerBlueprint(createStaticBlueprint("D").blueprint);
    const calls = registerHeldBlueprint(registry, { dep: staticUrn("D") });

    const resolving = settled(registry.resolveService("Held:x"));

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await registry.disposeService(staticUrn("D"));

    expect(calls[0]!.signal.aborted).toBe(true);

    calls[0]!.reject(new Error("gave up"));

    expect(getFailureSignal(await resolving)?.error_code).toBe(
      FAILURE_CODES.REGISTRY_SERVICE_TERMINATING
    );
  });

  it("keeps the next resolve abortable when a disposed factory resolves late", async () => {
    const registry = new Registry();
    const calls = registerHeldBlueprint(registry);

    void settled(registry.resolveService("Held:x"));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await registry.disposeService("Held:x");

    void settled(registry.resolveService("Held:x"));
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    calls[0]!.resolve({});
    await new Promise((resolve) => setImmediate(resolve));

    await registry.dispose();

    expect(calls[1]!.signal.aborted).toBe(true);
  });

  it("keeps the next resolve abortable when a disposed factory rejects late", async () => {
    const registry = new Registry();
    const calls = registerHeldBlueprint(registry);

    void settled(registry.resolveService("Held:x"));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await registry.disposeService("Held:x");

    void settled(registry.resolveService("Held:x"));
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    calls[0]!.reject(new Error("gave up"));
    await new Promise((resolve) => setImmediate(resolve));

    await registry.dispose();

    expect(calls[1]!.signal.aborted).toBe(true);
  });

  it("does not fail the next resolve when a disposed factory rejects late", async () => {
    const registry = new Registry();
    const calls = registerHeldBlueprint(registry);

    void settled(registry.resolveService("Held:x"));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await registry.disposeService("Held:x");

    const second = registry.resolveService("Held:x");
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    calls[0]!.reject(new Error("gave up"));
    await new Promise((resolve) => setImmediate(resolve));

    expect(registry.getServiceState("Held:x")).toBe(ServiceState.STARTING);

    calls[1]!.resolve({ second: true });

    await expect(second).resolves.toEqual({ second: true });
    expect(registry.getServiceState("Held:x")).toBe(ServiceState.RUNNING);
  });

  it("does not call the factory when torn down while a dependency resolves", async () => {
    const registry = new Registry();
    let releaseDependency!: () => void;

    registry.registerBlueprint({
      factory: async () => {
        await new Promise<void>((resolve) => {
          releaseDependency = resolve;
        });

        return { api: {}, dispose: async () => {}, events: new TypedEventEmitter() };
      },
      getURN: (payload: string) => `Slow:${payload}`,
      namespace: "Slow",
    });

    const calls = registerHeldBlueprint(registry, { dep: "Slow:x" });

    const resolving = settled(registry.resolveService("Held:x"));

    await vi.waitFor(() => expect(releaseDependency).toBeDefined());
    await registry.disposeService("Held:x");
    releaseDependency();

    expect(getFailureSignal(await resolving)?.error_code).toBe(
      FAILURE_CODES.REGISTRY_SERVICE_TERMINATING
    );
    expect(calls).toHaveLength(0);
  });
});

function gatedBlueprint() {
  const instances: Array<{ events: TypedEventEmitter<ServiceEvents> }> = [];
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => {
    releaseDispose = resolve;
  });
  const blueprint = {
    namespace: "Gated",
    getURN: (payload: string) => `Gated:${payload}`,
    factory: async () => {
      const instance = {
        api: { n: instances.length },
        dispose: () => disposeGate,
        events: new TypedEventEmitter<ServiceEvents>(),
      };
      instances.push(instance);
      return instance;
    },
  };
  return { blueprint, instances, releaseDispose };
}

describe("Registry -- resolve during a teardown", () => {
  it("waits for a teardown without a fault and starts the service again", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated");
    expect(registry.getServiceState("Gated:x")).toBe(ServiceState.TERMINATING);
    const first = registry.resolveService("Gated:x");
    const second = registry.resolveService("Gated:x");
    releaseDispose();

    await expect(first).resolves.toEqual({ n: 1 });
    await expect(second).resolves.toEqual({ n: 1 });
    expect(instances).toHaveLength(2);
    expect(registry.getServiceState("Gated:x")).toBe(ServiceState.RUNNING);
  });

  it("does not start the service again once the registry is disposing", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated");
    const resolving = registry.resolveService("Gated:x").catch((e: unknown) => e);
    const disposing = registry.dispose();
    releaseDispose();
    await disposing;

    expect(getFailureSignal(await resolving)?.error_code).toBe(
      FAILURE_CODES.REGISTRY_SERVICE_TERMINATING
    );
    expect(instances).toHaveLength(1);
    expect(registry.getServiceState("Gated:x")).toBe(ServiceState.IDLE);
  });

  it("does not start the service again for a resolve issued after dispose", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated");
    const disposing = registry.dispose();
    const resolving = registry.resolveService("Gated:x").catch((e: unknown) => e);
    releaseDispose();
    await disposing;

    expect(getFailureSignal(await resolving)?.error_code).toBe(
      FAILURE_CODES.REGISTRY_SERVICE_TERMINATING
    );
    expect(instances).toHaveLength(1);
    expect(registry.getServiceState("Gated:x")).toBe(ServiceState.IDLE);
  });

  it("still refuses a resolve during a teardown with a fault", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated", new Error("socket lost"));
    const err = await registry.resolveService("Gated:x").catch((e: unknown) => e);
    releaseDispose();

    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.REGISTRY_SERVICE_TERMINATING);
    expect(instances).toHaveLength(1);
  });
});

describe("Registry -- dispose during a self-release", () => {
  it("waits for the release before it returns", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated");
    let settled = false;
    const disposing = registry.dispose().then(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    releaseDispose();
    await disposing;

    expect(registry.getServiceState("Gated:x")).toBe(ServiceState.IDLE);
  });

  it("does not start the service again for a resolve that waits behind disposeService", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated");
    const disposing = registry.disposeService("Gated:x");
    const resolving = registry.resolveService("Gated:x").catch((e: unknown) => e);
    releaseDispose();
    await disposing;

    expect(getFailureSignal(await resolving)?.error_code).toBe(
      FAILURE_CODES.REGISTRY_SERVICE_TERMINATING
    );
    expect(instances).toHaveLength(1);
  });

  it("makes disposeService wait for the release", async () => {
    const registry = new Registry();
    const { blueprint, instances, releaseDispose } = gatedBlueprint();
    registry.registerBlueprint(blueprint);
    await registry.resolveService("Gated:x");

    instances[0]!.events.emit("terminated");
    let settled = false;
    const disposing = registry.disposeService("Gated:x").then(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    releaseDispose();
    await disposing;

    expect(registry.getServiceState("Gated:x")).toBe(ServiceState.IDLE);
  });
});

describe("Registry -- self-release of a service with dependents", () => {
  it("keeps waiting for the release when the service reports it twice", async () => {
    const registry = new Registry();
    const parents: Array<{ events: TypedEventEmitter<ServiceEvents> }> = [];
    registry.registerBlueprint({
      namespace: "Parent",
      getURN: (payload: string) => `Parent:${payload}`,
      factory: async () => {
        const instance = {
          api: { n: parents.length },
          dispose: async () => {},
          events: new TypedEventEmitter<ServiceEvents>(),
        };
        parents.push(instance);
        return instance;
      },
    });
    const child = gatedBlueprint();
    registry.registerBlueprint({
      ...child.blueprint,
      getDependencies: (payload: string) => ({ parent: `Parent:${payload}` }),
    });
    await registry.resolveService("Gated:x");

    parents[0]!.events.emit("terminated");
    parents[0]!.events.emit("terminated");
    const resolving = registry.resolveService("Parent:x");
    child.releaseDispose();

    await expect(resolving).resolves.toEqual({ n: 1 });
  });
});
