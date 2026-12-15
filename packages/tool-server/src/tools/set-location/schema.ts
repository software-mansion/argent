import { z } from "zod";

export const setLocationZodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe("iOS simulator UDID or Android emulator serial from `list-devices`."),
  latitude: z.number().min(-90).max(90).describe("Latitude in degrees, -90 to 90."),
  longitude: z.number().min(-180).max(180).describe("Longitude in degrees, -180 to 180."),
});

export type SetLocationParams = z.infer<typeof setLocationZodSchema>;

export interface SetLocationResult {
  latitude: number;
  longitude: number;
}
