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

const INSTALL_HINT =
  "Install gmsaas 1.14.1 or newer (`pipx install gmsaas`, or `pipx upgrade gmsaas`) and point it at the Android SDK " +
  "(`gmsaas config set android-sdk-path <sdk path>`), then call boot-device again.";

const TOKEN_HINT =
  `Check ${GENYMOTION_TOKEN_ENV} and the network. gmsaas prefers a token saved with \`gmsaas auth token\`: ` +
  "`gmsaas auth reset` removes it.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The object `--format compactjson` prints on its last line. */
function jsonOf(output: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(lastLine(output));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function lastLine(text: string): string {
  return text.trim().split("\n").pop()!.trim();
}

function errorText(stdout: string, stderr: string): string {
  const out = jsonOf(stderr) ?? jsonOf(stdout);
  const error = isRecord(out?.error) ? out.error : {};
  if (Array.isArray(error.issues) && error.issues.length > 0) return error.issues.join(" ");
  if (typeof error.message === "string" && error.message) return error.message;
  return lastLine(stderr) || lastLine(stdout) || "no output";
}

function withTokenHint(message: string): string {
  return /Authentication failed|\b40[14]\b/.test(message) ? `${message} ${TOKEN_HINT}` : message;
}

async function gmsaasBin(): Promise<string> {
  const bin = await commandOnPath("gmsaas");
  if (!bin) {
    throw new RemoteAdbCloudError(
      `Genymotion SaaS needs the gmsaas CLI to open adb to a device. ${INSTALL_HINT}`,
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
        const message = withTokenHint(errorText(stdout, stderr));
        reject(
          new RemoteAdbCloudError(`gmsaas ${args.slice(0, 2).join(" ")}: ${message}`, "network")
        );
      }
    );
  });
}

/** Runs `gmsaas doctor`, so a setup problem shows before a billed device starts. */
export async function checkGmsaas(config: GenymotionConfig): Promise<void> {
  try {
    await gmsaas(config, ["doctor"], { timeoutMs: CHECK_TIMEOUT_MS });
  } catch (err) {
    const { kind, message } = err as RemoteAdbCloudError;
    if (kind === "dependency_missing") throw err;
    const onlyAuthFailed = message.endsWith(TOKEN_HINT) && !message.includes("Android SDK");
    if (onlyAuthFailed) throw new RemoteAdbCloudError(message, "refused");
    throw new RemoteAdbCloudError(`${message} ${INSTALL_HINT}`, "dependency_missing");
  }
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
