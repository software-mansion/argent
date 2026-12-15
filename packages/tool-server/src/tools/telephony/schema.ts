import { z } from "zod";

/** Digits with an optional leading +, the form the emulator console accepts. */
const PHONE_NUMBER = /^\+?\d{1,20}$/;

export const telephonyZodSchema = z
  .object({
    udid: z.string().min(1).describe("Android emulator serial from `list-devices`."),
    action: z
      .enum(["call", "accept", "hangup", "sms"])
      .describe(
        "`call`: ring the emulator from `phoneNumber`. `accept`: answer that call. `hangup`: end it. `sms`: deliver `message` from `phoneNumber`."
      ),
    phoneNumber: z
      .string()
      .regex(PHONE_NUMBER, "phoneNumber must be digits with an optional leading +")
      .describe("Caller or sender number, for example +15551234567."),
    message: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Required for `sms`: the text to deliver. May span lines; no emoji such as 😀; up to about 4000 bytes."
      ),
  })
  .refine((p) => p.action !== "sms" || p.message !== undefined, {
    message: "action `sms` requires message",
    path: ["message"],
  });
