import type {
  NativeDevtoolsApi,
  NativeDevtoolsInitFailedResult,
} from "../../blueprints/native-devtools";
import type { MacosAppKind } from "../../utils/macos-app-kind";

export interface RestartAppParams {
  udid: string;
  bundleId: string;
  /** Android-only: ignored on iOS. */
  activity?: string;
  /**
   * Apple-only: the app's launch arguments. With `url` on a simulator only the
   * launch helper passes them, so they need a custom scheme.
   */
  launchArgs?: string[];
  /** Deep link the app starts with, placeholders resolved. */
  url?: string;
}

export type RestartAppResult =
  | {
      restarted: boolean;
      bundleId: string;
      /** Mac apps: an AppKit app or a Mac Catalyst app, as list-devices names it. */
      kind?: MacosAppKind;
      /** Mac apps: the `.app` the new process was started from. */
      appPath?: string;
      /** Mac apps: the arguments the new process was started with. */
      args?: string[];
      /** Mac apps: argent quit a copy that ran without its library, or the new process showed no window in time. Android: Android stopped waiting before the app drew its first frame (`Status: timeout`). */
      note?: string;
      /** Once network-capture-start started native network capture for the app: whether it followed the app into the new process, or that it is stopped. */
      networkCapture?: string;
    }
  | NativeDevtoolsInitFailedResult;

export interface RestartAppIosServices {
  nativeDevtools: NativeDevtoolsApi;
}
export type RestartAppVegaServices = Record<string, never>;
export type RestartAppHarmonyServices = Record<string, never>;
