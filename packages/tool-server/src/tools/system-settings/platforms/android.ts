import { FAILURE_CODES } from "@argent/registry";
import { androidSettingFailure } from "../errors";
import type { DeviceInfo } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { isAdbTransportFailure, isAndroidTv, runAdb } from "../../../utils/adb";
import { externalNativeId } from "../../../utils/external-devices";
import { runSystemSettings } from "../engine";
import type { AndroidSettingContext, SystemSettingsResult, SystemSettingsServices } from "../types";
import type { SystemSettingsParams } from "../schema";

const SHELL_TIMEOUT_MS = 15_000;

/**
 * adb's own notices on stderr, not the device command's: the daemon starting
 * (`* daemon not running; starting now at tcp:5037`) and a client/server
 * version mismatch (`adb server version (41) doesn't match this client (40);
 * killing...`).
 */
export function stripAdbNotices(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return (
        trimmed !== "" &&
        !trimmed.startsWith("*") &&
        !/^adb server version \(\d+\) doesn't match this client/i.test(trimmed)
      );
    })
    .join("\n");
}

/**
 * adb over the network: `host:port` on a non-loopback host, or an mDNS name
 * (`adb-<id>._adb-tls-connect._tcp`). `localhost:5555` is a forwarded
 * emulator, which a radio change cannot cut off.
 */
export function isWirelessSerial(serial: string): boolean {
  if (/\._adb(-tls-connect)?\._tcp/.test(serial)) return true;
  const match = /^(.+):\d+$/.exec(serial);
  if (!match) return false;
  const host = match[1]!.replace(/^\[|\]$/g, "");
  return !/^(localhost|127(\.\d+){3}|::1)$/i.test(host);
}

export function createAndroidContext(device: DeviceInfo): AndroidSettingContext {
  const serial = device.id;
  let sdk: Promise<number> | undefined;
  const ctx: AndroidSettingContext = {
    serial,
    isWireless: isWirelessSerial(externalNativeId(serial)),
    isPhysical: device.kind === "device",
    async shell(command) {
      let result: { stdout: string; stderr: string };
      try {
        result = await runAdb(["-s", serial, "shell", command], { timeoutMs: SHELL_TIMEOUT_MS });
      } catch (err) {
        // adb could not run the command at all: keep its own classification.
        if (isAdbTransportFailure(err)) throw err;
        throw androidSettingFailure(serial, err instanceof Error ? err.message : String(err), err);
      }
      // Several device commands refuse on stderr and still exit 0.
      const refusal = stripAdbNotices(result.stderr);
      if (refusal) throw androidSettingFailure(serial, `\`${command}\`: ${refusal}`);
      return result.stdout;
    },
    sdkLevel() {
      sdk ??= ctx.shell("getprop ro.build.version.sdk").then((out) => {
        const level = Number.parseInt(out.trim(), 10);
        if (!Number.isFinite(level)) {
          throw androidSettingFailure(serial, `unreadable API level "${out.trim()}"`);
        }
        return level;
      });
      return sdk;
    },
  };
  return ctx;
}

export const androidImpl: PlatformImpl<
  SystemSettingsServices,
  SystemSettingsParams,
  SystemSettingsResult
> = {
  requires: ["adb"],
  handler: async (_services, params, device) => {
    if (await isAndroidTv(device.id)) {
      throw new InvalidToolInputError("system-settings does not support Android TV.", {
        error_code: FAILURE_CODES.SYSTEM_SETTING_UNSUPPORTED,
        failure_stage: "android_system_setting_tv",
        failure_area: "tool_server",
        error_kind: "unsupported",
      });
    }
    const ctx = createAndroidContext(device);
    return runSystemSettings({
      platform: "android",
      deviceId: device.id,
      ctx,
      requested: params.settings,
      apiLevel: () => ctx.sdkLevel(),
    });
  },
};
