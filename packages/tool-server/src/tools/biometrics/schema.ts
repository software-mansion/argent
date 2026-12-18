import { z } from "zod";

export const biometricsZodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe(
      "Target device id from `list-devices` (iOS simulator UDID or Android emulator serial)."
    ),
  action: z
    .enum(["enroll", "unenroll", "match", "fail"])
    .describe(
      "`enroll`/`unenroll`: turn the simulator's Face ID or Touch ID enrollment on or off (iOS only). " +
        "`match`: present an enrolled face or finger. `fail`: present one that does not match."
    ),
  fingerId: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe(
      "Android only: emulator finger to touch. Defaults to 1 for `match` and 2 for `fail`; `fail` needs a finger that is not enrolled."
    ),
});
