import { describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { ToolNotFoundError } from "@argent/registry";
import { createAwaitUiElementTool } from "../../src/tools/await-ui-element";
import { assertSupported } from "../../src/utils/capability";
import { resolveDevice } from "../../src/utils/device-info";
import { directiveCommandHint, UNHINTED_DIRECTIVE_KEYS } from "../../src/tools/flows/flow-add-step";
import { STEP_DIRECTIVE_KEYS } from "../../src/tools/flows/flow-utils";

const IOS = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape

/** A registry whose `await-ui-element` always reports the condition met. */
function registryWhereWaitSucceeds(): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "await-ui-element") return { success: true, elapsed: 120 };
      throw new ToolNotFoundError(id);
    }),
    getTool: vi.fn(() => undefined),
  } as unknown as Registry;
}

describe("a recorded wait on a remote simulator", () => {
  // The wait tool itself accepts a remote sim: it polls the same AX tree through
  // describeIos, which the ax-service blueprint routes over the sim-remote
  // tunnel. FLOW_TREE_SOURCES answers for one with its own `ios-remote` arm onto
  // the iOS accessibility tree, pinned in flow-remote-tree.test.ts.
  it("is reachable on ios-remote: await-ui-element accepts the device", () => {
    const tool = createAwaitUiElementTool(registryWhereWaitSucceeds());
    expect(tool.capability?.appleRemote).toEqual({ simulator: true });
    expect(() =>
      assertSupported("await-ui-element", tool.capability, resolveDevice(`remote:${IOS}`))
    ).not.toThrow();
  });
});

describe("a flow-directive name points at the tool that records it", () => {
  it("answers EVERY directive the parser accepts, or lists it as deliberately unanswered", () => {
    const unanswered = STEP_DIRECTIVE_KEYS.filter((key) => directiveCommandHint(key) === undefined);
    expect([...unanswered].sort()).toEqual([...UNHINTED_DIRECTIVE_KEYS].sort());
  });
});
