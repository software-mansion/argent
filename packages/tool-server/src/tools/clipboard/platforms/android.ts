import type { Registry } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { UnsupportedOperationError } from "../../../utils/capability";
import type { ClipboardParams, ClipboardResult } from "../schema";
import { writeClipboard } from "./shared";

export function makeAndroidImpl(
  registry: Registry
): PlatformImpl<Record<string, never>, ClipboardParams, ClipboardResult> {
  return {
    requires: ["adb"],
    async handler(_services, { text }, device) {
      if (text === undefined) {
        throw new UnsupportedOperationError(
          "clipboard",
          device,
          "Android has no supported way to read the clipboard from outside the focused app. Read what the app shows after a paste instead"
        );
      }
      await writeClipboard(registry, device, text);
      return { text };
    },
  };
}
