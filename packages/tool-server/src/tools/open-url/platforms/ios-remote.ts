import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { InvalidToolInputError } from "../../../utils/capability";
import { simctlOpenUrl } from "../../../utils/cloud-ios";
import type { OpenUrlParams, OpenUrlResult, OpenUrlServices } from "../types";
import { httpDeepLinkNote } from "../deep-link-note";

export const iosRemoteImpl: PlatformImpl<OpenUrlServices, OpenUrlParams, OpenUrlResult> = {
  requires: ["argent-cloud"],
  handler: async (_services, params) => {
    // Its client cannot read the installed app's Info.plist, which the scheme check needs.
    if (params.bundleId !== undefined) {
      throw new InvalidToolInputError(
        "`bundleId` is not supported on Argent Cloud simulators. Omit it: the system then picks the app.",
        { failure_stage: "open_url_bundle_id_platform", error_kind: "unsupported" }
      );
    }
    await simctlOpenUrl(params.udid, params.url);
    return { opened: true, url: params.url, note: httpDeepLinkNote(params.url) };
  },
};
