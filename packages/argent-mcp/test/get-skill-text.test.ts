import { describe, it, expect } from "vitest";
import { getSkillText } from "../src/get-skill-text.js";

describe("getSkillText", () => {
  it("renders a skill listing as compact Markdown", () => {
    const text = getSkillText({
      skills: [
        {
          name: "argent-create-e2e",
          description: "Create and replay e2e tests.",
          references: ["references/e2e-yaml.md", "references/live-authoring.md"],
        },
        {
          name: "argent-lens",
          description: "Propose UI design variants.",
          references: [],
        },
      ],
    });

    expect(text).toBe(
      [
        "Available Argent skills (call `get-skill` with `name`, and optional `reference` for follow-up guides):",
        "",
        "- `argent-create-e2e`: Create and replay e2e tests.",
        "  References: `references/e2e-yaml.md`, `references/live-authoring.md`",
        "- `argent-lens`: Propose UI design variants.",
      ].join("\n")
    );
  });

  it("renders a skill body verbatim with a reference footer when references exist", () => {
    const text = getSkillText({
      name: "argent-profiler",
      references: ["references/native-profiler.md"],
      content: "# Profiler\n\nMeasure first.\n",
    });

    expect(text).toBe(
      [
        "# Profiler",
        "",
        "Measure first.",
        "",
        "---",
        'References for `argent-profiler` (read with `get-skill({ name: "argent-profiler", reference: "<path>" })`): `references/native-profiler.md`',
      ].join("\n")
    );
  });

  it("renders a skill without references and a reference guide as plain Markdown", () => {
    expect(
      getSkillText({
        name: "argent-lens",
        references: [],
        content: "# Lens\n\nStage variants.\n",
      })
    ).toBe("# Lens\n\nStage variants.");

    expect(
      getSkillText({
        name: "argent-targets",
        reference: "references/tv.md",
        content: "# TV\n\nUse focus navigation.\n",
      })
    ).toBe("# TV\n\nUse focus navigation.");
  });

  it("normalizes CRLF line endings so control-character escaping does not leave \\u000d", () => {
    const text = getSkillText({
      name: "argent-targets",
      reference: "references/tv.md",
      content: "---\r\nname: tv\r\n---\r\n# TV\r\n\r\nLine 1\r\n",
    });
    expect(text).toBe("---\nname: tv\n---\n# TV\n\nLine 1");
  });

  it("returns undefined for unknown shapes so callers fall back to JSON", () => {
    expect(getSkillText(null)).toBeUndefined();
    expect(getSkillText({ unexpected: true })).toBeUndefined();
    expect(getSkillText({ skills: [{ name: 123 }] })).toBeUndefined();
  });
});
