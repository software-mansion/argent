/**
 * The secret values argent clients sent with their calls, so a later result
 * can still hide them.
 *
 * A client on this machine looks secrets up itself and sends only the values
 * a call names (see `ClientSecrets`). The tool-server's own sources may not
 * hold them at all, so without this store a network log read in a later call,
 * which names no secret, would show a value an earlier call typed or gave a
 * script. In memory only, for the life of the tool-server: nothing here is
 * logged, written or sent anywhere. Hiding only: a value here never resolves a
 * placeholder, so one project's values cannot reach a call from another.
 */

/** Most values kept; the oldest goes first. */
const MAX_VALUES = 256;

/** Value to the name it was sent under, oldest first. */
const received = new Map<string, string>();
let version = 0;

/** Keep every value of `secrets`, a call's client secrets. */
export function noteReceivedSecrets(secrets: ReadonlyMap<string, string>): void {
  let changed = false;
  for (const [name, value] of secrets) {
    if (value.length === 0) continue;
    // Re-inserted, so a value sent again counts as the newest.
    received.delete(value);
    received.set(value, name);
    if (received.size > MAX_VALUES) received.delete(received.keys().next().value as string);
    changed = true;
  }
  if (changed) version++;
}

/** Monotonic counter bumped whenever the received-secrets set changes. */
export function receivedSecretsVersion(): number {
  return version;
}

/** Every value kept, newest first, with the name it was last sent under. */
export function receivedSecrets(): Array<{ name: string; value: string }> {
  return [...received].reverse().map(([value, name]) => ({ name, value }));
}

/** @internal The values outlive a call on purpose, so tests clear them. */
export function __resetReceivedSecretsForTesting(): void {
  received.clear();
  version++;
}
