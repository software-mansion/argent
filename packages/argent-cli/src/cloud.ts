import { spawn, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import * as p from "@clack/prompts";
import { MIN_ARGENT_CLOUD_VERSION } from "@argent/configuration-core";
import {
  ArgentCloudInstallError,
  argentCloudInstallPath,
  argentCloudPathNotes,
  findArgentCloudInstalls,
  installArgentCloud,
  isUsableArgentCloud,
  resolveArgentCloudRelease,
  type ArgentCloudInstall,
  type ArgentCloudRelease,
} from "@argent/installer";
import { parseCommandArgs, UsageError } from "./command-args.js";

const INSTALL_HINT = "Run `argent cloud install`.";
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];

type Log = (line: string) => void;

/** `argent cloud install`, or any other `argent cloud <args>` run as `argent-cloud <args>`. */
export async function cloud(args: string[]): Promise<void> {
  const [command, ...rest] = args;
  try {
    if (command === undefined || command === "--help" || command === "-h") {
      printUsage();
    } else if (command === "install") {
      await installCommand(rest);
    } else {
      process.exitCode = await runInherited(await argentCloudToRun(), args);
    }
  } catch (err) {
    if (!(err instanceof ArgentCloudInstallError)) throw err;
    exitWith(`argent cloud: ${err.message}`);
  }
}

function printUsage(): void {
  console.log(`Usage:
  argent cloud <command> [args]          Run argent-cloud <command> [args]
  argent cloud install [--version X.Y.Z]  Install argent-cloud as ${tildePath(argentCloudInstallPath())}

Run \`argent cloud help\` to list the argent-cloud commands.`);
}

function printInstallUsage(): void {
  console.log(`Usage: argent cloud install [--version X.Y.Z]

Install the latest argent-cloud as ${tildePath(argentCloudInstallPath())}, checked against
the release's SHA256SUMS. Does nothing when argent-cloud ${MIN_ARGENT_CLOUD_VERSION} or newer is already installed.

Options:
  --version X.Y.Z  Install this release instead of the latest.`);
}

function tildePath(file: string): string {
  const home = os.homedir();
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

function exitWith(message: string): never {
  console.error(message);
  process.exit(1);
}

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function parseInstallVersion(args: string[]): string | undefined {
  try {
    const { positionals, options } = parseCommandArgs(args, { version: { kind: "value" } });
    if (positionals.length > 0) {
      throw new UsageError(
        `Unexpected argument "${positionals[0]}". To install an app on a simulator, run \`argent cloud simctl install <UDID> <APP>\`.`
      );
    }
    return options.version as string | undefined;
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`Error: ${err.message}`);
    printInstallUsage();
    process.exit(2);
  }
}

async function installCommand(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    printInstallUsage();
    return;
  }
  const release = resolveArgentCloudRelease(parseInstallVersion(args));
  const installs = await findArgentCloudInstalls();
  const reusable = installs.find((install) =>
    release.version ? install.version === release.version : isUsableArgentCloud(install)
  );
  if (reusable) {
    console.log(`argent-cloud ${reusable.version} is already installed at ${reusable.path}.`);
    printPathNotes(reusable.path, console.log);
    return;
  }
  console.log(`Downloading ${release.asset} (${release.version ?? "latest"}).`);
  const installed = await installArgentCloud(release);
  console.log(`Installed ${installLabel(installed)}.`);
  printPathNotes(installed.path, console.log);
}

function printPathNotes(installed: string, log: Log): void {
  for (const note of argentCloudPathNotes(installed)) log(note);
}

function installLabel(install: ArgentCloudInstall): string {
  return install.version ? `argent-cloud ${install.version} at ${install.path}` : install.path;
}

function outdatedText(install: ArgentCloudInstall): string {
  return install.version
    ? `${installLabel(install)} is older than ${MIN_ARGENT_CLOUD_VERSION}, the version Argent needs.`
    : `${install.path} reports no argent-cloud version. Argent needs ${MIN_ARGENT_CLOUD_VERSION} or newer.`;
}

async function confirmInstall(): Promise<boolean> {
  const answer = await p.confirm({
    message: `argent-cloud is not installed. Install it as ${tildePath(argentCloudInstallPath())}?`,
  });
  return answer === true;
}

async function installLatest(release: ArgentCloudRelease): Promise<string> {
  const installed = await installArgentCloud(release);
  printPathNotes(installed.path, console.error);
  return installed.path;
}

/**
 * `ARGENT_CLOUD_BIN` as set, else the first recent enough `argent-cloud`. With
 * none, installs the latest on a TTY and exits with a hint without one.
 */
async function argentCloudToRun(): Promise<string> {
  const fromEnv = process.env.ARGENT_CLOUD_BIN?.trim();
  if (fromEnv) return fromEnv;
  const installs = await findArgentCloudInstalls();
  const usable = installs.find(isUsableArgentCloud);
  if (usable) return usable.path;
  const release = resolveArgentCloudRelease();
  const outdated = installs[0];
  if (!outdated) {
    if (!isInteractive() || !(await confirmInstall())) {
      exitWith(`argent-cloud is not installed. ${INSTALL_HINT}`);
    }
    return installLatest(release);
  }
  if (!isInteractive()) exitWith(`${outdatedText(outdated)} ${INSTALL_HINT}`);
  console.error(`${outdatedText(outdated)} Installing the latest release.`);
  return installLatest(release);
}

/** Forwards SIGTERM and SIGHUP; a terminal's Ctrl-C already reaches the child. */
function forwardSignals(child: ChildProcess): () => void {
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  const ignore = () => {};
  process.on("SIGINT", ignore);
  for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
  return () => {
    process.off("SIGINT", ignore);
    for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
  };
}

/** Runs `bin` with this terminal's stdio and resolves to its exit code (128 + n for signal n). */
function runInherited(bin: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: "inherit" });
    const stopForwarding = forwardSignals(child);
    child.on("error", (err) => {
      stopForwarding();
      console.error(`argent cloud: could not run ${bin}: ${err.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      stopForwarding();
      resolve(code ?? 128 + (signal ? os.constants.signals[signal] : 0));
    });
  });
}
