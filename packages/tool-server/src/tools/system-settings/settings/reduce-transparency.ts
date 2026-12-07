import { z } from "zod";
import { accessibilityFlag } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const reduceTransparency = defineSetting<boolean>({
  key: "reduceTransparency",
  schema: z.boolean(),
  summary: "Reduce transparency.",
  ios: accessibilityFlag("EnhancedBackgroundContrastEnabled"),
});
