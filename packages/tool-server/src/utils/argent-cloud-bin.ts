import { ARGENT_CLOUD_COMMAND, resolveArgentCloudClient } from "@argent/configuration-core";

/**
 * Thrown when there is no Argent Cloud client to run: `argent-cloud` has no
 * build for this platform, its platform package is missing, or
 * `ARGENT_CLOUD_BIN` is not executable. The message is for the user.
 */
export class ArgentCloudUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgentCloudUnavailableError";
  }
}

let cachedBin: string | undefined;

/**
 * The Argent Cloud client to run: `ARGENT_CLOUD_BIN` when set, else the binary
 * bundled with Argent through the `argent-cloud` package. Never one on PATH.
 * A resolved path is kept for the process; a failure is not, so a fixed
 * install recovers without a restart.
 *
 * @throws ArgentCloudUnavailableError when there is none.
 */
export async function argentCloudBin(): Promise<string> {
  if (cachedBin) return cachedBin;
  const client = await resolveArgentCloudClient();
  if (!client.ok) throw new ArgentCloudUnavailableError(client.message);
  cachedBin = client.path;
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

/** The command to quote to the agent and the user: the bundled client is not on PATH. */
export function argentCloudCommand(): string {
  return ARGENT_CLOUD_COMMAND;
}

/**
 * `text` with the client's own `argent-cloud <command>` hints (such as
 * "Run: argent-cloud login") spelled as `argent cloud <command>`, the command
 * that reaches the bundled client.
 */
export function asArgentCloudCommand(text: string): string {
  return text.replace(/(^|[\s`'"(])argent-cloud(?= [a-z])/g, `$1${ARGENT_CLOUD_COMMAND}`);
}

export function forgetArgentCloudBin(): void {
  cachedBin = undefined;
}
