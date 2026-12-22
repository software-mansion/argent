import { adbShell } from "./adb";

export interface AndroidWindowFrames {
  splash: boolean;
  /** Where the window manager laid out the visible windows, animations left out. */
  frames: ReadonlySet<string>;
}

// Filtered on the phone: a Samsung sends 370 KB otherwise, which takes a second.
const PROBE = "dumpsys window visible | grep -E 'Splash Screen | frame='; true";

export async function readAndroidWindowFrames(
  serial: string
): Promise<AndroidWindowFrames | undefined> {
  try {
    const out = await adbShell(serial, PROBE, { timeoutMs: 2000 });
    return {
      splash: out.includes("Splash Screen "),
      frames: new Set([...out.matchAll(/ frame=(\[[-\d,]+\]\[[-\d,]+\])/g)].map((m) => m[1]!)),
    };
  } catch {
    return undefined;
  }
}
