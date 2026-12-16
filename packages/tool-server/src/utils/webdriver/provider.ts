import type { Capabilities, WebDriverHub } from "./wire";

export type WebDriverOs = "android" | "ios";

/** Pages the hub's owner shows for a session. Every field is optional. */
export interface WebDriverSessionLinks {
  dashboard?: string;
  video?: string;
  logs?: string;
}

/** A hub's answer to a failed command. */
export interface WebDriverHubError {
  status: number;
  /** The W3C error code, such as `unknown error`. */
  error: string;
  message: string;
}

/** A device a cloud reserved for one session, with the WebDriver endpoint it opened for it. */
export interface WebDriverReservation {
  hub: WebDriverHub;
  /** The capabilities to send to `hub`. */
  capabilities: Capabilities;
  links?: WebDriverSessionLinks;
  /** True once the cloud ended the reservation, e.g. after its idle timeout. */
  ended?(): Promise<boolean>;
  /**
   * Gives the device back to the cloud, which also ends the session on `hub`.
   * Argent may call it more than once.
   */
  release(): Promise<void>;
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
  /**
   * The hub URL and credentials from config and environment, or null when not set up.
   * With `reserveDevice`, the cloud's API instead.
   */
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
   * Capabilities besides `appium:app` that name the app (`kobiton:app`). When
   * boot-device passes any app capability, the configured ones are dropped.
   */
  readonly appCapabilities?: readonly string[];
  /**
   * Uploads a local `.apk`, `.aab`, `.ipa` or `.zip` and returns what the hub
   * takes as `appium:app` (e.g. `bs://<id>`). Without it a local path is sent
   * as is, which only a hub on this machine can open. Send the file with
   * `uploadMultipart` or `uploadFile` from `../upload-body`. Throw
   * `UploadAuthRejectedError` from there when the hub's own API refuses the credentials.
   */
  uploadApp?(hub: WebDriverHub, localPath: string, signal?: AbortSignal): Promise<string>;
  /**
   * The file extensions `uploadApp` takes, lower case with the dot (`.ipa`).
   * Other files are refused before the upload. Omit it to upload any file.
   */
  readonly appFileTypes?: readonly string[];
  /**
   * One short sentence added to the errors for an `.app` folder and for a file
   * type `uploadApp` does not take, e.g. that the hub installs only builds for
   * real iPhones.
   */
  readonly appFileHint?: string;
  /**
   * Whether an error from opening a session says the hub no longer has the
   * uploaded app (deleted, or past its retention), when it names neither the
   * app nor its capability. The next boot-device then uploads the file again.
   */
  isAppRefused?(message: string): boolean;
  /**
   * Whether the hub gives each new session a free device, as a cloud does.
   * Defaults to true. Set false for a server that may open a session on a busy
   * device: boot-device then needs `appium:udid` while another session is open.
   */
  readonly allocatesDevices?: boolean;
  /**
   * How long the hub may queue a new session before Argent gives up, in
   * seconds. Defaults to 600. Set it to the hub's own queue limit.
   */
  readonly newSessionTimeoutSeconds?: number;
  /**
   * Seconds without a command after which the hub ends the session, for the
   * capabilities sent. Argent sends a cheap command well inside it while the
   * device is in use.
   */
  idleTimeoutSeconds(capabilities: Capabilities): number;
  /**
   * The hub's own answer for a session it ended, when it is not W3C
   * `invalid session id`. Argent then opens a new session, as for that error.
   */
  isSessionGone?(answer: WebDriverHubError): boolean;
  /**
   * For a cloud without a shared hub: reserves a device and returns the endpoint
   * it opened for it. Called before each new session, after `prepareCapabilities`.
   * `signal` also fires when the tool-server stops; give back what was reserved.
   */
  reserveDevice?(
    hub: WebDriverHub,
    capabilities: Capabilities,
    signal: AbortSignal
  ): Promise<WebDriverReservation>;
  /** Links to the session's page, video and logs, when the hub has them. */
  sessionLinks?(hub: WebDriverHub, sessionId: string): Promise<WebDriverSessionLinks>;
  /** Called before Argent ends a session, e.g. to mark its status. Errors are ignored. */
  beforeRelease?(hub: WebDriverHub, sessionId: string): Promise<void>;
}
