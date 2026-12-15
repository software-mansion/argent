import { z } from "zod";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";

export const sendPushNotificationZodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe("iOS simulator UDID or Android emulator serial from `list-devices`."),
  bundleId: z
    .string()
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .describe("Bundle id (iOS) or package name (Android) of the app the notification is for."),
  payload: z
    .object({ aps: z.record(z.string(), z.unknown()) })
    .catchall(z.unknown())
    .describe(
      'APNs payload, e.g. `{"aps":{"alert":{"title":"Hi","body":"Text"},"badge":1},"orderId":42}`. Keys besides `aps` reach the app as custom data on iOS.'
    ),
});

export type SendPushNotificationParams = z.infer<typeof sendPushNotificationZodSchema>;

export interface SendPushNotificationResult {
  sent: true;
  deliveredToApp: boolean;
}
