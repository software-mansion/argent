import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { zodObjectToJsonSchema, type Registry } from "@argent/registry";
import {
  IDLE_DEFAULT_STABLE_FOR_MS,
  IDLE_POLL_MS,
  IDLE_SETTLE_SPAN_MS,
  idleMinimumTimeoutMs,
  parseFlow,
} from "../../src/tools/flows/flow-utils";
import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import { parseStepLine } from "../../src/tools/flows/flow-step-line";

const SKILL_DIR = path.resolve(__dirname, "../../../skills/skills/argent-create-e2e");

function examples(file: string, language: string): string[] {
  const text = readFileSync(path.join(SKILL_DIR, file), "utf8");
  const codeFence = new RegExp("^```" + language + "\\n([\\s\\S]*?)^```$", "gm");
  return Array.from(text.matchAll(codeFence), (match) => match[1]!);
}

describe("E2E skill examples", () => {
  it.each([
    "SKILL.md",
    "references/e2e-yaml.md",
    "references/network-checks.md",
    "references/local-scripts.md",
    "references/visual-checks.md",
  ])("parses the YAML examples in %s", (file) => {
    const snippets = examples(file, "yaml");
    expect(snippets.length).toBeGreaterThan(0);
    for (const snippet of snippets) {
      const parsed: unknown = parseYaml(snippet);
      if (Array.isArray(parsed)) {
        for (const step of parsed) {
          expect(() => parseStepLine(stringifyYaml(step)), snippet).not.toThrow();
        }
      } else {
        expect(() => parseFlow(snippet), snippet).not.toThrow();
      }
    }
  });

  it("parses the step sent by the recorder example", () => {
    const [example] = examples("SKILL.md", "json");
    expect(example).toBeDefined();
    const { step } = JSON.parse(example!) as { step: string };
    expect(() => parseStepLine(step)).not.toThrow();
  });

  it("parses the inline examples in the directive guide", () => {
    const text = readFileSync(path.join(SKILL_DIR, "references/e2e-yaml.md"), "utf8");
    const snippets = Array.from(
      text.matchAll(/^\| `[\w-]+`\s+\| `([^`]+)`/gm),
      (match) => match[1]!
    );
    expect(snippets.length).toBeGreaterThan(0);
    for (const step of snippets) {
      expect(() => parseStepLine(step), step).not.toThrow();
    }
  });
});

describe("idle timeout", () => {
  it("accepts the minimum timeout and rejects a shorter one", () => {
    for (const stableFor of [IDLE_DEFAULT_STABLE_FOR_MS, 800]) {
      const smallest = Math.max(IDLE_SETTLE_SPAN_MS, stableFor) + IDLE_POLL_MS;
      expect(idleMinimumTimeoutMs(stableFor)).toBe(smallest);
      const step = (t: number): string =>
        `steps:\n  - await: { idle: true, stableFor: ${stableFor}, timeout: ${t} }\n`;
      expect(() => parseFlow(step(smallest)), `${stableFor}`).not.toThrow();
      expect(() => parseFlow(step(smallest - 1)), `${stableFor}`).toThrow(
        new RegExp(`at least ${smallest}ms`)
      );
    }
  });
});

/**
 * `project_root` is the only agent-facing statement of where a `script:` path
 * resolves from, so that claim is pinned here rather than left to prose review.
 */
describe("create-flow script docs", () => {
  it("lists a script path among what an e2e_test_path run re-anchors", () => {
    // `project_root` still names the script's working directory either way; it
    // is the RESOLUTION that moves to the YAML, and a `script:` path is the
    // third thing that moves with it.
    const schema = zodObjectToJsonSchema(
      createRunFlowTool({} as unknown as Registry).zodSchema!
    ) as { properties: Record<string, { description?: string }> };
    const projectRoot = schema.properties.project_root?.description;
    expect(projectRoot, "`project_root` no longer describes itself").toBeDefined();
    expect(projectRoot!).toMatch(/with e2e_test_path[^.]*script:/);
  });
});
