import type {
  NativeDevtoolsApi,
  NativeDevtoolsInitFailedResult,
} from "../../blueprints/native-devtools";
import type { MacosAppKind } from "../../utils/macos-app-kind";

export interface LaunchAppParams {
  udid: string;
  bundleId: string;
  /** Android-only. */
  activity?: string;
  /**
   * Apple-only: the app's launch arguments. With `url` on a simulator only the
   * launch helper passes them, so they need a custom scheme.
   */
  launchArgs?: string[];
  /** Deep link to open in the app, placeholders resolved. */
  url?: string;
}

export type LaunchAppResult =
  | {
      launched: boolean;
      bundleId: string;
      /** Mac apps: an AppKit app or a Mac Catalyst app, as list-devices names it. */
      kind?: MacosAppKind;
      /** Mac apps: the `.app` that runs. */
      appPath?: string;
      /** Mac apps: the arguments the app runs with. */
      args?: string[];
      note?: string;
      /** Once network-capture-start started native network capture for the app: whether it followed the app into this process, or that it is stopped. */
      networkCapture?: string;
    }
  | NativeDevtoolsInitFailedResult;

export interface LaunchAppIosServices {
  nativeDevtools: NativeDevtoolsApi;
}
export type LaunchAppVegaServices = Record<string, never>;
export type LaunchAppHarmonyServices = Record<string, never>;
