import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import type { DescribeTreeData } from "../../src/tools/describe/contract";

const fetchFlowTree = vi.fn<(...args: unknown[]) => Promise<DescribeTreeData>>();
vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: (...args: unknown[]) => fetchFlowTree(...args),
}));

const ensureDeps = vi.fn<(deps: readonly string[]) => Promise<void>>();
vi.mock("../../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/check-deps")>()),
  ensureDeps: (deps: readonly string[]) => ensureDeps(deps),
}));

vi.mock("../../src/utils/harmony-flag", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/utils/harmony-flag")>()),
  isHarmonyEnabled: () => true,
}));

let macosApps = true;
vi.mock("@argent/configuration-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/configuration-core")>()),
  isFeatureEnabled: (flag: string) => flag !== "macos-apps" || macosApps,
}));

import { createFlowTreeTool } from "../../src/tools/flows/flow-tree-tool";

const registry = {} as Registry;
const tool = createFlowTreeTool(registry);
const execute = (udid: string) => tool.execute!({}, { udid }, undefined as never);

describe("e2e-tree", () => {
  beforeEach(() => {
    fetchFlowTree.mockReset();
    ensureDeps.mockReset();
    ensureDeps.mockResolvedValue();
    macosApps = true;
  });

  it("reads the runner tree once, with no launch pin, and returns its text", async () => {
    fetchFlowTree.mockResolvedValue({
      source: "android-devtools",
      tree: {
        role: "Screen",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "StaticText",
            label: "Airplane mode",
            identifier: "android:id/title",
            frame: { x: 0.175, y: 0.438, width: 0.317, height: 0.03 },
            children: [],
          },
        ],
      },
    });

    const result = await execute("emulator-5554");

    expect(fetchFlowTree).toHaveBeenCalledTimes(1);
    const [reg, device, target] = fetchFlowTree.mock.calls[0]!;
    expect(reg).toBe(registry);
    expect(device).toMatchObject({ platform: "android", id: "emulator-5554" });
    expect(target).toBeUndefined();
    expect(result.tree.split("\n").at(-1)).toBe(
      'StaticText "Airplane mode" id=android:id/title  (0.175,0.438,0.317,0.03)'
    );
  });

  it("passes the read's error through instead of an empty tree", async () => {
    fetchFlowTree.mockImplementation(async () => {
      throw new Error("the helper is not installed");
    });
    await expect(execute("emulator-5554")).rejects.toThrow("the helper is not installed");
  });

  // A direct invoke, past the HTTP gate, refuses as e2e-tree before any read.
  it("refuses a HarmonyOS device, which has no runner tree", async () => {
    await expect(execute("harmony-127.0.0.1:5555")).rejects.toThrow(
      "Tool 'e2e-tree' is not supported on harmony"
    );
    expect(fetchFlowTree).not.toHaveBeenCalled();
  });

  it("names e2e-tree when the macos-apps flag is off", async () => {
    macosApps = false;
    await expect(execute("macos-app-com.example.fixture")).rejects.toThrow(
      "Tool 'e2e-tree' is not supported on macos app (the macos-apps flag is off"
    );
    expect(fetchFlowTree).not.toHaveBeenCalled();
  });

  it("reports a missing host tool before it reads", async () => {
    ensureDeps.mockRejectedValue(new Error("adb is not installed"));
    await expect(execute("emulator-5554")).rejects.toThrow("adb is not installed");
    expect(ensureDeps).toHaveBeenCalledWith(["adb"]);
    expect(fetchFlowTree).not.toHaveBeenCalled();
  });
});
