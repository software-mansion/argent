import { z } from "zod";
import { shellCommand } from "../mechanisms/android";
import { defineSetting } from "../types";

export const airplaneMode = defineSetting<boolean>({
  key: "airplaneMode",
  schema: z.boolean(),
  summary: "Turning airplane mode on also turns Bluetooth off.",
  android: {
    ...shellCommand<boolean>({
      write: (value) => `cmd connectivity airplane-mode ${value ? "enable" : "disable"}`,
      read: "settings get global airplane_mode_on",
      parse: (out) => (out === "1" ? true : out === "0" ? false : undefined),
      settleMs: 5_000,
    }),
    check: async (ctx, value) =>
      ctx.isWireless && value
        ? "airplane mode would cut the wireless adb connection to this device"
        : null,
    notes: (value) => (value ? ["Airplane mode also turned Bluetooth off."] : []),
  },
});
