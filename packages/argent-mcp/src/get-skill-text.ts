/**
 * How `get-skill` reaches an agent. The tool-server JSON stays structured for
 * the SDK, CLI, and tests, while MCP returns clean Markdown without JSON string
 * escaping. Unknown shapes return `undefined` and fall back to `toMcpContent`.
 */

type Entry = Record<string, unknown>;

function isRecord(value: unknown): value is Entry {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSkillSummary(
  value: unknown
): value is { name: string; description: string; references: string[] } {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.description === "string" &&
    isStringArray(value.references)
  );
}

export function getSkillText(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined;

  if (Array.isArray(result.skills) && result.skills.every(isSkillSummary)) {
    const lines = [
      "Available Argent skills (call `get-skill` with `name`, and optional `reference` for follow-up guides):",
      "",
    ];
    for (const skill of result.skills) {
      lines.push(
        skill.description ? `- \`${skill.name}\`: ${skill.description}` : `- \`${skill.name}\``
      );
      if (skill.references.length > 0) {
        lines.push(`  References: ${skill.references.map((r) => `\`${r}\``).join(", ")}`);
      }
    }
    return lines.join("\n");
  }

  if (typeof result.name === "string" && typeof result.content === "string") {
    const body = result.content.replace(/\r\n?/g, "\n").trimEnd();
    if (typeof result.reference === "string") {
      return body;
    }
    if (isStringArray(result.references)) {
      if (result.references.length === 0) return body;
      const refs = result.references.map((r) => `\`${r}\``).join(", ");
      return `${body}\n\n---\nReferences for \`${result.name}\` (read with \`get-skill({ name: "${result.name}", reference: "<path>" })\`): ${refs}`;
    }
  }

  return undefined;
}
