import { z } from "zod";
import { shellCommand } from "../mechanisms/android";
import { defineSetting } from "../types";

const MODES = ["off", "priority", "alarms", "total"] as const;
type DndMode = (typeof MODES)[number];

/** `settings global zen_mode` values. */
const ZEN_MODE: Record<string, DndMode> = {
  "0": "off",
  "1": "priority",
  "2": "total",
  "3": "alarms",
};

export const doNotDisturb = defineSetting<DndMode>({
  key: "doNotDisturb",
  schema: z.enum(MODES),
  summary: "Do Not Disturb: off, priority only, alarms only, or total silence.",
  android: {
    // `cmd notification set_dnd` is missing on API 28.
    minApi: 29,
    ...shellCommand<DndMode>({
      // Silent on success; a bad mode prints "Invalid filter" and exits 0.
      write: (value) => `cmd notification set_dnd ${value === "total" ? "on" : value}`,
      read: "settings get global zen_mode",
      parse: (out) => ZEN_MODE[out],
      settleMs: 2_000,
    }),
  },
});
