import { z } from "zod";
import { animationScales } from "../mechanisms/android";
import { accessibilityFlag } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const reduceMotion = defineSetting<boolean>({
  key: "reduceMotion",
  schema: z.boolean(),
  summary: "On Android, `true` turns animations off and `false` resets them to normal speed.",
  ios: accessibilityFlag("ReduceMotionEnabled"),
  android: animationScales(),
});
