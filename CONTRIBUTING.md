# Contributing to Argent

Use this guide to build Argent from source, test your changes, and open a pull request.

## Table of contents

- [Requirements](#requirements)
- [Setting up the dev environment](#setting-up-the-dev-environment)
- [Project structure](#project-structure)
- [Building](#building)
- [Running the project](#running-the-project)
- [Running tests](#running-tests)
- [Code style](#code-style)
- [Submitting a pull request](#submitting-a-pull-request)

---

## Requirements

- **macOS with Xcode** for iOS simulator work (`xcrun simctl`). On Linux, `bun run dev` skips the iOS dylibs.
- **Node.js 22 (22.22.2+), 24 (24.15+), or 26+** for workspace development. The published package supports Node.js 22.18 and later, except 23.0 through 23.7.
- **[Bun](https://bun.com/) 1.4.5**, the version pinned in the `packageManager` field of `package.json`.
- **[GitHub CLI](https://cli.github.com/)** to download the prebuilt native binaries. Sign in with `gh auth login`.

---

## Setting up the dev environment

1. **Fork and clone the repository.** Replace the upstream URL below with your fork’s URL:

   ```bash
   git clone https://github.com/software-mansion/argent.git
   cd argent
   ```

2. **Install workspace dependencies:**

   ```bash
   bun install
   ```

3. **Download the prebuilt native binaries:** simulator-server, ax-service, the native devtools dylibs, and the Perfetto trace processor. Git ignores these downloads.

   ```bash
   bun run download:simulator-server
   bun run download:native-binaries
   bun run download:trace-processor
   ```

4. **Build the workspace packages** once, so the dev script can resolve them:

   ```bash
   bun run build
   ```

5. **Start the dev environment:**

   ```bash
   bun run dev
   ```

   On macOS, the script builds the native devtools dylibs from the private `packages/argent-private` submodule if you have SSH access. Otherwise, it uses the binaries you downloaded in step 3.

   The script builds the dispatcher, points `~/.claude.json` and `~/.argent/cli.json` at the local build, and starts the tool-server from source. It also updates `~/.cursor/mcp.json` if the Cursor configuration directory exists. Press `Ctrl+C` to stop the server and restore your global Argent configuration.

   To use a different port:

   ```bash
   PORT=4000 bun run dev
   ```

   > **Physical iPhones:** The tool-server builds the on-device XCUITest runner from `packages/ios-device-runner/ArgentRunner/ArgentRunner.xcodeproj`. A packaged tool-server finds the project next to its bundle. When you use `bun run dev`, `bun run start`, or `node packages/tool-server/dist/index.js start`, set the project path yourself. Without it, the first runner tool fails (for example, `describe`, a gesture, or `screenshot`). If the error starts with `Could not locate the ios-device-runner Xcode project`, start the server with the path:
   >
   > ```bash
   > ARGENT_IOS_RUNNER_PROJECT="$PWD/packages/ios-device-runner/ArgentRunner/ArgentRunner.xcodeproj" bun run dev
   > ```

Install dependencies separately in `packages/docs` before running `bun run lint` from the root. The docs site has its own lockfile and is outside the root workspace.

---

## Project structure

Argent uses Bun workspaces. The packages are under `packages/`:

| Package                           | Path                               | Purpose                                                                                                                                                 |
| --------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@argent/registry`                | `packages/registry`                | Core library: dependency-aware service lifecycle, blueprints, tools, and URNs                                                                           |
| `@argent/tool-server`             | `packages/tool-server`             | HTTP API over the registry (port 3001). Registers all blueprints and tools                                                                              |
| `@swmansion/argent`               | `packages/argent`                  | Published CLI package: dispatcher, bundled subcommands, and native runtime assets                                                                       |
| `@argent/tools-client`            | `packages/argent-tools-client`     | HTTP client and tool-server launcher shared by `@argent/mcp` and `@argent/cli`                                                                          |
| `@argent/mcp`                     | `packages/argent-mcp`              | MCP adapter that receives editor requests over stdio and forwards them to the tool-server                                                               |
| `@argent/cli`                     | `packages/argent-cli`              | CLI commands such as `argent run`, `argent tools`, `argent server`, `argent e2e`, `argent flags`, and `argent config`                                   |
| `@argent/installer`               | `packages/argent-installer`        | Workspace setup logic: `argent init`, `update`, and `uninstall`                                                                                         |
| `@argent/skills`                  | `packages/skills`                  | Markdown skill files (prefixed `argent-*`) that instruct AI agents how to use Argent tools                                                              |
| `@argent/native-devtools-ios`     | `packages/native-devtools-ios`     | Native binary resolver and dylib build script for iOS simulator injection. The Objective-C source is in the private `packages/argent-private` submodule |
| `@argent/native-devtools-android` | `packages/native-devtools-android` | Android helper APK resolver, Perfetto trace-processor wrapper, and profiling queries                                                                    |
| `@argent/device-providers`        | `packages/device-providers`        | Contract for external device providers (schema v1): types, validators, and helpers for discovery and publication                                        |
| `@argent/ios-device-runner`       | `packages/ios-device-runner`       | XCUITest runner that drives physical iOS devices                                                                                                        |
| `@argent/configuration-core`      | `packages/configuration-core`      | Feature flag registry, JSON storage, and `isFlagEnabled`                                                                                                |
| `@argent/update-core`             | `packages/update-core`             | npm release-age detection and install target resolution for `argent update`                                                                             |
| `@argent/telemetry`               | `packages/telemetry`               | Opt-out telemetry client for the CLI, installer, and tool-server                                                                                        |
| `@argent/archive`                 | `packages/archive`                 | Shared helpers for creating and extracting tar archives compressed with zstd or gzip                                                                    |
| `@argent/preview-window`          | `packages/preview-window`          | Electron host for the Argent Lens variant preview and selection UI                                                                                      |
| `@argent/ui`                      | `packages/ui`                      | Browser UI that streams a simulator and forwards taps and gestures to simulator-server                                                                  |
| `argent`                          | `packages/argent-alias`            | Alias package so `npx argent <command>` runs `@swmansion/argent` (outside the workspace)                                                                |
| `argent-docs`                     | `packages/docs`                    | Docusaurus docs site for docs.swmansion.com/argent (outside the workspace, with its own lockfile)                                                       |

The `tsconfig.json` at the root uses TypeScript project references; `tsconfig.base.json` holds shared compiler options such as `strict` and `ES2022`.

---

## Building

### Local development (recommended)

```bash
bun run dev
```

The development script builds the dispatcher and starts the tool-server from source. See [Setting up the dev environment](#setting-up-the-dev-environment) for details.

### Full build

Build all packages at once using TypeScript project references:

```bash
bun run build
```

To build a specific package:

```bash
bun run --filter @argent/registry build
bun run --filter @argent/tool-server build
```

To build and bundle the distributable MCP package:

```bash
bun run --filter @swmansion/argent build
# or, to also produce a .tgz tarball:
bun run pack:mcp
```

---

## Running the project

For day-to-day development, use `bun run dev` (see [Setting up the dev environment](#setting-up-the-dev-environment)).

To start only the tool-server, without changing your MCP or editor configuration:

```bash
bun run start
```

The command builds the registry and starts the tool-server from source via `ts-node` on port 3001.

Check that the tool-server lists its tools:

```bash
curl http://localhost:3001/tools
```

---

## Running tests

Argent uses [Vitest](https://vitest.dev/). The tests are grouped by package.

Run all package tests:

```bash
bun run test
```

Run tests for a specific package:

```bash
bun run --filter @argent/registry test
bun run --filter @argent/tool-server test
```

Run tests in watch mode during development:

```bash
bun run --cwd packages/registry test:watch
bun run --cwd packages/tool-server test:watch
```

### Checking what coding agents see

Run `bun run harness-check` when you change a tool schema, a tool description, or the MCP server instructions. It shows which schema values reach the model in Codex, OpenCode, and Gemini CLI. You can also check Claude Code and Kiro CLI. See the [harness check guide](scripts/harness-check/README.md) for setup and help interpreting the results.

### Seeing what Argent sends to agents

Run `bun run render:agent-context` to inspect the MCP server instructions and each tool’s `tools/list` entry before a client processes them. The command writes Markdown files to `packages/tool-server/agent-context/`, which Git ignores. See the [tool definition guide](packages/tool-server/src/tools/README.md) to compare the output across branches.

---

## Code style

- **TypeScript strict mode** is enabled across all packages (`"strict": true` in `tsconfig.base.json`). All code must compile without errors.
- **Target:** ES2022. Packages with `"type": "module"` in their `package.json` use ECMAScript modules (for example, `@swmansion/argent`, `@argent/cli`, and `@argent/mcp`). The rest use CommonJS.
- Prefer explicit types over `any`. Use Zod schemas for runtime validation where the codebase already does so.
- Keep commits focused. Prefix commit messages with a type: `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, or `test:`. The release process uses these prefixes to generate the changelog.

---

## Submitting a pull request

1. **Create a branch** from `main` with a descriptive name (for example, `feat/add-screenshot-tool` or `fix/session-leak`).
2. **Make your changes.** Keep each PR focused on one change so reviewers can assess it.
3. **Ensure the build passes:**
   ```bash
   bun run build
   ```
4. **Ensure tests pass** for the packages you touched.
5. **Check for dead code** in an unbuilt tree:

   ```bash
   bunx tsc --build --clean
   bun run knip
   ```

   CI runs Knip on an unbuilt tree. With `packages/*/dist` present, Knip finds fewer issues and can pass locally when CI fails. Run `--clean` before Knip to remove the TypeScript output. Cleaning leaves the assets that `bun run build` copies into `packages/tool-server/dist`, but Knip ignores them. Rebuild before you run the tests again.

   CI requires an empty report (`--max-issues 0`). When Knip reports an export or type you added, check its callers before changing it:

   - If only its own file uses the symbol, remove the `export` keyword.
   - If another workspace or the `argent-private` submodule uses it and Knip cannot see the caller, keep the export. Add `/** @public */` and name the caller in the comment.
   - If nothing uses the symbol, delete it.

   A passing Knip check does not prove that deletion was safe. The workspace build and tests catch missing cross-workspace exports. The private submodule uses `require()` to load the built `dist/*.js` files, and CI does not check it out.

6. **Write a clear PR title.** It becomes part of the release changelog. Use the same type prefix as a commit message.
7. **Open the PR** against `main` and fill in the description with context on what changed and why.
8. A maintainer will review and may request changes. Address feedback with new commits. Do not force-push after review starts.

---

## Questions?

If you have questions about a large change, open a GitHub Discussion or comment on the relevant issue before starting work.
