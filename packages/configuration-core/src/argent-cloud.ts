// The Argent Cloud client that Argent runs: the `argent-cloud` binary bundled
// through the `argent-cloud` npm dependency, or `ARGENT_CLOUD_BIN` during
// development. Nothing on PATH is ever run, so a standalone install cannot
// answer in place of the bundled one.
//
// `argent-cloud` stays external in every bundle and is loaded at run time: its
// JS and its binary are proprietary and must not end up in Argent's tarball.

import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import * as path from "node:path";

/** How the client is quoted to users and agents: the bundled binary is not on PATH. */
export const ARGENT_CLOUD_COMMAND = "argent cloud";

export const ARGENT_CLOUD_BIN_ENV = "ARGENT_CLOUD_BIN";

export type ArgentCloudClientErrorCode =
  "UNSUPPORTED_PLATFORM" | "BINARY_NOT_INSTALLED" | "PACKAGE_NOT_INSTALLED" | "OVERRIDE_UNUSABLE";

export type ArgentCloudClient =
  | { ok: true; path: string; source: "bundled" | "override" }
  | { ok: false; code: ArgentCloudClientErrorCode; message: string };

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.X_OK);
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function binaryErrorCode(err: unknown): "UNSUPPORTED_PLATFORM" | "BINARY_NOT_INSTALLED" | null {
  if (!(err instanceof Error) || err.name !== "ArgentCloudBinaryError") return null;
  const code = (err as { code?: unknown }).code;
  return code === "UNSUPPORTED_PLATFORM" || code === "BINARY_NOT_INSTALLED" ? code : null;
}

/**
 * The binary picks its command set by its own name: one starting with
 * `argent-cloud` (such as `argent-cloud-dev`) gets the Argent Cloud commands,
 * any other the legacy `sim-remote` ones.
 */
function namedArgentCloud(file: string): boolean {
  return path.basename(file).startsWith("argent-cloud");
}

const REINSTALL = "Reinstall Argent.";

/**
 * The client to run. `ARGENT_CLOUD_BIN` wins when set; otherwise the binary of
 * the `argent-cloud` package installed with Argent. When there is none, the
 * result carries a message for the user: `argent-cloud`'s own for an
 * unsupported platform or a missing platform package.
 *
 * Spawn the path as is, without an `argv0` of its own: the binary picks its
 * command set by its own name, which must start with `argent-cloud`.
 */
export async function resolveArgentCloudClient(
  env: NodeJS.ProcessEnv = process.env
): Promise<ArgentCloudClient> {
  const raw = env[ARGENT_CLOUD_BIN_ENV]?.trim();
  if (raw) {
    // Absolute, so the spawn runs the file checked here and not a PATH match.
    const override = path.resolve(raw);
    if (!namedArgentCloud(override)) {
      return {
        ok: false,
        code: "OVERRIDE_UNUSABLE",
        message: `${ARGENT_CLOUD_BIN_ENV} is set to ${raw}, whose file name does not start with argent-cloud. The client picks its commands by that name. Rename the file, or unset ${ARGENT_CLOUD_BIN_ENV} to use the Argent Cloud client bundled with Argent.`,
      };
    }
    return (await isExecutableFile(override))
      ? { ok: true, path: override, source: "override" }
      : {
          ok: false,
          code: "OVERRIDE_UNUSABLE",
          message: `${ARGENT_CLOUD_BIN_ENV} is set to ${raw}, which is not an executable file. Unset it to use the Argent Cloud client bundled with Argent.`,
        };
  }
  let binaryPath: () => string;
  try {
    ({ binaryPath } = await import("argent-cloud"));
  } catch {
    return {
      ok: false,
      code: "PACKAGE_NOT_INSTALLED",
      message: `The argent-cloud package that Argent depends on is not installed. ${REINSTALL}`,
    };
  }
  let bin: string;
  try {
    bin = binaryPath();
  } catch (err) {
    const code = binaryErrorCode(err);
    if (code) return { ok: false, code, message: (err as Error).message };
    // An unreadable or broken platform package manifest.
    return {
      ok: false,
      code: "BINARY_NOT_INSTALLED",
      message: `argent-cloud could not find its binary: ${err instanceof Error ? err.message : String(err)}. ${REINSTALL}`,
    };
  }
  if (!(await isExecutableFile(bin))) {
    return {
      ok: false,
      code: "BINARY_NOT_INSTALLED",
      message: `The Argent Cloud client ${bin} is missing or not executable. ${REINSTALL}`,
    };
  }
  return { ok: true, path: bin, source: "bundled" };
}
