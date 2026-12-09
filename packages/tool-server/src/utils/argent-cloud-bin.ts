import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import {
  ARGENT_CLOUD_COMMAND,
  argentCloudClientEnv,
  forArgentCloudUser,
  resolveArgentCloudClient,
} from "@argent/configuration-core";

/**
 * Thrown when there is no Argent Cloud client to run: `argent-cloud` has no
 * build for this platform, its platform package is missing, or
 * `ARGENT_DEV_CLOUD_BIN` is not executable. The message is for the user.
 */
export class ArgentCloudUnavailableError extends Error {
  constructor(
    message: string,
    /** No client for this machine however Argent is installed (an Intel Mac, Windows). */
    readonly unsupportedHere = false
  ) {
    super(message);
    this.name = "ArgentCloudUnavailableError";
  }
}

let cachedBin: string | undefined;
/** The last bundled path that resolved in this process, kept when the cache is cleared. */
let lastBundled: string | undefined;
/** Whether this process resolved the client before, so a resolve loads `argent-cloud` again. */
let resolvedBefore = false;

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * The Argent Cloud client to run: `ARGENT_DEV_CLOUD_BIN` when set, else the
 * binary bundled with Argent through the `argent-cloud` package. Never one on
 * PATH. A resolved path is kept for the process; a failure is not, so a fixed
 * install recovers without a restart.
 *
 * Node keeps the `argent-cloud` module it loaded first, so after an in-place
 * upgrade its `binaryPath()` expects the old platform package and throws. A
 * later resolve therefore loads the module again. Where that cannot be done,
 * the last bundled path is used again while it runs (the upgrade puts the new
 * binary there); otherwise the message asks for a restart.
 *
 * @throws ArgentCloudUnavailableError when there is none.
 */
export async function argentCloudBin(): Promise<string> {
  if (cachedBin) return cachedBin;
  const client = await resolveArgentCloudClient(process.env, { fresh: resolvedBefore });
  const firstResolve = !resolvedBefore;
  resolvedBefore = true;
  if (!client.ok) {
    // Only the stale module's complaint about the platform package: any other
    // failure (an unusable override, a removed package) is reported.
    const stale = client.code === "BINARY_NOT_INSTALLED";
    if (stale && lastBundled !== undefined && (await isExecutableFile(lastBundled))) {
      cachedBin = lastBundled;
      return lastBundled;
    }
    throw new ArgentCloudUnavailableError(
      // After the first resolve, the platform package may have changed under a
      // module this process cannot load again.
      stale && !firstResolve
        ? `${client.message} If you reinstalled Argent while the tool-server ran and this message stays, restart the tool-server: run \`argent server stop\`, and the next tool call starts it again.`
        : client.message,
      // Not under Rosetta, where an arm64 Node fixes it.
      client.code === "UNSUPPORTED_PLATFORM"
    );
  }
  cachedBin = client.path;
  if (client.source === "bundled") lastBundled = client.path;
  return client.path;
}

/** Why there is no Argent Cloud client to run, or null when there is one. */
export async function argentCloudUnavailableReason(): Promise<string | null> {
  try {
    await argentCloudBin();
    return null;
  } catch (err) {
    if (err instanceof ArgentCloudUnavailableError) return err.message;
    throw err;
  }
}

/** The environment to run the client with, so it names `argent cloud` in its hints. */
export function argentCloudEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return argentCloudClientEnv(env);
}

/** The command to quote to the agent and the user: the bundled client is not on PATH. */
export function argentCloudCommand(): string {
  return ARGENT_CLOUD_COMMAND;
}

/**
 * `text` from the client in words for an Argent user: `argent cloud <command>`
 * where a daemon that a standalone client started says `argent-cloud <command>`,
 * and an Argent update where the client says to update `argent-cloud`.
 */
export function asArgentCloudCommand(text: string): string {
  return forArgentCloudUser(text);
}

/** Forget the resolved path, so the next call resolves it again (after a spawn hit ENOENT). */
export function forgetArgentCloudBin(): void {
  cachedBin = undefined;
}

/** Test-only: forget every path this process resolved. */
export function __resetArgentCloudBinForTests(): void {
  cachedBin = undefined;
  lastBundled = undefined;
  resolvedBefore = false;
}
