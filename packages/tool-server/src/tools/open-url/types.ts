export interface OpenUrlParams {
  udid: string;
  url: string;
  /** Physical iOS only. The app that receives the URL. */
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
   * Caveat: set for http(s) URLs on iOS/Android and for every URL on HarmonyOS;
   * never on Chromium.
   */
  note?: string;
  /** iOS simulator: the system prompt that holds the URL until it is answered. */
  pendingAlert?: PendingAlert;
}

export type OpenUrlServices = Record<string, never>;
