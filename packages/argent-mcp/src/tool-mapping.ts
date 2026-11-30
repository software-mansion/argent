import type { ToolMeta } from "@argent/tools-client";
import { withKeywordFacts } from "./keyword-facts.js";

type McpTool = {
  name: string;
  description: string;
  inputSchema: { type: "object" } & Record<string, unknown>;
  annotations?: ToolAnnotations;
  _meta?: Record<string, unknown>;
};

type ToolAnnotations =
  | { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean }
  | { readOnlyHint: true };

interface MappingOptions {
  keywordFacts?: boolean;
}

/**
 * All three hints, which OpenAI's plugin directory requires on every tool. A tool-server
 * that predates `destructive` and `openWorld` gets the old `readOnlyHint`-only
 * annotation, because a missing hint means destructive and open-world to clients.
 */
function toAnnotations(t: ToolMeta): ToolAnnotations | undefined {
  if (typeof t.destructive !== "boolean" || typeof t.openWorld !== "boolean") {
    return t.readOnly ? { readOnlyHint: true } : undefined;
  }
  const readOnly = t.readOnly === true;
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && t.destructive,
    openWorldHint: t.openWorld,
  };
}

/**
 * The schema without its retired params (`z.never()`, serialized as an untyped
 * `not: {}`). Grammar-constrained providers refuse an untyped param, which fails
 * the whole request (#1250); the tool-server still refuses the key with guidance.
 */
function withoutRetiredParams(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = schema.properties as Record<string, { not?: object }> | undefined;
  if (!properties) return schema;
  const live = Object.entries(properties).filter(
    ([, prop]) => !prop.not || Object.keys(prop.not).length > 0
  );
  if (live.length === Object.keys(properties).length) return schema;
  return { ...schema, properties: Object.fromEntries(live) };
}

/**
 * Maps a tool-server `ToolMeta` to the MCP `tools/list` shape. `alwaysLoad` opts the
 * tool out of Claude Code's progressive tool loading; `searchHint` feeds its ToolSearch
 * BM25 ranker. `readOnly`, `destructive`, and `openWorld` become the MCP annotations;
 * `readOnlyHint` lets Claude Code run the tool without a prompt in plan mode. With
 * `keywordFacts`, facts stated only by schema keywords are copied into the param
 * descriptions, for a client that may drop those keywords (see `showsSchemaKeywords`).
 */
export function toMcpTool(t: ToolMeta, { keywordFacts = false }: MappingOptions = {}): McpTool {
  const meta: Record<string, unknown> = {};
  if (t.alwaysLoad) meta["anthropic/alwaysLoad"] = true;
  if (t.searchHint) meta["anthropic/searchHint"] = t.searchHint;
  const schema = withoutRetiredParams(t.inputSchema);
  const annotations = toAnnotations(t);
  return {
    name: t.name,
    description: t.description,
    inputSchema: { type: "object", ...(keywordFacts ? withKeywordFacts(schema) : schema) },
    ...(annotations ? { annotations } : {}),
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
  };
}

/** The MCP `tools/list` payload: every tool but those marked `hideFromMcp`. */
export function toMcpToolList(tools: ToolMeta[], options: MappingOptions = {}): McpTool[] {
  return tools.filter((t) => !t.hideFromMcp).map((t) => toMcpTool(t, options));
}
