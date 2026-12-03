import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FAILURE_CODES } from "@argent/registry";
import { iosSettingFailure } from "../errors";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { isTvOsSimulator } from "../../../utils/ios-devices";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import { runSystemSettings } from "../engine";
import type { IosSettingContext, SystemSettingsResult, SystemSettingsServices } from "../types";
import type { SystemSettingsParams } from "../schema";

const execFileAsync = promisify(execFile);

const SIMCTL_TIMEOUT_MS = 30_000;

export function createIosContext(udid: string): IosSettingContext {
  return {
    udid,
    async simctl(args) {
      try {
        const { stdout, stderr } = await execFileAsync(
          "xcrun",
          await simctlArgsForUdid(udid, args),
          { timeout: SIMCTL_TIMEOUT_MS, killSignal: SIMCTL_KILL_SIGNAL, encoding: "utf8" }
        );
        return { stdout, stderr };
      } catch (err) {
        const e = err as { stderr?: string; message?: string };
        throw iosSettingFailure(udid, e.stderr?.trim() || e.message || String(err), err);
      }
    },
  };
}

export const iosImpl: PlatformImpl<
  SystemSettingsServices,
  SystemSettingsParams,
  SystemSettingsResult
> = {
  requires: ["xcrun"],
  handler: async (_services, params, device) => {
    // tvOS simulators are `ios` / `simulator` too, so the capability matrix
    // cannot exclude them; Apple TV has none of these settings.
    if (await isTvOsSimulator(device.id)) {
      throw new InvalidToolInputError("system-settings does not support Apple TV simulators.", {
        error_code: FAILURE_CODES.SYSTEM_SETTING_UNSUPPORTED,
        failure_stage: "ios_system_setting_tv",
        failure_area: "tool_server",
        error_kind: "unsupported",
      });
    }
    return runSystemSettings({
      platform: "ios",
      deviceId: device.id,
      ctx: createIosContext(device.id),
      requested: params.settings,
    });
  },
};
