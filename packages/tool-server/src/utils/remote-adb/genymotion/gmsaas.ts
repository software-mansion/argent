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

const GMSAAS_INSTALL_HINT =
  "Install gmsaas (`pip3 install gmsaas`) and point it at the Android SDK " +
  "(`gmsaas config set android-sdk-path <sdk path>`), then call boot-device again.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function lastJson(stdout: string): Record<string, unknown> | null {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function errorText(out: Record<string, unknown> | null, stderr: string): string {
  const error = out && isRecord(out.error) ? out.error : null;
  const message = error && typeof error.message === "string" ? error.message : "";
  return message || stderr.trim().split("\n").pop() || "no output";
}

async function gmsaas(
  config: GenymotionConfig,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<Record<string, unknown>> {
  const bin = await commandOnPath("gmsaas");
  if (!bin) {
    throw new RemoteAdbCloudError(
      `Genymotion SaaS needs the gmsaas CLI to open adb to a device. ${GMSAAS_INSTALL_HINT}`,
      "dependency_missing"
    );
  }
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ["--format", "json", ...args],
      {
        env: { ...process.env, [GENYMOTION_TOKEN_ENV]: config.token },
        timeout: options.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        const out = lastJson(stdout);
        if (!err) {
          resolve(out ?? {});
          return;
        }
        reject(new RemoteAdbCloudError(`gmsaas ${args[1]}: ${errorText(out, stderr)}`, "network"));
      }
    );
  });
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
