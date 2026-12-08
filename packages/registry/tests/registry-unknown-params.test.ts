/**
 * Zod strips unknown keys by default, so a stale or misspelled argument used to
 * be dropped and the call ran without it. `registerTool` now makes a tool's
 * schema refuse unknown top-level keys, unless the schema sets its own catchall.
 */
import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { Registry } from "../src/registry";

function register(registry: Registry, zodSchema: z.ZodObject<any>) {
  const execute = vi.fn(async (_services: unknown, params: unknown) => params);
  registry.registerTool({ id: "thing", zodSchema, services: () => ({}), execute });
  return execute;
}

describe("Registry -- unknown params", () => {
  it("refuses an unknown key and runs nothing", async () => {
    const registry = new Registry();
    const execute = register(registry, z.object({ count: z.number().optional() }));

    await expect(registry.invokeTool("thing", { count: 1, countt: 2 })).rejects.toThrow(
      "unknown parameter `countt`"
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("advertises that unknown keys are refused", () => {
    const registry = new Registry();
    register(registry, z.object({ count: z.number().optional() }));

    expect(registry.getTool("thing")?.inputSchema).toMatchObject({ additionalProperties: false });
  });

  it("advertises an open schema for a tool that takes former param names", async () => {
    const registry = new Registry();
    const execute = vi.fn(async (_services: unknown, params: unknown) => params);
    registry.registerTool({
      id: "e2e-execute",
      zodSchema: z.object({ e2e_test_path: z.string() }),
      services: () => ({}),
      execute,
    });

    expect(registry.getTool("e2e-execute")?.inputSchema).not.toHaveProperty("additionalProperties");
    await expect(registry.invokeTool("e2e-execute", { flow_path: "a.yaml" })).resolves.toEqual({
      e2e_test_path: "a.yaml",
    });
    await expect(
      registry.invokeTool("e2e-execute", { e2e_test_path: "a.yaml", junk: 1 })
    ).rejects.toThrow("unknown parameter `junk`");
  });

  it("keeps a schema's own catchall", async () => {
    const registry = new Registry();
    register(registry, z.object({ count: z.number().optional() }).passthrough());

    await expect(registry.invokeTool("thing", { extra: true })).resolves.toEqual({ extra: true });
  });
});
