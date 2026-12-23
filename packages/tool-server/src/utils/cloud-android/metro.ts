import { adbReverse, adbShell, shellQuote } from "../adb";
import { EMULATOR_HOST_ALIAS } from "../android-global-proxy";
import { cloudAndroidLeaseId } from "./leases";

/**
 * Metro on the user's computer, for a debug React Native app on an Argent
 * Cloud Android emulator.
 *
 * On an emulator React Native asks for its bundle at `10.0.2.2`, the computer
 * the emulator runs on. For a hosted emulator that is the cloud host, where no
 * Metro listens. So each Metro port gets two hops:
 *
 * - `adb reverse` carries the emulator's own `localhost:<port>` to the user's
 *   computer, over the adb connection of the lease.
 * - A redirect inside the emulator sends `10.0.2.2:<port>` to that
 *   `localhost:<port>`. It needs root, which the hosted images give the shell.
 *
 * React Native's `metro.host` property would replace the second hop, but an app
 * reads it once per process, and code that names `10.0.2.2` itself ignores it.
 */

const TIMEOUT_MS = 10_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", EMULATOR_HOST_ALIAS]);

function localPort(host: string, port: string): number | undefined {
  const value = Number(port);
  return LOCAL_HOSTS.has(host) && value > 0 && value <= 65_535 ? value : undefined;
}

/**
 * The port in the output of {@linkcode appMetroPort}'s command: the server set
 * in the app's developer settings, which React Native prefers, then the port
 * the app was built with.
 */
export function parseAppMetroPort(out: string): number | undefined {
  const setting = /name="debug_http_host">([^<:]+)(?::(\d+))?</.exec(out);
  // A server on another host is the user's choice, and no tunnel leads there.
  if (setting) return localPort(setting[1]!, setting[2] ?? "");
  const built = /^\d+$/m.exec(out);
  return built ? localPort("localhost", built[0]) : undefined;
}

/** The Metro port `bundleId` asks for, or undefined when it is not a debug React Native app. */
async function appMetroPort(serial: string, bundleId: string): Promise<number | undefined> {
  const pkg = shellQuote(bundleId);
  const prefs = shellQuote(`shared_prefs/${bundleId}_preferences.xml`);
  const resource = shellQuote(`${bundleId}:integer/react_native_dev_server_port`);
  // `run-as` works only for a debuggable app.
  const out = await adbShell(
    serial,
    `if run-as ${pkg} true; then run-as ${pkg} grep debug_http_host ${prefs}; cmd overlay lookup ${pkg} ${resource}; fi 2>/dev/null; true`,
    { timeoutMs: TIMEOUT_MS }
  );
  return parseAppMetroPort(out);
}

/** The Metro port in a link that opens a project in an Expo development build or Expo Go. */
export function expoLinkMetroPort(link: string): number | undefined {
  try {
    const url = new URL(link);
    const server =
      url.hostname === "expo-development-client"
        ? new URL(url.searchParams.get("url") ?? "")
        : url.protocol === "exp:"
          ? url
          : null;
    return server ? localPort(server.hostname, server.port) : undefined;
  } catch {
    return undefined;
  }
}

/** Lets apps on `serial` reach `port` of the user's computer. A no-op on any other device. */
export async function connectCloudAndroidToMetro(serial: string, port: number): Promise<void> {
  if (!cloudAndroidLeaseId(serial)) return;
  try {
    // Asserted each time, since a dropped adb connection takes its reverses along.
    await adbReverse(serial, port, port, { timeoutMs: TIMEOUT_MS, noRebind: true });
  } catch (err) {
    // The port already has a reverse: Argent's, or one the user pointed elsewhere.
    if (!/cannot rebind/i.test(err instanceof Error ? err.message : String(err))) throw err;
  }
  const rule = `OUTPUT -d ${EMULATOR_HOST_ALIAS} -p tcp --dport ${port} -j DNAT --to-destination 127.0.0.1:${port}`;
  await adbShell(
    serial,
    `su 0 iptables -w 5 -t nat -C ${rule} 2>/dev/null || su 0 iptables -w 5 -t nat -A ${rule}`,
    { timeoutMs: TIMEOUT_MS }
  );
}

/**
 * Before an app starts on a hosted emulator: connects it to the Metro ports it
 * and `url` ask for. Returns a note for the launch result when that failed. A
 * launch never fails because of it.
 */
export async function prepareCloudAndroidMetro(
  serial: string,
  app: { bundleId?: string; url?: string }
): Promise<string | undefined> {
  if (!cloudAndroidLeaseId(serial)) return undefined;
  try {
    const ports = new Set([
      app.url === undefined ? undefined : expoLinkMetroPort(app.url),
      app.bundleId === undefined ? undefined : await appMetroPort(serial, app.bundleId),
    ]);
    for (const port of ports) {
      if (port !== undefined) await connectCloudAndroidToMetro(serial, port);
    }
    return undefined;
  } catch (err) {
    return (
      "Argent could not connect this hosted emulator to Metro on this computer, so a debug " +
      `React Native app may not load its bundle: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Joins the notes of one launch into the result's `note`. */
export function launchNote(...notes: Array<string | undefined>): { note?: string } {
  const note = notes.filter(Boolean).join(" ");
  return note ? { note } : {};
}
