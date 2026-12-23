import type { RemoteAdbCloud } from "./adapter";
import { genymotion } from "./genymotion";

/** Every remote-adb cloud Argent can start devices on. */
export const REMOTE_ADB_CLOUDS: readonly RemoteAdbCloud[] = [genymotion];
