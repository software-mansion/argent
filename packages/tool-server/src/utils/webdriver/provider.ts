import type { Capabilities, WebDriverHub } from "./wire";

export type WebDriverOs = "android" | "ios";

/** Pages the hub's owner shows for a session. Every field is optional. */
export interface WebDriverSessionLinks {
  dashboard?: string;
  video?: string;
  logs?: string;
}

/**
 * One place that hands out devices over WebDriver: a self-hosted Appium server
 * or a device cloud. Everything else (sessions, keepalive, recovery, the tools)
 * is shared, so a cloud adds one file that implements this and one line in
 * `providers/index.ts`.
 */
export interface WebDriverProvider {
  /**
   * Lower-case letters and digits. `webdriver:<id>` in boot-device opens a
   * session; the device it returns is `webdriver-<id>-<suffix>`.
   */
  readonly id: string;
  /** Shown in list-devices and in errors, e.g. "Appium server". */
  readonly name: string;
  /** What the user sets to use this provider, for the error when it is not set up. */
  readonly setupHint: string;
  /** The hub URL and credentials from config and environment, or null when not set up. */
  hub(): WebDriverHub | null;
  /**
   * The capabilities the user configured for every session, merged under the
   * ones boot-device passes.
   */
  defaultCapabilities?(): Capabilities;
  /**
   * The capability request as the hub needs it: vendor options (`bstack:options`,
   * `sauce:options`, `lt:options`), names, idle timeout. Runs after the app upload.
   */
  prepareCapabilities(capabilities: Capabilities): Capabilities;
  /**
   * Uploads a local `.apk`, `.aab`, `.ipa` or `.zip` and returns what the hub
   * takes as `appium:app` (e.g. `bs://<id>`). Without it a local path is sent as is,
   * which only a hub on this machine can open.
   */
  uploadApp?(hub: WebDriverHub, localPath: string, signal?: AbortSignal): Promise<string>;
  /**
   * Seconds without a command after which the hub ends the session, for the
   * capabilities sent. Argent sends a cheap command well inside it while the
   * device is in use.
   */
  idleTimeoutSeconds(capabilities: Capabilities): number;
  /** Links to the session's page, video and logs, when the hub has them. */
  sessionLinks?(hub: WebDriverHub, sessionId: string): Promise<WebDriverSessionLinks>;
  /** Called before Argent ends a session, e.g. to mark its status. Errors are ignored. */
  beforeRelease?(hub: WebDriverHub, sessionId: string): Promise<void>;
}
