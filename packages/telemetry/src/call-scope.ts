import { AsyncLocalStorage } from "node:async_hooks";

// Marks the work of one call whose caller opted out of telemetry. Async work
// the call starts inherits the mark, so a sub-tool call records nothing either.
const optedOutCall = new AsyncLocalStorage<true>();

/**
 * Runs `fn` with telemetry off for everything it does, the async work it
 * starts included, whatever this process's own consent says.
 */
export function runWithoutTelemetry<T>(fn: () => T): T {
  return optedOutCall.run(true, fn);
}

/** True inside {@link runWithoutTelemetry}. */
export function isTelemetrySuppressed(): boolean {
  return optedOutCall.getStore() === true;
}
