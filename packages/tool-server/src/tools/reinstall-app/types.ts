export interface ReinstallAppParams {
  udid: string;
  bundleId: string;
  appPath: string;
}

export interface ReinstallAppResult {
  reinstalled: boolean;
  bundleId: string;
  /** Android: the app was installed, but the device runs its native code through translation. */
  warning?: string;
}

export type ReinstallAppServices = Record<string, never>;
