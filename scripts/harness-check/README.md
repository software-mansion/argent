# Harness check

The harness check runs coding-agent CLIs against the Argent MCP server built
from your checkout. It shows which tools, schema details, and server
instructions reach each model.

Run the check when you change tool schemas, tool descriptions, server
instructions, or `packages/argent-mcp/src/keyword-facts.ts`. Also run it after
a major harness release. The check runs outside CI because Claude Code and
Kiro CLI require signed-in accounts.

## Why

Each harness can change the `tools/list` response before its model sees it.
For example, Codex removes `default`, `minimum`, and `maximum`. If a value
appears only in one of those keywords, the model cannot read it. For those
clients, Argent also states the value in the parameter description
(`keyword-facts.ts`). The check shows which facts reach the model, which go
missing, and which appear more than once.

## How it works

```
harness CLI ──starts──▶ Argent MCP server (server.mjs: your checkout's build)
     │
     └──request to its model──▶ local stand-in (model-stub.mjs): saves it, answers "ok"
                                Claude Code and Kiro CLI: their real backend; the request
                                is saved on the way out
```

1. `server.mjs --reference` reads the server instructions and the tool list
   before Argent adds client-specific text. This gives the check a reference.
2. Each harness runs headless, starts the Argent server, and sends a request
   to its model endpoint. The check saves the outgoing requests.
3. `analyze.mjs` reads the saved request with the most Argent tools.
   - OpenCode sends its first request without tools to get a session title.
     The check reads the second request.
   - Codex initially gives its model only `tool_search`. The local stand-in
     calls it to match every Argent tool. The schemas appear in the tool
     result in the second request.

   For each schema fact in the reference (a default, range, length limit, or
   item limit), the analyzer checks four places: the keyword, the original
   parameter description, a sentence Argent added, and text the harness added.
   If the fact appears nowhere, the model loses it. If it appears in more than
   one place, the model sees it more than once.

Codex, Gemini CLI, and OpenCode send requests to the local stand-in, so the
same setup produces the same request. Claude Code and Kiro CLI contact their
real backends. The check saves their outgoing requests before the reply.

## Setup

- **Node.js and Bun**, at the versions [CONTRIBUTING.md](../../CONTRIBUTING.md#requirements) lists. The check has been tested only on macOS.
- **A built checkout:** `bun install --frozen-lockfile && bun run build`. The check runs the server from `dist/`.
- **Network access on the first run.** Codex 0.164.0, OpenCode 1.19.4, and Gemini CLI 0.65.0
  are installed into `node_modules/.cache/argent-harness-check/` (about 600 MB). They
  need no account: Their model requests go to the local stand-in.
- **Optional, for `--with claude`:** Claude Code installed and signed in (`claude` on
  `PATH`). Each run sends one short request to Anthropic: about $0.10 by Claude Code’s own
  count. `--claude-all-tools` adds a run that loads every tool, for about $0.50.
- **Optional, for `--with kiro`:** Kiro CLI installed and signed in (`kiro-cli` on `PATH`).
  One short request goes to Kiro’s backend and uses your Kiro credits.

The check writes nothing to `~/.argent` and sends no Argent telemetry. Each harness runs
with its own temporary `HOME`, except Claude Code and Kiro CLI, which need your account. Those
two get Argent from a config file the check writes (`--mcp-config` for Claude Code, a
`.kiro/settings/mcp.json` in the check’s working folder for Kiro), not from your settings.
Their saved requests contain whatever else they send their model from your `HOME` (for
Claude Code, your `CLAUDE.md`), so check the results folder before you share it.

## Usage

```bash
bun run harness-check                                   # Codex, opencode (3 providers), Gemini CLI
bun run harness-check --with claude,kiro                # also Claude Code and Kiro CLI
bun run harness-check --with claude --claude-all-tools
bun run harness-check --only codex                      # one harness
bun run harness-check --help
```

A run takes about 30 seconds after the first install. Results go to a new folder in the
temp directory, or to `--out <dir>`.

<a id="comparing-two-versions-eg-main-and-your-branch"></a>

### Comparing two versions

The server comes from `--repo`, so you can check another checkout without switching
branches:

```bash
git worktree add ../argent-main main
(cd ../argent-main && bun install --frozen-lockfile && bun run build)

bun run harness-check --repo ../argent-main --with claude,kiro --out /tmp/hc-main
bun run harness-check --with claude,kiro --compare /tmp/hc-main
```

The run with `--compare` shows what changed in each harness’s request and lists the
sentences added to or removed from the server instructions.

## Reading the results

```
Harness                     Version  Sent as           Tools  Facts lost  Repeated by Argent  Instructions  Input tokens  Result
Claude Code                 2.1.312  claude-code       12/77  0 of 30     0                   yes           36469         OK
Codex                       0.164.0  codex-mcp-client  77/77  0 of 140    0                   yes           -             OK
opencode (Anthropic model)  1.19.4   opencode          77/77  0 of 140    89                  yes           -             REPEATS 89
Kiro CLI                    2.34.2   Q DEV CLI         77/77  0 of 140    0                   no            -             OK
```

- **Sent as:** the name the harness gives in the MCP handshake. The server decides by this
  name whether to add text (`showsSchemaKeywords` in `keyword-facts.ts`).
- **Tools:** Argent tools whose schema is in the request. Claude Code loads most tools only
  when needed, so its first request has about a dozen.
- **Facts lost:** facts the model cannot read anywhere in the request. This should be 0.
- **Repeated by Argent:** facts the model reads twice because Argent added a sentence
  although the harness kept the keyword. This should be 0, except for OpenCode with an
  Anthropic model: The server cannot tell which model OpenCode uses, so it adds text for
  every OpenCode model.
- **Instructions:** whether the server instructions are in the request. Kiro CLI never
  sends them; that is Kiro CLI’s behavior, not a failure.
- **Input tokens:** Anthropic’s token count for the entire Claude Code request.
  The check reports this count only for Claude Code. With `--compare`, it
  also reports the change. Claude Code includes the working directory in
  the prompt, so the check runs in the same folder each time
  (`argent-harness-check-workspace/` in the temporary directory).
  Claude Code reads your own `HOME`, so your setup (for example, your
  `CLAUDE.md`) also affects the count. Compare runs on the same machine
  to measure a change in Argent.
- **Result:** one of the following.
  - **OK**
  - **LOSES n**
  - **REPEATS n**
  - **UNEXPECTED TEXT:** Argent added text that states no keyword of its parameter, which
    points to a bug in `keyword-facts.ts`.
  - **FAILED:** The harness did not run. Read `runs/<harness>/output.txt`.

The results folder holds:

- `report.md`: the table, plus every lost or repeated fact by name, and the parameter
  descriptions the harness changed. For example, Claude Code changes `…` to `...`.
- `results.json`: the same data, used by `--compare`.
- `reference.json`: what the server serves.
- `runs/<harness>/`: files for each harness:
  - `requests/`: the saved requests.
  - `output.txt`: the harness output.
  - `server.log`: the client name in each handshake.
  - `server-home/mcp-calls.log`: the server’s own log, with `keywordFacts` per tool listing.

## Limits

- **Not covered:**
  - Test GUI apps such as Zed, VS Code, and Kiro IDE by hand.
  - Cursor and Devin send to their own cloud and cannot be pointed at a local endpoint.
  - Hermes is not included.
- **The check analyzes one request per harness.** It selects the request with the most Argent tools (see
  [How it works](#how-it-works)). A harness that loads tools on demand in a way the check
  does not script (Kiro IDE, Hermes) sends schemas later, inside a tool result, and is not
  covered.
- **The text matching is a heuristic.** If a description states a value in unusual words,
  the check may count it as lost or miss a repeat. In that case, read the parameter description in
  `report.md` and the saved request.
- **One check at a time.** Two checks running at once on one machine share the same working folder.
- **The pinned versions get old.** To check a newer release, change `PINS` in
  `harnesses.mjs`. The request formats change between releases, so a new version can need
  a fix in `analyze.mjs` (where it finds the tools in a request) or `model-stub.mjs`.

## Troubleshooting

- **FAILED, “no request recorded”:**
  - The harness did not reach the stand-in or its backend. Check `runs/<harness>/output.txt`.
  - For Claude Code and Kiro CLI, sign in if needed. Run `claude` or `kiro-cli`
    once by hand.
- **FAILED, “the Argent server was never started”:** The harness ran but did not start the
  server. Check that the checkout is built.
- **NO ARGENT TOOLS IN REQUEST:** The server started but no tool reached the request. Look
  for errors in `output.txt` and `server-home/mcp-calls.log`.
