import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { FAILURE_CODES, FailureError, type ToolDefinition } from "@argent/registry";
import { InvalidToolInputError, isFlagOffered } from "../../utils/capability";

/** Skills whose tools or commands are gated behind a feature flag (and macOS for Lens). */
const SKILL_FEATURE_GATES: Readonly<Record<string, () => boolean>> = {
  "argent-lens": () => process.platform === "darwin" && isFlagOffered("argent-lens"),
  "argent-model-check": () => isFlagOffered("model-checking"),
};

/**
 * Locate the bundled or monorepo `skills/` directory containing `<skill>/SKILL.md`.
 * In the published `@swmansion/argent` bundle, `tool-server.cjs` lives under
 * `dist/` and `bundle-tools.cjs` copies `packages/skills/skills/` to `../skills/`.
 * In the monorepo, `src/` and `dist/` live under `packages/tool-server/`.
 */
export function resolveSkillsDir(fromDir: string = __dirname): string | null {
  const candidates = [
    // Bundled `@swmansion/argent`: `dist/tool-server.cjs` -> `skills/`.
    path.resolve(fromDir, "..", "skills"),
    // Monorepo: `packages/tool-server/{src,dist}/tools/system/` -> `packages/skills/skills/`.
    path.resolve(fromDir, "..", "..", "..", "..", "skills", "skills"),
  ];
  for (const dir of candidates) {
    if (isSkillsRoot(dir)) return dir;
  }
  return null;
}

function isSkillsRoot(dir: string): boolean {
  // Check for a known bundled Argent skill so an unrelated `skills/` folder
  // cannot be mistaken for Argent's skills root.
  return fs.existsSync(path.join(dir, "argent-create-e2e", "SKILL.md"));
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(rootReal + path.sep);
}

function resolveRegularFileInside(rootReal: string, filePath: string): string | null {
  try {
    const resolved = fs.realpathSync(filePath);
    if (!isInsideRoot(rootReal, resolved)) return null;
    if (!fs.statSync(resolved).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

function readConfinedFile(rootReal: string, filePath: string): string {
  const resolved = resolveRegularFileInside(rootReal, filePath);
  if (!resolved) {
    throw new FailureError("Requested skill file is missing or outside the bundled skills root.", {
      error_code: FAILURE_CODES.ARGENT_UNCLASSIFIED_FAILURE,
      failure_stage: "get_skill_file_unreadable",
      failure_area: "tool_server",
      error_kind: "not_found",
    });
  }
  return fs.readFileSync(resolved, "utf8");
}

function extractFrontmatterDescription(src: string): string {
  const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return "";
  try {
    const parsed: unknown = parseYaml(match[1]);
    if (parsed && typeof parsed === "object" && "description" in parsed) {
      const desc = (parsed as { description?: unknown }).description;
      if (typeof desc === "string") return desc.replace(/\s+/g, " ").trim();
    }
  } catch {
    // Fall through to empty description on malformed frontmatter.
  }
  return "";
}

interface SkillSummary {
  name: string;
  description: string;
  references: string[];
}

function listReferences(rootReal: string, skillDir: string): string[] {
  const refsDir = path.join(skillDir, "references");
  try {
    const refsDirReal = fs.realpathSync(refsDir);
    if (!isInsideRoot(rootReal, refsDirReal)) return [];
    return fs
      .readdirSync(refsDirReal, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith(".md"))
      .filter((entry) => resolveRegularFileInside(rootReal, path.join(refsDirReal, entry.name)))
      .map((entry) => `references/${entry.name}`)
      .sort();
  } catch {
    return [];
  }
}

function discoverSkillNames(rootReal: string): string[] {
  return fs
    .readdirSync(rootReal, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => {
      const gate = SKILL_FEATURE_GATES[name];
      if (gate && !gate()) return false;
      return resolveRegularFileInside(rootReal, path.join(rootReal, name, "SKILL.md")) !== null;
    })
    .sort();
}

function buildSkillSummaries(rootReal: string, skillNames: string[]): SkillSummary[] {
  return skillNames.map((name) => {
    const dir = path.join(rootReal, name);
    let description = "";
    try {
      const src = readConfinedFile(rootReal, path.join(dir, "SKILL.md"));
      description = extractFrontmatterDescription(src);
    } catch {
      // Isolate per-skill read failures when listing.
    }
    return {
      name,
      description,
      references: listReferences(rootReal, dir),
    };
  });
}

const CROSS_SKILL_LINK = /^(?:\.\.\/)+([a-z0-9-]+)\/(SKILL\.md|references\/[A-Za-z0-9._-]+\.md)$/;

const zodSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Skill name to read (e.g. `argent-create-e2e`, `argent-targets`, `argent-profiler`). Omit to list available skills."
    ),
  reference: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Optional reference guide linked from a skill (e.g. `references/ios-device-setup.md` or `ios-device-setup.md`; trailing `#anchor` fragments are ignored)."
    ),
});

type Params = z.infer<typeof zodSchema>;

type GetSkillResult =
  | { skills: SkillSummary[] }
  | { name: string; references: string[]; content: string }
  | { name: string; reference: string; content: string };

export function createGetSkillTool(
  resolveDir: () => string | null = resolveSkillsDir
): ToolDefinition<Params, GetSkillResult> {
  return {
    id: "get-skill",
    description: `Read an Argent workflow skill or one of its reference guides (or omit \`name\` to list available skills).
Use when your host does not load Argent skills from disk and you need step-by-step guidance for a workflow named in the server instructions or a tool description.
Returns the skill list when \`name\` is omitted, or the requested Markdown guide (plus available references when reading a \`SKILL.md\`). Fails if \`name\` or \`reference\` is unknown.`,
    zodSchema,
    searchHint:
      "skill skills guide workflow reference docs instructions e2e profiler debugger targets ui testing lens",
    readOnly: true,
    interaction: {
      startedMsg: ({ params }) =>
        params.name
          ? `Reading skill ${params.name}${params.reference ? ` (${params.reference})` : ""}`
          : "Listing Argent skills",
      completedMsg: ({ params }) =>
        params.name
          ? `Read skill ${params.name}${params.reference ? ` (${params.reference})` : ""}`
          : "Listed Argent skills",
      failedMsg: ({ failureSignal }) => `Failed to read skill: ${failureSignal.error_code}`,
    },
    services: () => ({}),
    async execute(_services, params) {
      const skillsDir = resolveDir();
      if (!skillsDir) {
        throw new FailureError(
          "Bundled Argent skills directory could not be found in this installation.",
          {
            error_code: FAILURE_CODES.ARGENT_UNCLASSIFIED_FAILURE,
            failure_stage: "get_skill_dir_missing",
            failure_area: "tool_server",
            error_kind: "not_found",
          }
        );
      }

      const rootReal = fs.realpathSync(skillsDir);
      const skillNames = discoverSkillNames(rootReal);
      if (params.reference && !params.name) {
        throw new InvalidToolInputError(
          `Pass \`name\` together with \`reference\`. Available skills: ${skillNames.join(", ")}.`,
          { failure_stage: "get_skill_params" }
        );
      }

      if (!params.name) {
        return { skills: buildSkillSummaries(rootReal, skillNames) };
      }

      if (!skillNames.includes(params.name)) {
        throw new InvalidToolInputError(
          `There is no skill named "${params.name}". Available skills: ${skillNames.join(", ")}.`,
          { failure_stage: "get_skill_not_found" }
        );
      }

      const skillName = params.name;
      const skillDir = path.join(rootReal, skillName);
      const references = listReferences(rootReal, skillDir);
      if (!params.reference) {
        const content = readConfinedFile(rootReal, path.join(skillDir, "SKILL.md"));
        return { name: skillName, references, content };
      }

      const hashIdx = params.reference.indexOf("#");
      const cleaned = (hashIdx === -1 ? params.reference : params.reference.slice(0, hashIdx))
        .trim()
        .replace(/^\.\//, "");

      if (cleaned === "SKILL.md" || cleaned === "../SKILL.md") {
        const content = readConfinedFile(rootReal, path.join(skillDir, "SKILL.md"));
        return { name: skillName, references, content };
      }

      const crossMatch = CROSS_SKILL_LINK.exec(cleaned);
      if (crossMatch) {
        const [, targetName, targetFile] = crossMatch;
        if (targetName && skillNames.includes(targetName)) {
          const targetDir = path.join(rootReal, targetName);
          const targetRefs = listReferences(rootReal, targetDir);
          if (targetFile === "SKILL.md") {
            const content = readConfinedFile(rootReal, path.join(targetDir, "SKILL.md"));
            return { name: targetName, references: targetRefs, content };
          }
          if (targetRefs.includes(targetFile!)) {
            const content = readConfinedFile(rootReal, path.join(targetDir, targetFile!));
            return { name: targetName, reference: targetFile!, content };
          }
        }
      }

      if (cleaned) {
        const normalized = cleaned.startsWith("references/") ? cleaned : `references/${cleaned}`;
        const matched = references.find((ref) => ref === normalized);
        if (matched) {
          const content = readConfinedFile(rootReal, path.join(skillDir, matched));
          return { name: skillName, reference: matched, content };
        }
      }

      const hint =
        references.length > 0
          ? `Available references for "${skillName}": ${references.join(", ")}.`
          : `Skill "${skillName}" has no reference files.`;
      throw new InvalidToolInputError(
        `There is no reference named "${params.reference}" in skill "${skillName}". ${hint}`,
        { failure_stage: "get_skill_reference_not_found" }
      );
    },
  };
}

export const getSkillTool = createGetSkillTool();
