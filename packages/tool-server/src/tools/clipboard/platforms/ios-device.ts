import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { UnsupportedOperationError } from "../../../utils/capability";
import {
  ensureDeviceReady,
  readPasteboardText,
  setPasteboardText,
} from "../../../utils/ios-device/devicectl";
import type { ClipboardParams, ClipboardResult } from "../schema";

const OLD_DEVICECTL = /unknown option '--device'/i;

export const iosDeviceImpl: PlatformImpl<
  Record<string, never>,
  ClipboardParams,
  ClipboardResult
> = {
  requires: ["xcrun"],
  async handler(_services, { udid, text }, device) {
    await ensureDeviceReady(udid);
    try {
      if (text === undefined) return { text: await readPasteboardText(udid) };
      await setPasteboardText(udid, text);
      return { text };
    } catch (err) {
      if (OLD_DEVICECTL.test((err as Error).message)) {
        throw new UnsupportedOperationError(
          "clipboard",
          device,
          "the clipboard on an iPhone needs Xcode 27.1 or later"
        );
      }
      throw err;
    }
  },
};
