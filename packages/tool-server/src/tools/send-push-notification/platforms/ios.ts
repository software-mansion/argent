import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { FAILURE_CODES, FailureError, subprocessFailureMetadata } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { simctlArgsForUdid } from "../../../utils/ios-device-sets";
import { SIMCTL_KILL_SIGNAL } from "../../../utils/simctl-config";
import type { SendPushNotificationParams, SendPushNotificationResult } from "../schema";

const execFileAsync = promisify(execFile);

async function withPayloadFile<T>(payload: unknown, run: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "argent-push-"));
  try {
    const path = join(dir, "payload.apns");
    await writeFile(path, JSON.stringify(payload));
    return await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const iosImpl: PlatformImpl<
  Record<string, never>,
  SendPushNotificationParams,
  SendPushNotificationResult
> = {
  requires: ["xcrun"],
  async handler(_services, { udid, bundleId, payload }) {
    await withPayloadFile(payload, async (path) => {
      const args = await simctlArgsForUdid(udid, ["push", udid, bundleId, path]);
      try {
        await execFileAsync("xcrun", args, { timeout: 15_000, killSignal: SIMCTL_KILL_SIGNAL });
      } catch (err) {
        const stderr = (err as { stderr?: string }).stderr?.trim();
        throw new FailureError(
          `Failed to send a push notification to ${bundleId} on ${udid}: ${stderr || (err as Error).message}`,
          {
            error_code: FAILURE_CODES.IOS_PUSH_NOTIFICATION_FAILED,
            failure_stage: "ios_push_notification_simctl",
            failure_area: "tool_server",
            error_kind: "subprocess",
            ...subprocessFailureMetadata(err, "xcrun_simctl"),
          },
          { cause: err as Error }
        );
      }
    });
    return { sent: true, deliveredToApp: true };
  },
};
