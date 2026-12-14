import type { NativeDevtoolsInitFailedResult } from "../../blueprints/native-devtools";

export interface OpenUrlParams {
  udid: string;
  url: string;
  /** The app that receives the URL (iOS, tvOS, Android). */
  bundleId?: string;
}

export interface OpenUrlResult {
  opened: boolean;
  url: string;
  /**
   * Caveat: set for http(s) URLs on iOS/Android and for every URL on HarmonyOS;
   * never on Chromium.
   */
  note?: string;
  /** iOS/tvOS simulator with `bundleId`, as launch-app's `networkCapture`. */
  networkCapture?: string;
}

/** On an iOS/tvOS simulator with `bundleId`, the native-devtools precheck can stop the tool, as it stops launch-app. */
export type OpenUrlToolResult = OpenUrlResult | NativeDevtoolsInitFailedResult;

export type OpenUrlServices = Record<string, never>;
