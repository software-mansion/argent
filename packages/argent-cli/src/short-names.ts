import type { ToolMeta } from "@argent/tools-client";
import type { JsonSchema } from "./flag-parser.js";

type ToolArgs = Record<string, unknown>;

interface ShortName {
  tool: string;
  /** For a name that takes other flags than its tool. */
  own?: {
    description: string;
    schema: (toolSchema: JsonSchema | undefined) => JsonSchema;
    toArgs: (args: ToolArgs) => ToolArgs;
  };
}

const DEFAULT_LONG_PRESS_MS = 800;
const SUGGESTION_COUNT = 3;
const MIN_SIMILARITY = 0.5;

const KEYBOARD: ShortName = { tool: "keyboard" };
const DESCRIBE: ShortName = { tool: "describe" };
const LONG_PRESS: ShortName = {
  tool: "gesture-custom",
  own: {
    description: "Press and hold a point on the screen.",
    schema: longPressSchema,
    toArgs: longPressArgs,
  },
};

const SHORT_NAMES: Readonly<Record<string, ShortName>> = {
  "tap": { tool: "gesture-tap" },
  "swipe": { tool: "gesture-swipe" },
  "type": KEYBOARD,
  "type-text": KEYBOARD,
  "keyboard-type": KEYBOARD,
  "input-text": KEYBOARD,
  "press-key": KEYBOARD,
  "long-press": LONG_PRESS,
  "gesture-long-press": LONG_PRESS,
  "home": pressButton("home"),
  "back": pressButton("back"),
  "describe-ui": DESCRIBE,
  "describe-screen": DESCRIBE,
};

function pressButton(button: string): ShortName {
  return {
    tool: "button",
    own: {
      description: `Press the ${button} button.`,
      schema: (toolSchema) => {
        const { button: _fixed, ...properties } = toolSchema?.properties ?? {};
        return {
          ...toolSchema,
          properties,
          required: toolSchema?.required?.filter((name) => name !== "button"),
        };
      },
      toArgs: (args) => ({ ...args, button }),
    },
  };
}

function longPressSchema(toolSchema: JsonSchema | undefined): JsonSchema {
  return {
    type: "object",
    properties: {
      udid: toolSchema?.properties?.udid ?? { type: "string" },
      x: { type: "number", description: "Horizontal position [0,1]." },
      y: { type: "number", description: "Vertical position [0,1]." },
      durationMs: {
        type: "number",
        description: `Hold time in ms (default ${DEFAULT_LONG_PRESS_MS}).`,
      },
    },
    required: ["udid", "x", "y"],
  };
}

function longPressArgs({ x, y, durationMs, ...rest }: ToolArgs): ToolArgs {
  return {
    ...rest,
    events: [
      { type: "Down", x, y },
      { type: "Up", x, y, delayMs: durationMs ?? DEFAULT_LONG_PRESS_MS },
    ],
  };
}

function hyphenated(name: string): string {
  return name.toLowerCase().replaceAll("_", "-");
}

function shortNameFor(name: string): ShortName | undefined {
  const key = hyphenated(name);
  return Object.hasOwn(SHORT_NAMES, key) ? SHORT_NAMES[key] : undefined;
}

export interface NamedTool {
  /** The id to call the tool by. */
  toolName: string;
  /** The name to show in help. */
  label: string;
  meta: ToolMeta;
  toArgs: (args: ToolArgs) => ToolArgs;
}

/** The tool a typed name stands for: its id, a short name, or either with underscores. */
export async function findToolByName(
  typed: string,
  fetchTool: (name: string) => Promise<ToolMeta | null>
): Promise<NamedTool | null> {
  const listed = await fetchTool(typed);
  if (listed) return namedTool(typed, listed);

  const shortName = shortNameFor(typed);
  const meta = await fetchTool(shortName?.tool ?? hyphenated(typed));
  if (!meta) return null;
  if (!shortName?.own) return namedTool(meta.name, meta);
  const { description, schema, toArgs } = shortName.own;
  const inputSchema = { ...schema(meta.inputSchema) };
  return {
    toolName: meta.name,
    label: typed,
    meta: { ...meta, description, inputSchema },
    toArgs,
  };
}

function namedTool(toolName: string, meta: ToolMeta): NamedTool {
  return { toolName, label: meta.name, meta, toArgs: withFullStepNames(toolName) };
}

function withFullStepNames(toolName: string): (args: ToolArgs) => ToolArgs {
  if (toolName !== "run-sequence") return (args) => args;
  return (args) =>
    Array.isArray(args.steps) ? { ...args, steps: args.steps.map(withFullToolName) } : args;
}

function withFullToolName(step: unknown): unknown {
  const { tool, args } = (step ?? {}) as { tool?: unknown; args?: ToolArgs };
  const shortName = typeof tool === "string" ? shortNameFor(tool) : undefined;
  if (!shortName) return step;
  return {
    ...(step as object),
    tool: shortName.tool,
    args: shortName.own ? shortName.own.toArgs(args ?? {}) : args,
  };
}

/** The error for a name that stands for no tool, with the closest names first. */
export function toolNotFoundMessage(typed: string, tools: readonly ToolMeta[]): string {
  const similar = similarNames(typed, tools);
  const hint = similar.length > 0 ? ` Did you mean ${similar.join(", ")}?` : "";
  return `Tool "${typed}" not found.${hint} Run \`argent tools\` to list available tools.`;
}

function similarNames(typed: string, tools: readonly ToolMeta[]): string[] {
  const target = hyphenated(typed);
  return tools
    .filter((tool) => tool.aliasOf === undefined)
    .map(({ name }) => ({ name, score: similarity(target, name) }))
    .filter(({ score }) => score >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, SUGGESTION_COUNT)
    .map(({ name }) => name);
}

function similarity(a: string, b: string): number {
  return Math.max(sharedWords(a.split("-"), b.split("-")), 1 - spellingDistance(a, b));
}

/** The share of words two names have in common; `eval` counts as `evaluate`. */
function sharedWords(a: string[], b: string[]): number {
  const matches = a.filter((word) => b.some((other) => sameWord(word, other))).length;
  return matches / Math.max(a.length, b.length);
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.includes(short);
}

/** Edit distance as a share of the longer name: 0 for equal names, 1 for unrelated ones. */
function spellingDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, column) => column);
  for (let row = 1; row <= a.length; row++) {
    const current = [row];
    for (let column = 1; column <= b.length; column++) {
      const substitution = previous[column - 1]! + (a[row - 1] === b[column - 1] ? 0 : 1);
      current.push(Math.min(substitution, previous[column]! + 1, current[column - 1]! + 1));
    }
    previous = current;
  }
  return previous[b.length]! / Math.max(a.length, b.length, 1);
}
