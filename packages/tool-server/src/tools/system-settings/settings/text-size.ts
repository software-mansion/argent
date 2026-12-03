import { z } from "zod";
import { settingsKey } from "../mechanisms/android";
import { simctlUi } from "../mechanisms/ios";
import { defineSetting } from "../types";

/**
 * iOS's Dynamic Type categories with the Android font_scale for each: the
 * category's body point size divided by the default 17 pt.
 */
const TEXT_SIZES = {
  "extra-small": 0.82,
  "small": 0.88,
  "medium": 0.94,
  "large": 1.0,
  "extra-large": 1.12,
  "extra-extra-large": 1.24,
  "extra-extra-extra-large": 1.35,
  "accessibility-medium": 1.65,
  "accessibility-large": 1.94,
  "accessibility-extra-large": 2.35,
  "accessibility-extra-extra-large": 2.76,
  "accessibility-extra-extra-extra-large": 3.12,
} as const;
type TextSize = keyof typeof TEXT_SIZES;
const TEXT_SIZE_NAMES = Object.keys(TEXT_SIZES) as [TextSize, ...TextSize[]];

export const textSize = defineSetting<TextSize>({
  key: "textSize",
  schema: z.enum(TEXT_SIZE_NAMES),
  summary:
    "iOS Dynamic Type category or its Android font-scale equivalent. `large` is the standard size.",
  ios: simctlUi<TextSize>("content_size", {
    fromDevice: (raw) => (raw in TEXT_SIZES ? (raw as TextSize) : undefined),
  }),
  android: settingsKey<TextSize>({
    namespace: "system",
    key: "font_scale",
    toDevice: (value) => String(TEXT_SIZES[value]),
    fromDevice: (raw) => {
      const scale = raw === null ? 1 : Number(raw);
      return TEXT_SIZE_NAMES.find((name) => Math.abs(TEXT_SIZES[name] - scale) < 0.005);
    },
  }),
});
