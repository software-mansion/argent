import { z } from "zod";
import { globalPreference, parseDefaultsArray } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const language = defineSetting<string[]>({
  key: "language",
  schema: z
    .array(z.string().regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, "a language tag such as de-DE"))
    .min(1),
  summary: "Preferred languages, most preferred first, as language tags (de-DE).",
  ios: globalPreference<string[]>({
    key: "AppleLanguages",
    type: "-array",
    notification: "AppleLanguagePreferencesChangedNotification",
    applies: "relaunch",
    parse: parseDefaultsArray,
  }),
});
