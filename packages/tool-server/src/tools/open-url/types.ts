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
  /** Routing advice, a pending prompt, or a warning from the app launch. */
  note?: string;
  /** Network capture status when targeting an app on a local Apple simulator or Android. */
  networkCapture?: string;
  /** iOS simulator: the system prompt that holds the URL until it is answered. */
  pendingAlert?: PendingAlert;
}

/** On local Apple simulators, native-devtools setup can block a targeted launch. */
export type OpenUrlToolResult = OpenUrlResult | NativeDevtoolsInitFailedResult;

export type OpenUrlServices = Record<string, never>;
