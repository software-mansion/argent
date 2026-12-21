#!/usr/bin/env node
/**
 * argent CLI entry point. Dispatch only: subcommand implementations live in the
 * sibling workspace packages (@argent/installer, @argent/mcp, @argent/cli) and
 * are lazy-imported from bundles in dist/.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type * as Installer from "@argent/installer";
import type * as Mcp from "@argent/mcp";
import type * as Cli from "@argent/cli";
import { BUNDLED_RUNTIME_PATHS } from "./bundled-paths.js";
import { argentHomeDir, installFatalHandlers } from "./fatal-handlers.js";
import {
  INSTALLER_COMMAND_META,
  installerHelpRequested,
  printInstallerHelp,
  type InstallerCommand,
} from "./installer-help.js";

const PACKAGE_NAME = "@swmansion/argent";

function getInstalledVersion(): string | null {
  try {
    const pkgPath = path.resolve(import.meta.dirname, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? null;
  } catch {
    return null;
  }
}

const [, , command, ...rest] = process.argv;
const isMcpServer = command === "mcp";

installFatalHandlers({ isMcpServer });

// `summary` is shared with the per-command `--help` so the two can't drift;
// `details` are rendered only in this table.
function installerHelpEntry(command: InstallerCommand): string {
  const meta = INSTALLER_COMMAND_META[command];
  const details = (meta.details ?? []).map((line) => `\n              ${line}`).join("");
  return `${meta.summary}${details}`;
}

function printHelp(): void {
  const version = getInstalledVersion() ?? "unknown";
  console.log(`
argent v${version}

Usage: argent <command> [options]

Drive an app from a shell:
  argent run list-devices                      Find a running device, or start one with boot-device
  export ARGENT_UDID=<id>                      Replaces --udid. Set it again in each new shell
  argent run launch-app --bundleId <id> --capture
  argent run tap --x 0.5 --y 0.32 --capture
  argent run type --text "hello" --capture     Tap the field first. --clear empties it, --key enter submits
  argent run swipe --fromX 0.5 --fromY 0.8 --toX 0.5 --toY 0.3 --capture      Scrolls down
  argent run home --capture                    Also: long-press --x --y, and back (iOS has no back button)

  --capture waits until the screen settles, then prints its element tree. Skip describe after it.
  Tap the @(x,y) that the tree shows next to an element. Do not guess points from a screenshot.
  Read text, values, and switch states from the tree.
  The on-screen keyboard can move or cover fields. Take the next field's point from the new tree.
  Send steps you already know in one call:
    argent run run-sequence --capture --steps-json '[{"tool":"tap","args":{"x":0.5,"y":0.2}},{"tool":"type","args":{"text":"hello"}}]'
  Wait for slow content: argent run await-ui-element --condition visible --selector-json '{"text":"Done"}' --capture
  Type credentials as {{secret:NAME}}. Leave the tool-server and the user's Metro running.
  Guides for E2E tests, React Native, profiling, and other devices: argent run get-skill

Commands:
  mcp         ${installerHelpEntry("mcp")}
  init        ${installerHelpEntry("init")}
  install     ${installerHelpEntry("install")}
  update      ${installerHelpEntry("update")}
  uninstall   ${installerHelpEntry("uninstall")}
  remove      ${installerHelpEntry("remove")}
  doctor      Check the install, editor MCP entries, skills, device toolchains, and Argent Cloud
  tools       List tools exposed by the tool-server
  run         Invoke a tool by name (use \`argent run <tool> --help\` for flags)
  e2e         Run an e2e test by name or YAML path (use \`argent e2e --help\` for options)
  server      Manage the shared tool-server (start / status / usage / stop / logs)
  lens        Open Argent Lens bound to a fresh coding-agent session (macOS)
  link        Route client requests to a remote tool-server
  unlink      Remove the persisted remote tool-server link
  enable      Enable a feature flag (global by default, --scope project for project)
  disable     Disable a feature flag (global by default, --scope project for project)
  flags       Show current feature-flag state
  providers   Inspect and manage external device providers (list / check / publish / withdraw / prune)
  config      Manage configuration (list / get / set / unset, project & global)
  secrets     List the secrets a {{secret:NAME}} placeholder can type, and their sources
  telemetry   Manage opt-out telemetry (status / enable / disable)
  cloud       Run the Argent Cloud client bundled with Argent (\`argent cloud --help\` lists its commands)

Options:
  --help, -h     Show this help message
  --version, -v  Show version

Run \`argent <command> --help\` for command-specific help.

Package: ${PACKAGE_NAME}
`);
}

// The bundles are produced at build time by scripts/bundle-tools.cjs into dist/;
// typed against the workspace packages so calls are still checked.
async function loadInstaller(): Promise<typeof Installer> {
  return (await import("./installer.mjs" as any)) as typeof Installer;
}
async function loadMcp(): Promise<typeof Mcp> {
  return (await import("./mcp-server.mjs" as any)) as typeof Mcp;
}
async function loadCli(): Promise<typeof Cli> {
  return (await import("./cli-cmds.mjs" as any)) as typeof Cli;
}

/**
 * Creates a missing Argent home as 0700 before any command writes to it, so a
 * home made under umask 002 is not refused as shared.
 */
function createPrivateArgentHome(): void {
  const home = argentHomeDir();
  try {
    fs.mkdirSync(path.dirname(home), { recursive: true });
    fs.mkdirSync(home, { mode: 0o700 });
  } catch {
    // Already there, or reported by whatever later needs the directory.
  }
}

/** Commands, and "command subcommand" pairs, that must not create a missing Argent home. */
const LEAVES_HOME_ALONE = new Set([
  "",
  "cloud",
  "doctor",
  "uninstall",
  "remove",
  "--help",
  "-h",
  "--version",
  "-v",
  "server usage",
]);

function leavesHomeAlone(command: string | undefined, rest: string[]): boolean {
  return (
    LEAVES_HOME_ALONE.has(command ?? "") ||
    (rest[0] !== undefined && LEAVES_HOME_ALONE.has(`${command} ${rest[0]}`))
  );
}

async function main(): Promise<void> {
  // The installers forward argv to side-effecting functions that ignore
  // `--help` (so `argent uninstall --help` would run the real, destructive
  // command), and `mcp` is handed no argv at all, so a help flag there starts
  // the stdio server and blocks on stdin. Every other subcommand parses
  // `--help` itself.
  if (installerHelpRequested(command, rest)) {
    // installerHelpRequested only returns true for an InstallerCommand.
    printInstallerHelp(command as Parameters<typeof printInstallerHelp>[0]);
    return;
  }

  if (!leavesHomeAlone(command, rest)) createPrivateArgentHome();

  switch (command) {
    case "mcp": {
      const mcp = await loadMcp();
      /**
       * Best-effort heal of `<argent-home>/cli.json`, off the startup path. A
       * committed local install (`npm install` only) never runs
       * `init`/`update` and device providers need the record to find a CLI. The
       * CLI path comes from `bundlePath` so it stays on the version-stable
       * package dir.
       */
      void loadInstaller()
        .then(({ healCliRecord }) =>
          healCliRecord({
            cli: path.join(path.dirname(BUNDLED_RUNTIME_PATHS.bundlePath), "cli.js"),
            mode: BUNDLED_RUNTIME_PATHS.installKind ?? "global",
            version: BUNDLED_RUNTIME_PATHS.version ?? getInstalledVersion(),
          })
        )
        .catch(() => {});
      return mcp.startMcpServer({ paths: BUNDLED_RUNTIME_PATHS });
    }
    case "init":
    case "install":
      return (await loadInstaller()).init(rest);
    case "update":
      return (await loadInstaller()).update(rest);
    case "uninstall":
    case "remove":
      return (await loadInstaller()).uninstall(rest);
    case "doctor":
      return (await loadCli()).doctor(rest, { paths: BUNDLED_RUNTIME_PATHS });
    case "tools":
      return (await loadCli()).tools(rest, { paths: BUNDLED_RUNTIME_PATHS });
    case "run":
      return (await loadCli()).run(rest, { paths: BUNDLED_RUNTIME_PATHS });
    case "e2e":
    case "flow":
      return (await loadCli()).e2e(rest, { paths: BUNDLED_RUNTIME_PATHS });
    case "server":
      return (await loadCli()).server(rest, { paths: BUNDLED_RUNTIME_PATHS });
    case "lens":
      return (await loadCli()).lens(rest, { paths: BUNDLED_RUNTIME_PATHS });
    case "link":
      return (await loadCli()).link(rest);
    case "unlink":
      return (await loadCli()).unlink(rest);
    case "enable":
      return (await loadCli()).enable(rest);
    case "disable":
      return (await loadCli()).disable(rest);
    case "flags":
      return (await loadCli()).flags(rest);
    case "config":
      return (await loadCli()).config(rest);
    case "secrets":
      return (await loadCli()).secrets(rest);
    case "telemetry":
      return (await loadCli()).telemetry(rest);
    case "providers":
      return (await loadCli()).providers(rest);
    case "cloud":
      return (await loadCli()).cloud(rest);
    case "--version":
    case "-v":
      console.log(getInstalledVersion() ?? "unknown");
      return;
    case "--help":
    case "-h":
    default:
      printHelp();
      if (command && command !== "--help" && command !== "-h") {
        process.exit(1);
      }
  }
}

// Matched by name: this file imports only node builtins.
function isUnsafeArgentHomeError(err: unknown): err is Error {
  return err instanceof Error && err.name === "UnsafeArgentHomeError";
}

main().catch((err) => {
  console.error(isUnsafeArgentHomeError(err) ? `argent: ${err.message}` : err);
  process.exit(1);
});
