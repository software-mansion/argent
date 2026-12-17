import type { NativeDevtoolsInitFailedResult } from "../../blueprints/native-devtools";

export interface OpenUrlParams {
  udid: string;
  url: string;
  /** The app that receives the URL (iOS, tvOS, Android). */
  bundleId?: string;
}

export interface PendingAlert {
  title?: string;
  message?: string;
  buttons: string[];
}

export interface OpenUrlResult {
  opened: boolean;
  url: string;
  /**
   * Without `bundleId`: a caveat for http(s) URLs on iOS/Android and for every
   * URL on HarmonyOS; never on Chromium. With `bundleId` on a simulator or
   * Android: launch-app's note on how the start went.
   */
  note?: string;
  /** iOS/tvOS simulator with `bundleId`, as launch-app's `networkCapture`. */
  networkCapture?: string;
  /** iOS simulator: the system prompt that holds the URL until it is answered. */
  pendingAlert?: PendingAlert;
}

/** On an iOS/tvOS simulator with `bundleId`, the native-devtools precheck can stop the tool, as it stops launch-app. */
export type OpenUrlToolResult = OpenUrlResult | NativeDevtoolsInitFailedResult;

export type OpenUrlServices = Record<string, never>;
