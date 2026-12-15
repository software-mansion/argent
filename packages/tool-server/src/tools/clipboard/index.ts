import type { Registry, ToolCapability, ToolDefinition } from "@argent/registry";
import { dispatchByPlatform } from "../../utils/cross-platform-tool";
import { clipboardZodSchema, type ClipboardParams, type ClipboardResult } from "./schema";
import { makeIosImpl } from "./platforms/ios";
import { iosDeviceImpl } from "./platforms/ios-device";
import { makeAndroidImpl } from "./platforms/android";

const capability: ToolCapability = {
  apple: { simulator: true, device: true },
  android: { emulator: true },
};

export function createClipboardTool(
  registry: Registry
): ToolDefinition<ClipboardParams, ClipboardResult> {
  return {
    id: "clipboard",
    description: `Read or set the device clipboard without pasting.
Use to check what the app copied (copy buttons, share links, OTP copy), or to fill the clipboard before the app reads it. To paste into a field, use \`paste\`.
With \`text\`, sets the clipboard (iOS simulator, iPhone, Android emulator). Without \`text\`, reads it (iOS only).
Returns \`{ text }\`, the clipboard content. Fails on physical Android devices, Apple TV, and when reading on Android.`,
    zodSchema: clipboardZodSchema,
    searchHint: "clipboard pasteboard copy read get set text",
    interaction: {
      startedMsg: ({ params }) =>
        params.text === undefined ? "Reading the clipboard" : "Setting the clipboard",
      completedMsg: ({ params }) =>
        params.text === undefined ? "Read the clipboard" : "Set the clipboard",
      failedMsg: ({ failureSignal }) => `Clipboard call failed: ${failureSignal.error_code}`,
    },
    capability,
    services: () => ({}),
    execute: dispatchByPlatform<
      Record<string, never>,
      Record<string, never>,
      ClipboardParams,
      ClipboardResult
    >({
      toolId: "clipboard",
      capability,
      ios: makeIosImpl(registry),
      iosDevice: iosDeviceImpl,
      android: makeAndroidImpl(registry),
    }),
  };
}
