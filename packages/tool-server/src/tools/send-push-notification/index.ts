import type { ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import {
  sendPushNotificationZodSchema,
  type SendPushNotificationParams,
  type SendPushNotificationResult,
} from "./schema";
import { iosImpl } from "./platforms/ios";
import { androidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true },
  android: { emulator: true },
};

export const sendPushNotificationTool: ToolDefinition<
  SendPushNotificationParams,
  SendPushNotificationResult
> = {
  id: "send-push-notification",
  description: `Send a push notification to an app on an iOS simulator, or show one on Android.
Use when testing how the app shows or handles a notification (banner, badge, tap to open, custom data).
iOS simulator: the app receives the APNs payload as from a real push. Android: the system shell posts \`aps.alert\` as a notification, so the app's code does not run and a tap does not open the app.
Returns \`{ sent: true, deliveredToApp }\`. Fails on physical devices.`,
  zodSchema: sendPushNotificationZodSchema,
  searchHint: "push notification apns fcm remote notification banner badge alert",
  interaction: {
    startedMsg: ({ params }) => `Sending a push notification to ${params.bundleId}`,
    completedMsg: ({ params }) => `Sent a push notification to ${params.bundleId}`,
    failedMsg: ({ failureSignal }) =>
      `Failed to send a push notification: ${failureSignal.error_code}`,
  },
  capability,
  services: () => ({}),
  execute: dispatchByPlatform<
    Record<string, never>,
    Record<string, never>,
    SendPushNotificationParams,
    SendPushNotificationResult
  >({
    toolId: "send-push-notification",
    capability,
    ios: iosImpl,
    android: androidImpl,
  }),
};
