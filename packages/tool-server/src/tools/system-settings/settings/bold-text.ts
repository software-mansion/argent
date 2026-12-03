import { z } from "zod";
import { settingsFlag } from "../mechanisms/android";
import { accessibilityFlag } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const boldText = defineSetting<boolean>({
  key: "boldText",
  schema: z.boolean(),
  summary: "Bold text.",
  ios: accessibilityFlag("EnhancedTextLegibilityEnabled"),
  android: {
    // Older releases store the key and ignore it.
    minApi: 31,
    ...settingsFlag({
      namespace: "secure",
      key: "font_weight_adjustment",
      on: "300",
      off: "0",
      unset: false,
    }),
  },
});
