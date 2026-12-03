import { z } from "zod";
import { settingsKey } from "../mechanisms/android";
import { clockFormat, type ClockFormat } from "../mechanisms/ios";
import { defineSetting } from "../types";

export const clock = defineSetting<ClockFormat>({
  key: "clock",
  schema: z.enum(["12h", "24h", "default"]),
  summary: "Clock format. Use `default` to follow the region.",
  ios: clockFormat(),
  android: settingsKey<ClockFormat>({
    namespace: "system",
    key: "time_12_24",
    toDevice: (value) => (value === "24h" ? "24" : value === "12h" ? "12" : null),
    fromDevice: (raw) =>
      raw === null ? "default" : raw === "24" ? "24h" : raw === "12" ? "12h" : undefined,
  }),
});
