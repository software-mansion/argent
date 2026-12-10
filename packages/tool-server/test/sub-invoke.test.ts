import { describe, it, expect, vi } from "vitest";
import type { Registry, ToolContext } from "@argent/registry";
import { invokeSubTool } from "../src/utils/sub-invoke";

function mockRegistry(impl?: (id: string, args: unknown) => unknown): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: unknown, _opts?: unknown) => impl?.(id, args)),
  } as unknown as Registry;
}

describe("invokeSubTool", () => {
  it("invokes directly (no third arg) when there is no telemetry context", async () => {
    const registry = mockRegistry(() => ({ ok: true }));

    const result = await invokeSubTool(registry, undefined, "gesture-tap", { x: 0.5, y: 0.3 });

    expect(result).toEqual({ ok: true });
    // No options object — preserves the pre-fix call shape for direct invokes.
    expect(registry.invokeTool).toHaveBeenCalledWith("gesture-tap", { x: 0.5, y: 0.3 });
  });

  it("invokes directly when the context carries no recorder", async () => {
    const registry = mockRegistry();
    const ctx = { artifacts: {} } as unknown as ToolContext;

    await invokeSubTool(registry, ctx, "gesture-tap", { x: 0.1 });

    expect(registry.invokeTool).toHaveBeenCalledWith("gesture-tap", { x: 0.1 });
  });

  it("records a child invocation and forwards the id + recorder when attribution is present", async () => {
    const registry = mockRegistry(() => ({ done: true }));
    const release = vi.fn();
    const recordChildInvocation = vi.fn((_id: string, _args?: unknown) => release);
    const ctx = { artifacts: {}, recordChildInvocation } as unknown as ToolContext;

    await invokeSubTool(registry, ctx, "gesture-swipe", { fromX: 0.5 });

    expect(recordChildInvocation).toHaveBeenCalledOnce();
    const childId = recordChildInvocation.mock.calls[0]![0];
    expect(childId).toEqual(expect.any(String));

    // The child's own args are handed to the recorder so it can re-derive this
    // sub-tool's platform instead of inheriting the orchestrator's.
    expect(recordChildInvocation).toHaveBeenCalledWith(childId, { fromX: 0.5 });

    // The sub-tool is invoked under the freshly-minted id, and the recorder is
    // forwarded so propagation survives further nesting.
    expect(registry.invokeTool).toHaveBeenCalledWith(
      "gesture-swipe",
      { fromX: 0.5 },
      {
        toolInvocationId: childId,
        recordChildInvocation,
      }
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("tells the sub-tool that the caller is linked, without the mark of a linked call", async () => {
    const registry = mockRegistry();
    const ctx = { artifacts: {}, linked: true, linkedCaller: true } as unknown as ToolContext;

    await invokeSubTool(registry, ctx, "set-config", { key: "android.sdkRoot", value: "~/sdk" });

    // `linked` belongs to the HTTP call; who asked for the chain stays known.
    expect(registry.invokeTool).toHaveBeenCalledWith(
      "set-config",
      { key: "android.sdkRoot", value: "~/sdk" },
      { linkedCaller: true }
    );
  });

  it.each([
    ["without", undefined],
    ["with", () => vi.fn()],
  ])("forwards the same secret holder %s a recorder, the one in extra first", async (_, rec) => {
    const registry = mockRegistry();
    const fromCtx = {};
    const fromExtra = {};
    const ctx = {
      artifacts: {},
      flowSecret: fromCtx,
      ...(rec ? { recordChildInvocation: vi.fn(rec) } : {}),
    } as unknown as ToolContext;

    await invokeSubTool(registry, ctx, "e2e-execute", {});
    await invokeSubTool(registry, ctx, "e2e-execute", {}, { flowSecret: fromExtra });

    const calls = vi.mocked(registry.invokeTool).mock.calls;
    expect((calls[0]![2] as { flowSecret?: object }).flowSecret).toBe(fromCtx);
    expect((calls[1]![2] as { flowSecret?: object }).flowSecret).toBe(fromExtra);
  });

  it("mints a distinct id per call", async () => {
    const registry = mockRegistry();
    const recordChildInvocation = vi.fn((_id: string) => vi.fn());
    const ctx = { artifacts: {}, recordChildInvocation } as unknown as ToolContext;

    await invokeSubTool(registry, ctx, "gesture-tap", {});
    await invokeSubTool(registry, ctx, "gesture-tap", {});

    const idA = recordChildInvocation.mock.calls[0]![0];
    const idB = recordChildInvocation.mock.calls[1]![0];
    expect(idA).not.toEqual(idB);
  });

  it("releases the recorded metadata even when the sub-tool throws", async () => {
    const registry = {
      invokeTool: vi.fn(async () => {
        throw new Error("boom");
      }),
    } as unknown as Registry;
    const release = vi.fn();
    const recordChildInvocation = vi.fn((_id: string) => release);
    const ctx = { artifacts: {}, recordChildInvocation } as unknown as ToolContext;

    await expect(invokeSubTool(registry, ctx, "gesture-tap", {})).rejects.toThrow("boom");
    expect(release).toHaveBeenCalledOnce();
  });

  it("forwards the client's secrets to a sub-tool, with and without a recorder", async () => {
    const clientSecrets = new Map([["APP_PASSWORD", "hunter2"]]);
    const registry = mockRegistry();
    const recordChildInvocation = vi.fn((_id: string) => vi.fn());

    await invokeSubTool(
      registry,
      { artifacts: {}, clientSecrets } as unknown as ToolContext,
      "keyboard",
      {}
    );
    await invokeSubTool(
      registry,
      { artifacts: {}, clientSecrets, recordChildInvocation } as unknown as ToolContext,
      "keyboard",
      {}
    );

    expect(vi.mocked(registry.invokeTool).mock.calls[0]![2]).toEqual({ clientSecrets });
    expect(vi.mocked(registry.invokeTool).mock.calls[1]![2]).toMatchObject({ clientSecrets });
  });
});
