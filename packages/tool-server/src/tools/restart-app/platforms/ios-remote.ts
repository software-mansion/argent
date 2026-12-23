import type { Registry } from "@argent/registry";
import type { PlatformImpl } from "../../../utils/cross-platform-tool";
import { remoteSimctl } from "../../../utils/simctl-backend";
import type { RestartAppIosServices, RestartAppParams, RestartAppResult } from "../types";
import { buildIosRestartHandler } from "./shared";

export function makeIosRemoteImpl(
  registry: Registry
): PlatformImpl<RestartAppIosServices, RestartAppParams, RestartAppResult> {
  return {
    requires: ["sim-remote"],
    handler: buildIosRestartHandler(registry, remoteSimctl),
  };
}
