# Tool definitions

Each folder here defines MCP tools as `ToolDefinition`s (see `@argent/registry`).

## What reaches the agent

Keep the schema directly above the tool definition or the factory function that returns it. If the definition imports its `zodSchema`, follow the import to find the schema. For example, `network-conditions` imports its schema from `schema.ts`. Clients can see the parameter names and order, the `.describe()` text, and keywords such as `default`, `minimum`, and `enum`, including those in nested schemas.

Put the fields that affect the MCP listing first, in this order:

1. `id`, `description`, and `zodSchema` supply the tool name, description, and input schema in `tools/list`.
2. `alwaysLoad` and `searchHint` apply only to Claude Code.
3. `readOnly`, `destructive`, and `openWorld` supply the `readOnlyHint`, `destructiveHint`, and `openWorldHint` annotations.
4. `hideFromMcp`, `featureFlag`, and `hideWhen` determine whether the tool appears in the list.

Implementation fields such as `interaction`, `capability`, `services`, and `execute` stay on the server. The agent sees messages from `.refine()` and thrown errors only when a call fails.

## Seeing what agents receive

```bash
bun run render:agent-context
```

Run this command after changing a description, a schema, or the server instructions. It uses the registry, the `GET /tools` route, and the MCP mapping from your checkout, with each feature flag at its default.

The command writes to `packages/tool-server/agent-context/`, which Git ignores. The directory contains a Markdown file for each tool, a file with the server instructions, and a README explaining what clients pass to their models.

- To enable a flag for the render, run `bun run render:agent-context --out <dir> --enable <flag>`.
- To review a change, use `--out` to render `main` and your branch into separate directories. Compare the files from the two directories.
