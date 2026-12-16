import type { z } from "zod";
import type { telephonyZodSchema } from "./schema";

export type TelephonyParams = z.infer<typeof telephonyZodSchema>;

export interface TelephonyResult {
  action: TelephonyParams["action"];
  phoneNumber: string;
}

export type TelephonyServices = Record<string, never>;
