/**
 * Vega screen inspection over `adb`: forward a host port to the on-device
 * automation toolkit's JSON-RPC port and POST `getPageSource`.
 *
 * The toolkit attaches at app launch; the launch and restart paths in
 * `vega-apps.ts` enable it.
 */
import { request } from "node:http";
import { withKeyedLock } from "./keyed-lock";
import { vegaForward } from "./vega-bridge";
import { resolveVegaTarget } from "./vega-target";

const TOOLKIT_DEVICE_PORT = 8383;

// Keyed by adb serial. Overlapping `getPageSource` requests fail ("socket hang
// up") and can wedge the toolkit until the VVD reboots; a timed-out wait tool
// leaves its read running into the next describe.
const pageSourceLocks = new Map<string, Promise<unknown>>();

// One forward per serial for the life of the tool-server: `describe` and the wait
// tools poll, and a forward plus a remove per call would triple their round trips.
// The client picks the host port, so two devices never share one. A forward dies
// with its transport; the next refused connection re-creates it.
const forwardedPorts = new Map<string, number>();

/**
 * Raw page-source XML from the on-device automation toolkit; describe parses it
 * and handles the empty/unavailable case. Throws if the device can't be resolved,
 * the forward fails, or the toolkit errors / is unreachable.
 */
export async function fetchVegaPageSource(udid: string, timeoutMs = 15_000): Promise<string> {
  const { serial } = await resolveVegaTarget(udid);
  return withKeyedLock(pageSourceLocks, serial, () => fetchPageSource(serial, timeoutMs));
}

async function hostPortFor(serial: string): Promise<number> {
  const known = forwardedPorts.get(serial);
  if (known !== undefined) return known;
  const port = await vegaForward(serial, TOOLKIT_DEVICE_PORT, { timeoutMs: 10_000 });
  forwardedPorts.set(serial, port);
  return port;
}

// A connect error means the cached port no longer leads to the device: the forward
// is gone (the device reconnected, the adb server restarted). A reset or a timeout
// comes from the toolkit itself, so the forward stays.
const CONNECT_ERRORS = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "EHOSTUNREACH"]);
function isConnectError(err: unknown): boolean {
  return CONNECT_ERRORS.has((err as NodeJS.ErrnoException | undefined)?.code ?? "");
}

async function fetchPageSource(serial: string, timeoutMs: number): Promise<string> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getPageSource", params: {} });
  let respText: string;
  try {
    respText = await postJson("127.0.0.1", await hostPortFor(serial), "/jsonrpc", body, timeoutMs);
  } catch (err) {
    if (!isConnectError(err)) throw err;
    forwardedPorts.delete(serial);
    respText = await postJson("127.0.0.1", await hostPortFor(serial), "/jsonrpc", body, timeoutMs);
  }
  let parsed: { result?: unknown; error?: unknown };
  try {
    parsed = JSON.parse(respText) as { result?: unknown; error?: unknown };
  } catch (e) {
    throw new Error(`bad toolkit JSON: ${e instanceof Error ? e.message : String(e)}`, {
      cause: e,
    });
  }
  if (parsed.error !== undefined) {
    throw new Error(`toolkit error: ${JSON.stringify(parsed.error)}`);
  }
  const result = parsed.result;
  // getPageSource returns the XML as a JSON string; tolerate a structured value.
  return typeof result === "string" ? result : JSON.stringify(result ?? "");
}

/** Test-only: forget the cached forwards. */
export function __resetVegaForwardsForTests(): void {
  forwardedPorts.clear();
}

function postJson(
  host: string,
  port: number,
  path: string,
  body: string,
  timeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk) => (data += chunk));
        // A body cut off mid-way ends here, never in "end".
        res.on("error", reject);
        res.on("end", () => {
          // Reject non-2xx: an error body handed downstream would either parse as
          // a real tree or be misreported as an empty screen.
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`toolkit HTTP ${status}: ${data.slice(0, 200)}`));
            return;
          }
          resolve(data);
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () =>
      req.destroy(new Error(`toolkit request timed out after ${timeoutMs}ms`))
    );
    req.write(body);
    req.end();
  });
}
