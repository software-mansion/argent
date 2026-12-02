import { z } from "zod";
import { SETTINGS } from "./settings";
import type { SettingDescriptor } from "./types";

/** Where a setting works, appended to its summary so the schema says it. */
function availability(descriptor: SettingDescriptor): string {
  if (!descriptor.android) return " iOS only.";
  const minApi = descriptor.android.minApi;
  const android = minApi ? `Android API ${minApi}+` : "Android";
  return descriptor.ios ? (minApi ? ` ${android}.` : "") : ` ${android} only.`;
}

/**
 * One optional key per setting, generated from the registry so the schema can
 * never list a setting the tool lacks or miss one it has. Strict, so a typo
 * fails validation instead of being dropped.
 */
export const settingsSchema = z
  .object(
    Object.fromEntries(
      SETTINGS.map((descriptor) => [
        descriptor.key,
        descriptor.schema.optional().describe(`${descriptor.summary}${availability(descriptor)}`),
      ])
    ) as Record<string, z.ZodOptional<z.ZodType<unknown>>>
  )
  .strict();

export const zodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe("Device id from `list-devices` (iOS simulator UDID or Android serial)."),
  settings: settingsSchema
    .optional()
    .describe("Settings to change, at least one. Omit to read every setting the device supports."),
});

export type SystemSettingsParams = z.infer<typeof zodSchema>;
