import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TOOL_ID_ALIASES } from "@argent/registry";
import { setFlag, unsetFlag } from "@argent/configuration-core";
import { createGetSkillTool, getSkillTool, resolveSkillsDir } from "../src/tools/system/get-skill";
import { createRegistry, listToolDefinitions } from "../src/utils/setup-registry";
import { InvalidToolInputError } from "../src/utils/capability";
import { scopeTempHome } from "./helpers/temp-home";

scopeTempHome("argent-get-skill-home-");

describe("get-skill tool", () => {
  afterEach(() => {
    unsetFlag("argent-lens", "global");
  });

  it("lists available skills with descriptions and references, hiding argent-lens by default", async () => {
    const res = await getSkillTool.execute({}, {});
    expect("skills" in res).toBe(true);
    if (!("skills" in res)) return;

    const names = res.skills.map((s) => s.name);
    expect(names).toContain("argent-create-e2e");
    expect(names).toContain("argent-targets");
    expect(names).toContain("argent-metro-debugger");
    expect(names).toContain("argent-profiler");
    expect(names).toContain("argent-ui-testing");
    expect(names).not.toContain("argent-lens");

    for (const skill of res.skills) {
      expect(skill.description.length).toBeGreaterThan(20);
      expect(Array.isArray(skill.references)).toBe(true);
    }
  });

  it("exposes argent-lens on macOS when the argent-lens flag is enabled", async () => {
    if (process.platform !== "darwin") return;
    setFlag("argent-lens", true, "global");

    const listed = await getSkillTool.execute({}, {});
    expect("skills" in listed).toBe(true);
    if ("skills" in listed) {
      expect(listed.skills.map((s) => s.name)).toContain("argent-lens");
    }

    const lens = await getSkillTool.execute({}, { name: "argent-lens" });
    expect("content" in lens).toBe(true);
    if ("content" in lens) {
      expect(lens.content).toContain("propose_variant");
    }
  });

  it("reads a skill SKILL.md verbatim from the single source on disk", async () => {
    const skillsDir = resolveSkillsDir();
    expect(skillsDir).not.toBeNull();

    const res = await getSkillTool.execute({}, { name: "argent-create-e2e" });
    expect("content" in res && "references" in res).toBe(true);
    if (!("content" in res && "references" in res)) return;

    const expected = fs.readFileSync(
      path.join(skillsDir!, "argent-create-e2e", "SKILL.md"),
      "utf8"
    );
    expect(res.name).toBe("argent-create-e2e");
    expect(res.content).toBe(expected);
    expect(res.references).toContain("references/e2e-yaml.md");
  });

  it("reads reference files with prefixes, #anchors, parent SKILL.md, and cross-skill links", async () => {
    const full = await getSkillTool.execute(
      {},
      { name: "argent-targets", reference: "references/ios-device-setup.md" }
    );
    const bareWithAnchor = await getSkillTool.execute(
      {},
      { name: "argent-targets", reference: "ios-device-setup.md#trust" }
    );
    expect("reference" in full && "reference" in bareWithAnchor).toBe(true);
    if (!("reference" in full && "reference" in bareWithAnchor)) return;

    expect(full.reference).toBe("references/ios-device-setup.md");
    expect(bareWithAnchor.reference).toBe("references/ios-device-setup.md");
    expect(bareWithAnchor.content).toBe(full.content);

    const parentSkill = await getSkillTool.execute(
      {},
      { name: "argent-create-e2e", reference: "../SKILL.md#verify-the-recording" }
    );
    expect("references" in parentSkill).toBe(true);
    if ("references" in parentSkill) {
      expect(parentSkill.name).toBe("argent-create-e2e");
      expect(parentSkill.content).toContain("Verify the recording");
    }

    const crossSkill = await getSkillTool.execute(
      {},
      {
        name: "argent-targets",
        reference: "../../argent-metro-debugger/SKILL.md#inspect-network-requests",
      }
    );
    expect("references" in crossSkill).toBe(true);
    if ("references" in crossSkill) {
      expect(crossSkill.name).toBe("argent-metro-debugger");
      expect(crossSkill.content.length).toBeGreaterThan(100);
    }

    const crossRef = await getSkillTool.execute(
      {},
      {
        name: "argent-ui-testing",
        reference:
          "../../argent-create-e2e/references/reliability-and-recovery.md#diagnose-a-replay-failure",
      }
    );
    expect("reference" in crossRef).toBe(true);
    if ("reference" in crossRef) {
      expect(crossRef.name).toBe("argent-create-e2e");
      expect(crossRef.reference).toBe("references/reliability-and-recovery.md");
      expect(crossRef.content.length).toBeGreaterThan(100);
    }
  });

  it("rejects unknown skills, path traversal, gated cross-skill links, and reference-without-name with guidance", async () => {
    await expect(getSkillTool.execute({}, { reference: "references/e2e-yaml.md" })).rejects.toThrow(
      /Available skills:.*argent-create-e2e/
    );

    await expect(getSkillTool.execute({}, { name: "does-not-exist" })).rejects.toThrow(
      /Available skills:.*argent-create-e2e/
    );

    await expect(getSkillTool.execute({}, { name: "../skills" })).rejects.toThrow(
      InvalidToolInputError
    );

    await expect(
      getSkillTool.execute({}, { name: "argent-create-e2e", reference: "../../package.json" })
    ).rejects.toThrow(/Available references for "argent-create-e2e"/);

    await expect(
      getSkillTool.execute(
        {},
        { name: "argent-create-e2e", reference: "references/../../argent-targets/SKILL.md" }
      )
    ).rejects.toThrow(InvalidToolInputError);

    await expect(
      getSkillTool.execute({}, { name: "argent-create-e2e", reference: "#only-anchor" })
    ).rejects.toThrow(InvalidToolInputError);

    await expect(getSkillTool.execute({}, { name: "argent-lens" })).rejects.toThrow(
      InvalidToolInputError
    );

    await expect(
      getSkillTool.execute({}, { name: "argent-targets", reference: "../../argent-lens/SKILL.md" })
    ).rejects.toThrow(InvalidToolInputError);
  });

  it("parses folded YAML frontmatter descriptions cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "argent-yaml-skills-"));
    try {
      fs.mkdirSync(path.join(tmp, "argent-create-e2e"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "argent-create-e2e", "SKILL.md"),
        [
          "---",
          "name: argent-create-e2e",
          "description: >- # folded description",
          "  First line of guidance",
          "  and second line.",
          "---",
          "# Body",
          "",
        ].join("\n")
      );
      const tool = createGetSkillTool(() => tmp);
      const res = await tool.execute({}, {});
      expect("skills" in res).toBe(true);
      if ("skills" in res) {
        expect(res.skills[0]?.description).toBe("First line of guidance and second line.");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves the bundled dist/../skills layout and returns null when absent", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "argent-bundled-skills-"));
    try {
      const distDir = path.join(tmp, "dist");
      const skillsDir = path.join(tmp, "skills");
      fs.mkdirSync(distDir, { recursive: true });
      expect(resolveSkillsDir(distDir)).toBeNull();

      fs.mkdirSync(path.join(skillsDir, "argent-create-e2e"), { recursive: true });
      fs.writeFileSync(
        path.join(skillsDir, "argent-create-e2e", "SKILL.md"),
        '---\ndescription: "Create e2e tests"\n---\n# Body\n'
      );
      expect(resolveSkillsDir(distDir)).toBe(skillsDir);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores symlinks that point outside the skills root", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "argent-symlink-skills-"));
    try {
      const skillsDir = path.join(tmp, "skills");
      const outside = path.join(tmp, "secret.md");
      fs.writeFileSync(outside, "top-secret");

      const skillDir = path.join(skillsDir, "argent-create-e2e");
      fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        '---\ndescription: "Create e2e tests"\n---\n# Body\n'
      );
      fs.symlinkSync(outside, path.join(skillDir, "references", "leak.md"));

      const escapedSkillDir = path.join(skillsDir, "argent-escaped");
      fs.mkdirSync(escapedSkillDir, { recursive: true });
      fs.symlinkSync(outside, path.join(escapedSkillDir, "SKILL.md"));

      const tool = createGetSkillTool(() => skillsDir);
      const listed = await tool.execute({}, {});
      expect("skills" in listed).toBe(true);
      if ("skills" in listed) {
        expect(listed.skills.map((s) => s.name)).toEqual(["argent-create-e2e"]);
        expect(listed.skills[0]?.references).toEqual([]);
      }

      await expect(
        tool.execute({}, { name: "argent-create-e2e", reference: "references/leak.md" })
      ).rejects.toThrow(InvalidToolInputError);
      await expect(tool.execute({}, { name: "argent-escaped" })).rejects.toThrow(
        InvalidToolInputError
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports a clear error if the bundled skills directory cannot be found", async () => {
    const missing = createGetSkillTool(() => null);
    await expect(missing.execute({}, {})).rejects.toThrow(/skills directory could not be found/i);
  });
});

describe("bundled skills stay in sync with registered MCP tools", () => {
  afterEach(() => {
    unsetFlag("argent-lens", "global");
    unsetFlag("model-checking", "global");
  });

  it("serves every linked markdown target and names no retired, hidden, or unknown MCP tools", async () => {
    const skillsDir = resolveSkillsDir();
    expect(skillsDir).not.toBeNull();

    const registry = createRegistry();
    const defs = listToolDefinitions(registry);
    const retiredIds = new Set(Object.keys(TOOL_ID_ALIASES));
    // Prefixes owned exclusively by Argent MCP tool names, so typos like
    // `e2e-add-stpe` or `profiler-cpu-qurey` fail rather than being skipped.
    const argentToolPrefix =
      /^(?:e2e-|react-profiler-|native-profiler-|profiler-|debugger-|gesture-|chromium-|screen-recording-|view-network-|await-|stop-simulator|stop-all-simulator|stop-metro|propose_)/;
    // Non-tool tokens sharing one of those prefixes (e.g. CLI flags, example names, or error values).
    const nonToolTokens = new Set(["e2e-test", "e2e-tests", "debugger-not-connected"]);

    const skillNames = fs
      .readdirSync(skillsDir!, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(skillNames.length).toBeGreaterThan(0);

    for (const skillName of skillNames) {
      const skillDir = path.join(skillsDir!, skillName);
      const mdFiles = [path.join(skillDir, "SKILL.md")];
      const refsDir = path.join(skillDir, "references");
      if (fs.existsSync(refsDir)) {
        for (const f of fs.readdirSync(refsDir)) {
          if (f.endsWith(".md")) mdFiles.push(path.join(refsDir, f));
        }
      }

      for (const file of mdFiles) {
        const text = fs.readFileSync(file, "utf8");

        // Every relative markdown link to a `.md` file (including `#anchor` and
        // cross-skill links) must resolve through `get-skill`.
        const linkedTargets = [...text.matchAll(/\]\(([^)\s]+\.md(?:#[^)\s]+)?)\)/g)]
          .map((m) => m[1]!)
          .filter((target) => !/^https?:\/\//.test(target));
        for (const target of new Set(linkedTargets)) {
          const needsLens = skillName === "argent-lens" || target.includes("argent-lens");
          if (needsLens) {
            if (process.platform !== "darwin") continue;
            setFlag("argent-lens", true, "global");
          }
          const needsModel = skillName === "argent-model-check";
          if (needsModel) setFlag("model-checking", true, "global");
          try {
            const loaded = await getSkillTool.execute({}, { name: skillName, reference: target });
            expect(
              "content" in loaded,
              `${path.relative(skillsDir!, file)} link "${target}" failed to load`
            ).toBe(true);
            if ("content" in loaded) {
              expect(loaded.content.length).toBeGreaterThan(0);
            }
          } finally {
            if (needsLens) unsetFlag("argent-lens", "global");
            if (needsModel) unsetFlag("model-checking", "global");
          }
        }

        // Check every markdown file in the skill for retired aliases, hidden tools,
        // or typos in Argent-prefixed tool IDs.
        for (const match of text.matchAll(/`([a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)`/g)) {
          const token = match[1];
          expect(
            retiredIds.has(token),
            `${path.relative(skillsDir!, file)} references retired tool alias "${token}"`
          ).toBe(false);

          const def = defs.get(token);
          if (def) {
            expect(
              def.hideFromMcp,
              `${path.relative(skillsDir!, file)} references MCP-hidden tool "${token}"`
            ).not.toBe(true);
          } else if (argentToolPrefix.test(token) && !nonToolTokens.has(token)) {
            expect.fail(`${path.relative(skillsDir!, file)} references unknown tool "${token}"`);
          }
        }
      }
    }
  });

  it("ensures every skill named in tool descriptions exists on disk", () => {
    const skillsDir = resolveSkillsDir();
    expect(skillsDir).not.toBeNull();
    const skillDirs = new Set(
      fs
        .readdirSync(skillsDir!, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    );

    const defs = listToolDefinitions(createRegistry());
    for (const def of defs.values()) {
      const desc = def.description ?? "";
      for (const match of desc.matchAll(/\b(argent-[a-z0-9-]+)\b/g)) {
        // Ignore CLI/package/binary names that aren't skills.
        if (
          match[1] === "argent-cloud" ||
          match[1] === "argent-simulator-server" ||
          match[1] === "argent-mcp"
        ) {
          continue;
        }
        expect(
          skillDirs.has(match[1]),
          `tool "${def.id}" references missing skill "${match[1]}"`
        ).toBe(true);
      }
    }
  });
});
