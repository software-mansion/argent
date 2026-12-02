import { z } from "zod";
import { animationScales } from "../mechanisms/android";
import { accessibilityFlag } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const reduceMotion = defineSetting<boolean>({
  key: "reduceMotion",
  schema: z.boolean(),
  summary: "Reduce motion. On Android, sets the three animation scales to 0 (off) or 1.",
  ios: accessibilityFlag("ReduceMotionEnabled"),
  android: animationScales(),
});
