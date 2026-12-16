import { describe, expect, it, vi } from "vitest";
import { Registry } from "@argent/registry";
import { gestureCustomTool } from "../src/tools/gesture-custom";

describe("gesture-custom with no events", () => {
  it("is refused before any device service, instead of passing while sending nothing", async () => {
    const registry = new Registry();
    registry.registerTool(gestureCustomTool);
    const resolveService = vi
      .spyOn(registry, "resolveService")
      .mockRejectedValue(new Error("Unexpected service resolution"));

    await expect(
      registry.invokeTool("gesture-custom", { udid: "emulator-5554", events: [] })
    ).rejects.toThrow(/Pass at least one event\. To keep a held finger down, send a Move/);
    expect(resolveService).not.toHaveBeenCalled();
  });
});
