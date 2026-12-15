import { FAILURE_CODES, FailureError } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { adbShell, shellQuote } from "../../../utils/adb";
import type { SendPushNotificationParams, SendPushNotificationResult } from "../schema";

interface Alert {
  title?: string;
  body: string;
}

function readAlert(aps: Record<string, unknown>): Alert | undefined {
  const alert = aps.alert;
  if (typeof alert === "string" && alert) return { body: alert };
  if (typeof alert !== "object" || alert === null) return undefined;
  const { title, body } = alert as { title?: unknown; body?: unknown };
  const text = typeof body === "string" && body ? body : typeof title === "string" ? title : "";
  if (!text) return undefined;
  return { title: typeof title === "string" && text !== title ? title : undefined, body: text };
}

function postCommand({ title, body }: Alert): string {
  const titleFlag = title ? `-t ${shellQuote(title)} ` : "";
  const tag = `argent-push-${Date.now()}`;
  return `cmd notification post -S bigtext ${titleFlag}${tag} ${shellQuote(body)}`;
}

export const androidImpl: PlatformImpl<
  Record<string, never>,
  SendPushNotificationParams,
  SendPushNotificationResult
> = {
  requires: ["adb"],
  async handler(_services, { udid, payload }) {
    const alert = readAlert(payload.aps);
    if (!alert) {
      throw new InvalidToolInputError(
        "On Android, `payload.aps.alert` must hold the text to show: a string, or an object with `title` and `body`."
      );
    }
    const output = await adbShell(udid, postCommand(alert), { timeoutMs: 15_000 });
    if (/error occurred|exception/i.test(output)) {
      throw new FailureError(`Failed to post the notification on ${udid}: ${output.trim()}`, {
        error_code: FAILURE_CODES.ANDROID_PUSH_NOTIFICATION_FAILED,
        failure_stage: "android_push_notification_post",
        failure_area: "tool_server",
        error_kind: "subprocess",
      });
    }
    return { sent: true, deliveredToApp: false };
  },
};
