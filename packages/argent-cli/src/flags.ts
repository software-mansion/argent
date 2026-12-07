// Feature-flag CLI for argent: the `enable` / `disable` / `flags` commands.
// Command layer only — argv parsing and console output; the registry and JSON
// storage live in `@argent/configuration-core`.

import * as path from "node:path";
import pc from "picocolors";
import { parseCommandArgs, UsageError, type OptionSpecs } from "./command-args.js";
import { linkedSecretsNote } from "./secrets.js";
import { degenerateProjectScopeWarning } from "./project-scope.js";
import {
  FLAG_REGISTRY,
  getFlagDefinition,
  getFlagsPath,
  isHomeDir,
  readFlags,
  setFlag,
  unsetFlag,
  type FlagScope,
  type FlagDefinition,
} from "@argent/configuration-core";
import { assertPrivateArgentHome } from "@argent/tools-client";
import { ARGENT_HOME_LEGEND } from "./argent-home-help.js";

// Pad before coloring so column alignment ignores ANSI escapes. Gate on isTTY
// ourselves because picocolors also enables color when CI is set, which would
// leak escapes into piped output.
function colorState(enabled: boolean): string {
  const label = (enabled ? "enabled" : "disabled").padEnd(8);
  if (!process.stdout.isTTY) return label;
  return enabled ? pc.green(label) : pc.red(label);
}

// Avoids shell-quoting surprises and keeps stored keys predictable.
const FLAG_NAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

interface ParsedToggleArgs {
  name: string;
  scope: FlagScope;
}

// "project" first so the error lists the scopes in the order the help does.
const TOGGLE_OPTIONS = {
  scope: { kind: "value", choices: ["project", "global"] },
} as const satisfies OptionSpecs;

function parseToggleArgs(argv: string[], command: "enable" | "disable"): ParsedToggleArgs {
  const { positionals, options } = parseCommandArgs(argv, TOGGLE_OPTIONS);
  const [name, extra] = positionals;
  if (extra !== undefined) throw new UsageError(`Unexpected extra argument: "${extra}"`);
  if (name === undefined) {
    throw new UsageError(`Usage: argent ${command} <flag-name> [--scope project|global]`);
  }
  if (!FLAG_NAME_RE.test(name)) {
    throw new UsageError(
      `Invalid flag name "${name}". Must start with a letter and contain only letters, digits, ".", "_", or "-".`
    );
  }
  return { name, scope: (options.scope as FlagScope | undefined) ?? "global" };
}

// Shown in --help so users see what they can toggle without running `argent flags`.
function formatAvailableFlags(registry: readonly FlagDefinition[]): string {
  if (registry.length === 0) {
    return "Available flags:\n  (none defined)";
  }
  const maxName = registry.reduce((m, def) => Math.max(m, def.name.length), 0);
  const lines = registry.map((def) => `  ${def.name.padEnd(maxName)}  ${def.description}`);
  return ["Available flags:", ...lines].join("\n");
}

function printToggleHelp(command: "enable" | "disable", registry: readonly FlagDefinition[]): void {
  const summary =
    command === "enable"
      ? "Enable a predefined feature flag (see `argent flags`) at the chosen scope."
      : "Remove a feature flag entry at the chosen scope. Falls back to the global value if set; otherwise the flag is treated as off.";

  console.log(`Usage: argent ${command} <flag-name> [--scope project|global]

${summary}

${formatAvailableFlags(registry)}

Storage:
  <argent-home>/flags.json             (global, default)
  <project-root>/.argent/flags.json    (project, with --scope project)
${ARGENT_HOME_LEGEND}

Options:
  --scope <global|project>   Where to write (default: global)
  --help, -h                 Show this help
`);
}

/** The flag it toggled; undefined after --help. */
function runToggle(
  argv: string[],
  command: "enable" | "disable",
  registry: readonly FlagDefinition[]
): string | undefined {
  if (argv.includes("--help") || argv.includes("-h")) {
    printToggleHelp(command, registry);
    return undefined;
  }

  let parsed: ParsedToggleArgs;
  try {
    parsed = parseToggleArgs(argv, command);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  // `disable` stays lenient so a flag dropped from the registry can still be
  // cleared from storage.
  if (command === "enable" && getFlagDefinition(parsed.name, registry) === undefined) {
    console.error(
      `Error: Unknown feature flag "${parsed.name}". Run \`argent flags\` to see available flags.`
    );
    process.exit(2);
  }

  if (parsed.scope === "global") assertPrivateArgentHome();
  const filePath = getFlagsPath(parsed.scope);
  const warning = degenerateProjectScopeWarning(parsed.scope, filePath);
  let wrote = true;
  try {
    if (command === "enable") {
      setFlag(parsed.name, true, parsed.scope);
    } else if (getFlagDefinition(parsed.name, registry)?.defaultEnabled) {
      // Opt-out flag: persist an explicit `false`; unsetting would revert it
      // to its ON default.
      setFlag(parsed.name, false, parsed.scope);
    } else {
      // Opt-in flag: the off default takes over once the entry is gone.
      wrote = unsetFlag(parsed.name, parsed.scope);
    }
  } catch (err) {
    console.error(`Failed to ${command} flag: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (wrote && warning) console.error(pc.yellow(warning));
  if (command === "enable") {
    console.log(`Enabled flag "${parsed.name}" (${parsed.scope}). Stored at ${filePath}.`);
  } else {
    console.log(`Disabled flag "${parsed.name}" (${parsed.scope}).`);
  }
  const shadow = projectShadowNote(parsed.name, parsed.scope, command);
  if (shadow) console.log(pc.yellow(shadow));
  return parsed.name;
}

// A project value wins over the global one, so a global toggle that the project
// file contradicts changes nothing. Said now, not when the feature still refuses.
function projectShadowNote(
  name: string,
  scope: FlagScope,
  command: "enable" | "disable"
): string | undefined {
  if (scope !== "global") return undefined;
  const wanted = command === "enable";
  const project = readFlags("project");
  if (!Object.hasOwn(project, name) || project[name] === wanted) return undefined;
  return (
    `The project flags file ${getFlagsPath("project")} sets "${name}" to ${project[name]}, ` +
    `which overrides the global value, so the flag stays ${wanted ? "off" : "on"} in this project. ` +
    `Run: argent ${command} ${name} --scope project`
  );
}

export function enable(
  argv: string[],
  registry: readonly FlagDefinition[] = FLAG_REGISTRY
): Promise<void> | void {
  if (runToggle(argv, "enable", registry) !== "forward-secrets") return;
  // A link that refuses forwarded values is said now, not at the next failing call.
  return linkedSecretsNote().then((note) => {
    if (note !== undefined) console.log(pc.yellow(note));
  });
}

export function disable(argv: string[], registry: readonly FlagDefinition[] = FLAG_REGISTRY): void {
  runToggle(argv, "disable", registry);
}

const FLAGS_OPTIONS = { json: { kind: "boolean" } } as const satisfies OptionSpecs;

// `argent flags` — every registry flag with its description and effective state
// (project overrides global).
export function flags(argv: string[], registry: readonly FlagDefinition[] = FLAG_REGISTRY): void {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Usage: argent flags [--json]

List the available feature flags and their current state. Flags are
predefined; project-scoped values override global ones.

${formatAvailableFlags(registry)}

Options:
  --json   Print machine-readable JSON
`);
    return;
  }

  let json: boolean;
  try {
    const { positionals, options } = parseCommandArgs(argv, FLAGS_OPTIONS);
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected extra argument: "${positionals[0]}"`);
    }
    json = options.json === true;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }
  // A home-rooted project's flags file is the global one.
  const projectIsHome = isHomeDir(path.dirname(path.dirname(getFlagsPath("project"))));
  const projectFlags = projectIsHome ? {} : readFlags("project");
  const globalFlags = readFlags("global");

  const effective: Record<string, { value: boolean; scope: FlagScope }> = {};
  for (const [k, v] of Object.entries(globalFlags)) effective[k] = { value: v, scope: "global" };
  for (const [k, v] of Object.entries(projectFlags)) effective[k] = { value: v, scope: "project" };

  // Every registry flag, stored or not. hasOwn guards against prototype-named
  // flags resolving to Object.prototype.
  const registryView = registry.map((def) => {
    const eff = Object.hasOwn(effective, def.name) ? effective[def.name]! : undefined;
    return {
      name: def.name,
      description: def.description,
      // An unset opt-out flag reads as on (its declared default).
      enabled: eff?.value ?? def.defaultEnabled ?? false,
      scope: eff?.scope ?? null,
    };
  });

  // Stored flags no longer in the registry — surfaced so they can be cleared
  // with `argent disable <name>`.
  const known = new Set(registry.map((def) => def.name));
  const unrecognized = Object.keys(effective)
    .filter((name) => !known.has(name))
    .sort()
    .map((name) => ({ name, enabled: effective[name]!.value, scope: effective[name]!.scope }));

  if (json) {
    console.log(
      JSON.stringify(
        {
          flags: registryView,
          unrecognized,
          global: globalFlags,
          project: projectFlags,
          effective,
          paths: {
            global: getFlagsPath("global"),
            project: getFlagsPath("project"),
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (registryView.length === 0) {
    console.log("No feature flags are defined.");
  } else {
    console.log("Feature flags (project overrides global):");
    const maxName = registryView.reduce((m, f) => Math.max(m, f.name.length), 0);
    for (const f of registryView) {
      const scopeLabel = f.scope ? ` (${f.scope})` : "";
      console.log(`  ${f.name.padEnd(maxName, " ")}  ${colorState(f.enabled)}${scopeLabel}`);
      console.log(`  ${" ".repeat(maxName)}  ${f.description}`);
    }
  }

  if (unrecognized.length > 0) {
    console.log("\nStored but no longer recognized (safe to `argent disable`):");
    const maxName = unrecognized.reduce((m, f) => Math.max(m, f.name.length), 0);
    for (const f of unrecognized) {
      console.log(`  ${f.name.padEnd(maxName, " ")}  ${colorState(f.enabled)} (${f.scope})`);
    }
  }

  console.log(`\n  Global:  ${getFlagsPath("global")}`);
  if (!projectIsHome) console.log(`  Project: ${getFlagsPath("project")}`);
}
