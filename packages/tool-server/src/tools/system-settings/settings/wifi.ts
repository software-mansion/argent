import { z } from "zod";
import { shellCommand } from "../mechanisms/android";
import { defineSetting } from "../types";

export const wifi = defineSetting<boolean>({
  key: "wifi",
  schema: z.boolean(),
  summary: "Wi-Fi radio.",
  android: {
    ...shellCommand<boolean>({
      write: (value) => `svc wifi ${value ? "enable" : "disable"}`,
      // `cmd wifi status` needs root before API 30; the dump does not. No `grep -m`:
      // closing the pipe early makes dumpsys report a broken pipe on stderr.
      read: "dumpsys wifi | grep 'Wi-Fi is'",
      parse: (out) => {
        const state = /Wi-Fi is (enabled|disabled)/i.exec(out)?.[1]?.toLowerCase();
        return state === "enabled" ? true : state === "disabled" ? false : undefined;
      },
      settleMs: 10_000,
    }),
    check: async (ctx, value) =>
      ctx.isWireless && !value
        ? "turning Wi-Fi off would cut the wireless adb connection to this device"
        : null,
  },
});
