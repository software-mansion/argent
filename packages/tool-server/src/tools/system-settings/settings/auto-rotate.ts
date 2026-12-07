import { z } from "zod";
import { settingsFlag } from "../mechanisms/android";
import { defineSetting } from "../types";

export const autoRotate = defineSetting<boolean>({
  key: "autoRotate",
  schema: z.boolean(),
  summary: "Rotate the screen with the device. Available on emulators.",
  android: {
    ...settingsFlag({
      namespace: "system",
      key: "accelerometer_rotation",
      on: "1",
      off: "0",
      unset: false,
    }),
    // The screen agent argent runs on a physical device turns auto-rotate off
    // while it runs, so a change would not hold.
    unavailable: async (ctx) =>
      ctx.isPhysical ? "argent's screen agent keeps auto-rotate off on a physical device" : null,
  },
});
