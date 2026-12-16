import { z } from "zod";

export const clipboardZodSchema = z.object({
  udid: z
    .string()
    .min(1)
    .describe("iOS simulator or iPhone UDID, or Android emulator serial, from `list-devices`."),
  text: z
    .string()
    .optional()
    .describe(
      "Text to put on the device clipboard, as given: `{{secret:NAME}}` is not resolved (use `paste` for secrets). Omit to read the clipboard (iOS only)."
    ),
});

export type ClipboardParams = z.infer<typeof clipboardZodSchema>;

export interface ClipboardResult {
  text: string;
}
