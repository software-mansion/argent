import * as p from "@clack/prompts";
import pc from "picocolors";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalPath } from "@argent/configuration-core";
import { InitCancelled } from "./init-args.js";
import type { InstallMode } from "./install-record.js";
import {
  ALL_ADAPTERS,
  findConfiguredAdapterScopes,
  type ConfiguredAdapterScope,
} from "./mcp-configs.js";

export type Scope = "local" | "global" | "custom";

interface ScopeChoice {
  scope: Scope;
  customRoot?: string;
}

function isProjectOnlyEntry({ adapter, scope, configPath }: ConfiguredAdapterScope): boolean {
  const globalPath = adapter.globalPath();
  if (scope !== "project" || globalPath === null) return false;
  return canonicalPath(configPath) !== canonicalPath(globalPath);
}

function hasProjectArgentConfig(projectRoot: string): boolean {
  return findConfiguredAdapterScopes(ALL_ADAPTERS, projectRoot).some(isProjectOnlyEntry);
}

// Step 1b — where the MCP config is written. Local install mode commits
// project-scoped files, so it forces "local". Otherwise the default is
// "global", or "local" when the project already has a project-scoped argent
// entry, so a re-run keeps the project setup.
export async function chooseScope(opts: {
  installMode: InstallMode;
  nonInteractive: boolean;
  projectRoot: string;
}): Promise<ScopeChoice> {
  if (opts.installMode === "local") {
    return { scope: "local" };
  }
  const defaultScope = hasProjectArgentConfig(opts.projectRoot) ? "local" : "global";
  if (opts.nonInteractive) {
    return { scope: defaultScope };
  }

  p.log.message(pc.dim("  Use arrow keys to move, enter to confirm."));

  const scopeChoice = await p.select({
    message: "Install MCP server globally or locally?",
    options: [
      {
        value: "global" as const,
        label: "Global (recommended)",
        hint: "Available across all projects - ~/.*/mcp.json",
      },
      {
        value: "local" as const,
        label: "Local",
        hint: "Current project only - .cursor/mcp.json, .mcp.json, ...",
      },
      {
        value: "custom" as const,
        label: "Specify installation directory",
        hint: "Specify a directory to use as the project root",
      },
    ],
    initialValue: defaultScope,
  });

  if (p.isCancel(scopeChoice)) throw new InitCancelled("scope");

  const scope = scopeChoice as Scope;
  if (scope !== "custom") return { scope };

  const customPathInput = await p.text({
    message: "Enter the path to use as the project root for MCP config:",
    placeholder: process.cwd(),
    validate(value) {
      if (!value?.trim()) return "Path cannot be empty.";
      const resolved = resolve(value.trim());
      if (!existsSync(resolved))
        return `Path does not exist: ${resolved}. Please verify and enter a valid path.`;
    },
  });

  if (p.isCancel(customPathInput)) throw new InitCancelled("scope");

  return { scope: "custom", customRoot: resolve((customPathInput as string).trim()) };
}
