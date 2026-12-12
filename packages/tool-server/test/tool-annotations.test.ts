import { describe, expect, it } from "vitest";
import { createRegistry } from "../src/utils/setup-registry";
import { definitionsById } from "./helpers/catalog";

// Clients ignore `destructiveHint` on a read-only tool, and Claude Code runs a
// read-only tool without a prompt in plan mode. A tool that sets both would
// therefore run as harmless.
describe("tool annotations", () => {
  it("no tool is both readOnly and destructive", () => {
    const both = [...definitionsById(createRegistry())]
      .filter(([, def]) => def.readOnly && def.destructive)
      .map(([id]) => id);
    expect(both).toEqual([]);
  });

  it("marks profiler start tools that can terminate/relaunch an app as destructive", () => {
    const defs = definitionsById(createRegistry());
    expect(defs.get("native-profiler-start")?.destructive).toBe(true);
    expect(defs.get("native-profiler-launch-analysis")?.destructive).toBe(true);
    expect(defs.get("react-profiler-start")?.destructive).toBe(true);
  });
});
