import { describe, expect, it } from "vitest";
import { createRegistry, listToolDefinitions } from "../src/utils/setup-registry";

/**
 * Every nested `z.object(...)` inside a registered tool schema should declare
 * `.strict()` (or an explicit catchall such as `.passthrough()`) so typos in
 * nested parameters are refused rather than silently stripped.
 */
function findUnstrictNestedObjects(schema: unknown, at: string, out: string[]): void {
  if (!schema || typeof schema !== "object" || !("def" in schema)) return;
  const def = (schema as { def: Record<string, any> }).def;
  switch (def.type) {
    case "object": {
      if (at !== "" && def.catchall === undefined) out.push(at);
      for (const [k, v] of Object.entries(def.shape as Record<string, unknown>)) {
        findUnstrictNestedObjects(v, at ? `${at}.${k}` : k, out);
      }
      break;
    }
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
    case "catch":
      findUnstrictNestedObjects(def.innerType, at, out);
      break;
    case "array":
      findUnstrictNestedObjects(def.element, `${at}[]`, out);
      break;
    case "tuple":
      for (const [i, item] of (def.items as unknown[]).entries()) {
        findUnstrictNestedObjects(item, `${at}[${i}]`, out);
      }
      if (def.rest) findUnstrictNestedObjects(def.rest, `${at}[...]`, out);
      break;
    case "union":
      for (const [i, opt] of (def.options as unknown[]).entries()) {
        findUnstrictNestedObjects(opt, `${at}|${i}`, out);
      }
      break;
    case "record":
      findUnstrictNestedObjects(def.valueType, `${at}.*`, out);
      break;
    case "pipe":
      findUnstrictNestedObjects(def.in, at, out);
      break;
  }
}

describe("nested tool object schemas", () => {
  it("declares explicit strictness (or catchall) on every nested object across all registered tools", () => {
    const defs = listToolDefinitions(createRegistry());
    const unstrict: string[] = [];
    for (const [id, def] of defs) {
      const hits: string[] = [];
      findUnstrictNestedObjects(def.zodSchema, "", hits);
      for (const h of hits) unstrict.push(`${id}.${h}`);
    }
    expect(unstrict).toEqual([]);
  });

  it("refuses unknown keys inside nested objects for real tools", async () => {
    const registry = createRegistry();
    await expect(
      registry.invokeTool("run-sequence", {
        udid: "SIM-1",
        steps: [{ tool: "gesture-tap", args: { x: 0.5, y: 0.5 }, delayMS: 100 }],
      })
    ).rejects.toThrow("unknown parameter `steps.0.delayMS`");

    await expect(
      registry.invokeTool("profiler-cpu-query", {
        device_id: "SIM-1",
        mode: "top_functions",
        time_window_ms: { start: 0, end: 100, extra: 1 },
      })
    ).rejects.toThrow("unknown parameter `time_window_ms.extra`");
  });
});
