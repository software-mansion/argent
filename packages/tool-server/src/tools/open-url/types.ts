import type { NativeDevtoolsInitFailedResult } from "../../blueprints/native-devtools";

export interface OpenUrlParams {
  udid: string;
  url: string;
  /** The app that receives the URL (iOS, tvOS, Android). */
  bundleId?: string;
}

export type OpenUrlResult =
  | {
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
  | NativeDevtoolsInitFailedResult;

export type OpenUrlServices = Record<string, never>;
