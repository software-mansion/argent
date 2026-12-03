import { z } from "zod";
import { settingsKey } from "../mechanisms/android";
import { simctlUi } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const increaseContrast = defineSetting<boolean>({
  key: "increaseContrast",
  schema: z.boolean(),
  summary: "Higher display contrast. On Android, changing it recreates the foreground activity.",
  ios: simctlUi<boolean>("increase_contrast", {
    toDevice: (value) => (value ? "enabled" : "disabled"),
    fromDevice: (raw) => (raw === "enabled" ? true : raw === "disabled" ? false : undefined),
  }),
  android: {
    minApi: 34,
    ...settingsKey<boolean>({
      namespace: "secure",
      key: "contrast_level",
      toDevice: (value) => (value ? "1" : "0"),
      fromDevice: (raw) => {
        const level = raw === null ? 0 : Number(raw);
        return level === 1 ? true : level === 0 ? false : undefined;
      },
    }),
    notes: () => ["Android recreates the foreground activity when the contrast changes."],
  },
});
