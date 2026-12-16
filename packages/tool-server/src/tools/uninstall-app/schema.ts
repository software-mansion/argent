import { z } from "zod";
import { BUNDLE_ID_MESSAGE, BUNDLE_ID_PATTERN } from "../../utils/bundle-id";

export const uninstallAppZodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe("iOS simulator or iPhone UDID, or Android serial, from `list-devices`."),
  bundleId: z
    .string()
    .regex(BUNDLE_ID_PATTERN, BUNDLE_ID_MESSAGE)
    .describe("Bundle id (iOS) or package name (Android)."),
});

export type UninstallAppParams = z.infer<typeof uninstallAppZodSchema>;

export interface UninstallAppResult {
  uninstalled: boolean;
  updateRemoved?: true;
  note?: string;
}
