import type { SettingDescriptor } from "../types";
import { airplaneMode } from "./airplane-mode";
import { appearance } from "./appearance";
import { autoRotate } from "./auto-rotate";
import { boldText } from "./bold-text";
import { cellular } from "./cellular";
import { clock } from "./clock";
import { doNotDisturb } from "./do-not-disturb";
import { increaseContrast } from "./increase-contrast";
import { language } from "./language";
import { locationServices } from "./location-services";
import { reduceMotion } from "./reduce-motion";
import { reduceTransparency } from "./reduce-transparency";
import { region } from "./region";
import { textSize } from "./text-size";
import { wifi } from "./wifi";

/**
 * Every setting the tool supports, in the order reads list them. The tool
 * schema, read mode and the flow step are all built from this array, so a new
 * setting is one descriptor file and one line here.
 */
export const SETTINGS: readonly SettingDescriptor[] = [
  appearance,
  textSize,
  boldText,
  reduceMotion,
  increaseContrast,
  reduceTransparency,
  language,
  region,
  clock,
  // Before the radios it switches off, so a call that turns airplane mode on
  // and a radio back on (in-flight Wi-Fi) ends with that radio on, and a
  // restore turns airplane mode off before it restores them.
  airplaneMode,
  wifi,
  cellular,
  locationServices,
  autoRotate,
  doNotDisturb,
] as SettingDescriptor[];
