import type { z } from "zod";
import type { biometricsZodSchema } from "./schema";

export type BiometricsParams = z.infer<typeof biometricsZodSchema>;

export interface BiometricsResult {
  action: BiometricsParams["action"];
  /** iOS: the enrollment state read back after the call. */
  enrolled?: boolean;
  /** Android: the emulator finger that was touched. */
  fingerId?: number;
}

export type BiometricsServices = Record<string, never>;
