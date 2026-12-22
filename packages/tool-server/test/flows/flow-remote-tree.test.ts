import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, Registry } from "@argent/registry";

// The flow tree on a remote (cloud) simulator. A remote sim is an iOS simulator
// reached over the argent-cloud tunnel, and the ax-service blueprint serves it -
// so a flow reads the same accessibility tree there that it reads on a local
// simulator.
//
// Nothing here stubs `fetchFlowTree`: the point is which SOURCE it dispatches
// to. Without an `ios-remote` entry in the source table every selector,
// `await: { idle: true }` and `snapshot: { cropOn }` would fail, and the settle
// a coordinate gesture takes before it dispatches would be skipped.

import { axServiceRef, type AXTreeResponse } from "../../src/blueprints/ax-service";
import { createAwaitUiElementTool } from "../../src/tools/await-ui-element";
import { assertSupported } from "../../src/utils/capability";
import { fetchFlowTree } from "../../src/tools/flows/flow-tree";
import { resolveDevice } from "../../src/utils/device-info";
import { withConnectedLibrary } from "../helpers/connected-library";

const IOS = "00000000-0000-0000-0000-0000000000ab";
const REMOTE = `remote:${IOS}`;
const APP = "com.acme.app";

const ROW_FRAME = { x: 0, y: 0.1, width: 1, height: 0.05 };

/** One ax-service `tree` answer: the app root and one labelled row. */
const TREE: AXTreeResponse = {
  alertVisible: false,
  screenFrame: { width: 390, height: 844 },
  nodes: [
    { index: 0, label: "Acme", bundleId: APP },
    { index: 1, parentIndex: 0, label: "Log In", traits: ["staticText"], frame: ROW_FRAME },
  ],
  truncated: false,
  foregroundApp: APP,
  interfaceOrientation: "portrait",
  treeVersion: 3,
};

/** The service URNs resolved, so a test can assert WHICH source was read. */
type Resolved = [string, Record<string, unknown>];

function axService(resolved: Resolved[]) {
  return vi.fn(async (urn: string, options: Record<string, unknown>) => {
    resolved.push([urn, options]);
    return { degraded: false, tree: vi.fn(async () => TREE) };
  });
}

/** The tree a flow reads on `device`, with the launched app pinned. */
async function readTree(device: DeviceInfo, resolved: Resolved[]) {
  const registry = withConnectedLibrary({
    resolveService: axService(resolved),
  } as unknown as Registry);
  return fetchFlowTree(registry, device, { bundleId: APP });
}

let resolved: Resolved[];

beforeEach(() => {
  resolved = [];
  vi.clearAllMocks();
});

describe("a flow reads the accessibility tree on a remote simulator", () => {
  it("resolves a remote udid to its own platform, which the source table keys on", () => {
    expect(resolveDevice(REMOTE).platform).toBe("ios-remote");
  });

  it("reads the ax-service tree of the remote device", async () => {
    const device = resolveDevice(REMOTE);
    const tree = await readTree(device, resolved);

    const ref = axServiceRef(device);
    expect(resolved).toEqual([[ref.urn, ref.options]]);
    expect(tree.source).toBe("ax-service");
    expect(JSON.stringify(tree.tree)).toContain("Log In");
  });

  it("returns the tree a local simulator returns from the same payload", async () => {
    // Same source, same adapter, same tree: if these diverge, the remote arm
    // has stopped being the iOS arm.
    const local = await readTree(resolveDevice(IOS), []);
    const remote = await readTree(resolveDevice(REMOTE), []);

    expect(remote).toEqual(local);
  });
});

describe("a wait step on a remote simulator", () => {
  // The wait tool polls the same AX tree through describeIos, which the
  // ax-service blueprint routes over the argent-cloud tunnel.
  it("runs: await-ui-element accepts the device", () => {
    const tool = createAwaitUiElementTool({} as Registry);
    expect(tool.capability?.appleRemote).toEqual({ simulator: true });
    expect(() =>
      assertSupported("await-ui-element", tool.capability, resolveDevice(REMOTE))
    ).not.toThrow();
  });
});
