import type { z } from "zod";
import type { clearAppDataZodSchema } from "./schema";

export type ClearAppDataParams = z.infer<typeof clearAppDataZodSchema>;

export interface ClearAppDataResult {
  bundleId: string;
  cleared: true;
  keychainReset?: true;
}

export type ClearAppDataServices = Record<string, never>;
