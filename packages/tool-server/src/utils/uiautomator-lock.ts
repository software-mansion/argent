import { withKeyedLock } from "./keyed-lock";

// Keyed by adb serial. Overlapping `uiautomator dump`s on one device get one of
// them `Killed`, and a timed-out wait tool leaves its dump running.
const uiautomatorDumpLocks = new Map<string, Promise<unknown>>();

export function withUiautomatorLock<T>(serial: string, fn: () => Promise<T>): Promise<T> {
  return withKeyedLock(uiautomatorDumpLocks, serial, fn);
}

/**
 * The remedy for a dump the system killed, or undefined when `output` is not
 * one. `uiautomator` can't register its UiAutomation connection while another
 * client holds one, and the system kills it.
 */
export function uiautomatorKilledMessage(output: string): string | undefined {
  if (!/\bKilled\b/.test(output)) return undefined;
  return (
    `uiautomator could not capture the screen: ${output}. Another UiAutomation client ` +
    `(Argent's devtools helper, or a test runner such as Espresso or Appium) holds ` +
    `the accessibility connection. Call the tool again; if a test runner is running, ` +
    `wait for it to finish first. Use \`screenshot\` to see the screen meanwhile.`
  );
}
