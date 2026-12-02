import { z } from "zod";
import { shellCommand } from "../mechanisms/android";
import { simctlUi } from "../mechanisms/ios";
import { defineSetting } from "../types";

const APPEARANCES = ["light", "dark"] as const;
type Appearance = (typeof APPEARANCES)[number];

export const appearance = defineSetting<Appearance>({
  key: "appearance",
  schema: z.enum(APPEARANCES),
  summary: "Light or dark system appearance (dark mode).",
  ios: simctlUi<Appearance>("appearance", {
    fromDevice: (raw) =>
      (APPEARANCES as readonly string[]).includes(raw) ? (raw as Appearance) : undefined,
  }),
  android: shellCommand<Appearance>({
    write: (value) => `cmd uimode night ${value === "dark" ? "yes" : "no"}`,
    // It echoes the new mode.
    writeOk: (out) => out === "" || /^Night mode: (yes|no)$/.test(out),
    read: "cmd uimode night",
    parse: (out) => {
      const mode = /Night mode: (\w+)/.exec(out)?.[1];
      return mode === "yes" ? "dark" : mode === "no" ? "light" : undefined;
    },
  }),
});
