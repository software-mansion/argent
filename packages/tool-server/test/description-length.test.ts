import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRegistry } from "../src/utils/setup-registry";
import { renderFlagGated } from "../src/utils/flag-gated-text";
import { definitionsById } from "./helpers/catalog";

vi.mock("@argent/configuration-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@argent/configuration-core")>();
  return { ...actual, isFlagEnabled: vi.fn(() => false) };
});

/**
 * Claude Code cuts an MCP tool description longer than 4,096 characters and
 * ends it with "… [truncated]", so the rest never reaches the model. Only a
 * tool loaded later through ToolSearch gets 16,384 characters (Claude Code
 * 2.1.316; `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` overrides both). With tool
 * search off every tool is sent up front, so the 4,096 limit applies to every
 * tool, not only the `alwaysLoad` ones. Measured with every flag span on: the
 * longest text any user gets.
 */
const CLAUDE_CODE_DESCRIPTION_LIMIT = 4096;

describe("tool descriptions", () => {
  const registryDefs = definitionsById(createRegistry());
  const tools = [...registryDefs].map(([id, def]) => ({
    id,
    length: renderFlagGated(def.description ?? "", () => true).length,
  }));

  it(`fit in Claude Code's ${CLAUDE_CODE_DESCRIPTION_LIMIT}-character limit`, () => {
    expect(tools.filter(({ length }) => length > CLAUDE_CODE_DESCRIPTION_LIMIT)).toEqual([]);
  });

  it("lists only alwaysLoad tools on the Core tools line of SERVER_INSTRUCTIONS", () => {
    const src = readFileSync(resolve(__dirname, "../../argent-mcp/src/instructions.ts"), "utf8");
    const coreLine = src
      .split("\n")
      .find((line) => line.includes("Core tools (call directly, no search needed):"));
    expect(coreLine).toBeDefined();
    const listed = [...coreLine!.matchAll(/`([a-z0-9-]+)\(/g)].map((m) => m[1]!);
    expect(listed.length).toBeGreaterThan(0);
    for (const id of listed) {
      expect(registryDefs.get(id)?.alwaysLoad, `${id} must be alwaysLoad`).toBe(true);
    }
  });
});
