import { z } from "zod";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";

export const clearAppDataZodSchema = z.object({
  udid: z.string().min(1).describe("Target device id from `list-devices`."),
  bundleId: z
    .string()
    .min(1)
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .describe("App identifier. iOS: bundle id. Android: package name."),
  resetKeychain: z
    .boolean()
    .optional()
    .describe(
      "iOS simulator only: also reset the simulator keychain, which holds the items of every app and survives an uninstall."
    ),
});
