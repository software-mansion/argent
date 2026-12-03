import { z } from "zod";
import { settingsGet, settingsPut } from "../mechanisms/android";
import { androidSettingFailure } from "../errors";
import { defineSetting } from "../types";

/** API 29 added `cmd location`; API 28 prints "No shell command implementation." and exits 0. */
const CMD_LOCATION_API = 29;

export const locationServices = defineSetting<boolean>({
  key: "locationServices",
  schema: z.boolean(),
  summary: "Device-wide location switch. Per-app access is separate.",
  android: {
    applies: "live",
    settleMs: 5_000,
    async read(ctx) {
      if ((await ctx.sdkLevel()) >= CMD_LOCATION_API) {
        const out = (await ctx.shell("cmd location is-location-enabled")).trim();
        return out === "true" ? true : out === "false" ? false : { other: out };
      }
      return Boolean(await settingsGet(ctx, "secure", "location_providers_allowed"));
    },
    async write(ctx, value) {
      if ((await ctx.sdkLevel()) >= CMD_LOCATION_API) {
        const command = `cmd location set-location-enabled ${value}`;
        const out = (await ctx.shell(command)).trim();
        if (out) throw androidSettingFailure(ctx.serial, `\`${command}\`: ${out}`);
        return;
      }
      await settingsPut(
        ctx,
        "secure",
        "location_providers_allowed",
        value ? "+gps,+network" : "-gps,-network"
      );
    },
    notes: (value) =>
      value
        ? []
        : [
            "On images with Google Play services, turning location off can open a dialog over the app; dismiss it before continuing.",
          ],
  },
});
