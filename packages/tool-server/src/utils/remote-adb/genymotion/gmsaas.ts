import { execFile } from "node:child_process";
import { commandOnPath } from "../../command-on-path";
import { RemoteAdbCloudError } from "../adapter";
import { GENYMOTION_TOKEN_ENV, type GenymotionConfig } from "./config";

/**
 * The gmsaas CLI, for the one step the HTTP API does not offer: its ADB
 * Tunnel bridges a local port to the instance, and `instances adbconnect`
 * prints the serial (`localhost:<port>`). The tunnel's protocol is not public.
 */

const ADBCONNECT_TIMEOUT_MS = 60_000;
const ADBDISCONNECT_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 20_000;
const MIN_VERSION = [1, 14, 1];

const GMSAAS_INSTALL_HINT =
  "Install gmsaas 1.14.1 or newer (`pipx install gmsaas`, or `pipx upgrade gmsaas`) and point it at the Android SDK " +
  "(`gmsaas config set android-sdk-path <sdk path>`), then call boot-device again.";

const CACHED_TOKEN_HINT =
  "gmsaas may use a token saved with `gmsaas auth token` instead of " +
  `${GENYMOTION_TOKEN_ENV}: run \`gmsaas auth reset\`, then call boot-device again.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The JSON object gmsaas printed, also when a warning line precedes it. */
function jsonOf(output: string): Record<string, unknown> | null {
  const text = output.trim();
  const whole = parseObject(text);
  if (whole) return whole;
  for (const line of text.split("\n").reverse()) {
    const parsed = parseObject(line.trim());
    if (parsed) return parsed;
  }
  return null;
}

function errorText(out: Record<string, unknown> | null, stderr: string, stdout: string): string {
  const error = out && isRecord(out.error) ? out.error : null;
  const message = error && typeof error.message === "string" ? error.message : "";
  const lastLine = (text: string) => text.trim().split("\n").pop()?.trim() ?? "";
  return message || lastLine(stderr) || lastLine(stdout) || "no output";
}

function hintFor(message: string): string {
  return /\b40[14]\b|INVALID_TOKEN|NOT_AUTHENTICATED|INSTANCE_NOT_FOUND/.test(message)
    ? ` ${CACHED_TOKEN_HINT}`
    : "";
}

async function gmsaasBin(): Promise<string> {
  const bin = await commandOnPath("gmsaas");
  if (!bin) {
    throw new RemoteAdbCloudError(
      `Genymotion SaaS needs the gmsaas CLI to open adb to a device. ${GMSAAS_INSTALL_HINT}`,
      "dependency_missing"
    );
  }
  return bin;
}

async function gmsaas(
  config: GenymotionConfig,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<Record<string, unknown>> {
  const bin = await gmsaasBin();
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ["--format", "compactjson", ...args],
      {
        env: { ...process.env, [GENYMOTION_TOKEN_ENV]: config.token },
        timeout: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve(jsonOf(stdout) ?? {});
          return;
        }
        const message = errorText(jsonOf(stderr) ?? jsonOf(stdout), stderr, stdout);
        reject(
          new RemoteAdbCloudError(
            `gmsaas ${args.slice(0, 2).join(" ")}: ${message}${hintFor(message)}`,
            "network"
          )
        );
      }
    );
  });
}

function setupError(message: string): RemoteAdbCloudError {
  return new RemoteAdbCloudError(`${message} ${GMSAAS_INSTALL_HINT}`, "dependency_missing");
}

function olderThanMinimum(version: string): boolean {
  const parts = version.split(".").map((p) => parseInt(p, 10) || 0);
  for (let i = 0; i < MIN_VERSION.length; i++) {
    const have = parts[i] ?? 0;
    if (have !== MIN_VERSION[i]) return have < MIN_VERSION[i]!;
  }
  return false;
}

let checked = false;

/**
 * Checks that gmsaas runs, is new enough, and knows the Android SDK, so a
 * setup problem shows before a billed device starts.
 */
export async function checkGmsaas(config: GenymotionConfig): Promise<void> {
  if (checked) return;
  const run = (args: string[]) =>
    gmsaas(config, args, { timeoutMs: CHECK_TIMEOUT_MS }).catch((err: unknown) => {
      if (err instanceof RemoteAdbCloudError && err.kind === "dependency_missing") throw err;
      throw setupError(`gmsaas does not run: ${err instanceof Error ? err.message : String(err)}.`);
    });
  const about = await run(["--version"]);
  const version = typeof about.version === "string" ? about.version : "";
  if (!version || olderThanMinimum(version)) {
    throw setupError(`gmsaas ${version || "of an unknown version"} is too old.`);
  }
  const listed = await run(["config", "list"]);
  const settings = isRecord(listed.configuration) ? listed.configuration : {};
  if (!settings["android-sdk-path"]) throw setupError("gmsaas has no Android SDK path.");
  checked = true;
}

export function __resetGmsaasCheckForTesting(): void {
  checked = false;
}

/** Opens the ADB Tunnel to `uuid` and returns the serial adb reaches it at. */
export async function adbConnect(
  config: GenymotionConfig,
  uuid: string,
  signal: AbortSignal
): Promise<string> {
  const out = await gmsaas(config, ["instances", "adbconnect", uuid], {
    timeoutMs: ADBCONNECT_TIMEOUT_MS,
    signal,
  });
  const instance = isRecord(out.instance) ? out.instance : out;
  const serial = instance.adb_serial;
  if (typeof serial !== "string" || !serial.includes(":")) {
    throw new RemoteAdbCloudError("gmsaas adbconnect printed no adb serial", "network");
  }
  return serial;
}

export async function adbDisconnect(config: GenymotionConfig, uuid: string): Promise<void> {
  await gmsaas(config, ["instances", "adbdisconnect", uuid], {
    timeoutMs: ADBDISCONNECT_TIMEOUT_MS,
  });
}
