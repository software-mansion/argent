import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { remoteSimctl } from "../../../utils/simctl-backend";
import type { LaunchAppIosServices, LaunchAppParams, LaunchAppResult } from "../types";
import { buildIosLaunchHandler } from "./shared";

/** Routes through the Argent Cloud client's `simctl launch` instead of `xcrun simctl launch`. */
export const iosRemoteImpl: PlatformImpl<LaunchAppIosServices, LaunchAppParams, LaunchAppResult> = {
  requires: ["argent-cloud"],
  handler: buildIosLaunchHandler(remoteSimctl),
};
