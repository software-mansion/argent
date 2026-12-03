import { z } from "zod";
import { globalPreference } from "../mechanisms/ios";
import { defineSetting } from "../types";

const REGION = /^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,4})*$/;

export const region = defineSetting<string>({
  key: "region",
  schema: z.string().regex(REGION, "a locale identifier such as en_US"),
  summary: "Locale identifier for date, number, and currency formats (e.g. `en_US`).",
  ios: globalPreference<string>({
    key: "AppleLocale",
    type: "-string",
    notification: "AppleLanguagePreferencesChangedNotification",
    applies: "relaunch",
    parse: (raw) => (REGION.test(raw) ? raw : undefined),
  }),
});
