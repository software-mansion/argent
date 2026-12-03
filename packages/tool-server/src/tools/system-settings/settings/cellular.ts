import { z } from "zod";
import { settingsGet } from "../mechanisms/android";
import { androidSettingFailure } from "../errors";
import type { AndroidSettingContext } from "../types";
import { defineSetting } from "../types";

const MULTI_SIM_CONFIGS = new Set(["dsds", "dsda", "tsts"]);

/**
 * Where Android keeps the mobile data switch. With more than one modem it
 * keys it by subscription (`mobile_data<subId>` for the default data SIM,
 * GlobalSettingsHelper.getSettingName); otherwise it is plain `mobile_data`.
 */
async function readMobileData(ctx: AndroidSettingContext): Promise<string | null> {
  const config = (await ctx.shell("getprop persist.radio.multisim.config")).trim().toLowerCase();
  if (MULTI_SIM_CONFIGS.has(config)) {
    const sub = await settingsGet(ctx, "global", "multi_sim_data_call");
    if (sub !== null && Number(sub) >= 0) {
      const perSub = await settingsGet(ctx, "global", `mobile_data${sub}`);
      if (perSub !== null) return perSub;
    }
  }
  return settingsGet(ctx, "global", "mobile_data");
}

export const cellular = defineSetting<boolean>({
  key: "cellular",
  schema: z.boolean(),
  summary: "Mobile data switch on cellular-capable devices.",
  android: {
    applies: "live",
    settleMs: 10_000,
    async read(ctx) {
      const raw = await readMobileData(ctx);
      return raw === "1" ? true : raw === "0" ? false : { other: `mobile_data=${raw}` };
    },
    async write(ctx, value) {
      const command = `svc data ${value ? "enable" : "disable"}`;
      const out = (await ctx.shell(command)).trim();
      if (out) throw androidSettingFailure(ctx.serial, `\`${command}\`: ${out}`);
    },
    // A device without telephony (a Wi-Fi-only tablet) has no mobile data switch.
    unavailable: async (ctx) =>
      (await readMobileData(ctx)) === null ? "the device has no mobile data" : null,
  },
});
