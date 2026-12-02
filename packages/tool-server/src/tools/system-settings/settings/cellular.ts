import { z } from "zod";
import { settingsGet, shellCommand } from "../mechanisms/android";
import { defineSetting } from "../types";

const backend = shellCommand<boolean>({
  write: (value) => `svc data ${value ? "enable" : "disable"}`,
  read: "settings get global mobile_data",
  parse: (out) => (out === "1" ? true : out === "0" ? false : undefined),
  settleMs: 10_000,
});

export const cellular = defineSetting<boolean>({
  key: "cellular",
  schema: z.boolean(),
  summary: "Mobile data.",
  android: {
    ...backend,
    // A device without telephony (a Wi-Fi-only tablet) has no mobile_data.
    unavailable: async (ctx) =>
      (await settingsGet(ctx, "global", "mobile_data")) === null
        ? "the device has no mobile data"
        : null,
  },
});
