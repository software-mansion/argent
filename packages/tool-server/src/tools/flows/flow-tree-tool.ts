import { z } from "zod";
import type { Registry, ToolCapability, ToolDefinition } from "@argent/registry";
import { resolveDevice } from "../../utils/device-info";
import { assertSupported } from "../../utils/capability";
import { ensureDeps } from "../../utils/check-deps";
import { iosRequires } from "../describe/platforms/ios";
import { androidRequires } from "../describe/platforms/android";
import { vegaRequires } from "../describe/platforms/vega";
import { fetchFlowTree } from "./flow-tree";
import { renderFlowTree } from "./flow-tree-text";
import { recordingRunStateOn } from "./flow-utils";

const zodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
});

// Every target with a runner tree (`FLOW_TREE_SOURCES`); harmony has none.
const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  appleRemote: { simulator: true },
  android: { emulator: true, device: true, unknown: true },
  chromium: { app: true },
  vega: { vvd: true },
  macos: { app: true, catalyst: true },
};

/**
 * `e2e-tree`: the tree the e2e runner resolves selectors against, as text. One
 * read with no settle, as `describe` does. It reads with the launch pin of the
 * live recording whose step line ran last on the device, as that recording's
 * next step would; with none, it reads unpinned.
 */
export function createFlowTreeTool(
  registry: Registry
): ToolDefinition<z.infer<typeof zodSchema>, { tree: string }> {
  return {
    id: "e2e-tree",
    description: `Read the tree the e2e runner matches selectors against, as text. Each line is one element in reading order: role, "label", value, id, marks, and frame (x,y,w,h) in the space of a \`tap: { x, y }\` step.
Use when recording an e2e test, to copy an id or a text from a line into a selector. The marks disabled, selected, checked, and unchecked are states a selector can require: \`disabled: true\`, \`selected: true\`, \`checked: true\`, \`checked: false\`. The mark covered means a tap at the element's center reaches a cover that the lines at the top name and count: a tap on it fails, and assert, await, and when count it hidden. Dismiss or wait out the cover first, or scroll the element away from a bar.
Returns { tree }. Fails if the device has no runner tree or the read fails.`,
    zodSchema,
    capability,
    readOnly: true,
    // An Android dump or a physical iPhone read can outlast the MCP adapter's
    // per-attempt timeout, which would abort and re-send the call.
    longRunning: true,
    interaction: {
      startedMsg: () => "Reading e2e runner tree",
      completedMsg: () => "Read e2e runner tree",
      failedMsg: ({ failureSignal }) =>
        `Failed to read e2e runner tree: ${failureSignal.error_code}`,
    },
    services: () => ({}),
    async execute(_services, params) {
      const device = resolveDevice(params.udid);
      // The HTTP gate checks this too; a direct invoke must not fall through
      // to a read that refuses with another tool's name or a plain error.
      assertSupported("e2e-tree", capability, device);
      if (device.platform === "ios") await ensureDeps(iosRequires);
      else if (device.platform === "ios-remote") await ensureDeps(["sim-remote"]);
      else if (device.platform === "android") await ensureDeps(androidRequires);
      else if (device.platform === "vega") await ensureDeps(vegaRequires);
      const target = recordingRunStateOn(device.id)?.treeTarget;
      return { tree: renderFlowTree(await fetchFlowTree(registry, device, target), device.id) };
    },
  };
}
