import { basename } from "node:path";
import { getSauceLabsCapabilities, getSauceLabsRegion } from "@argent/configuration-core";
import type { WebDriverProvider } from "../provider";
import { uploadMultipart } from "../upload-body";
import { basicAuth, type WebDriverHub } from "../wire";

const UPLOAD_TIMEOUT_MS = 30 * 60_000;

function uploadedFileId(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { item?: { id?: string } }).item?.id;
  } catch {
    return undefined;
  }
}

/** The host of another Sauce Labs service in the hub's data center. */
function serviceHost(hub: WebDriverHub, service: string): string {
  return new URL(hub.url).host.replace("ondemand", service);
}

/** Sauce Labs: real devices, Android emulators and iOS simulators. */
export const sauceLabsProvider: WebDriverProvider = {
  id: "saucelabs",
  name: "Sauce Labs",
  setupHint:
    "Set SAUCE_USERNAME and SAUCE_ACCESS_KEY in the environment of the tool-server, and the " +
    "data center with `argent config set sauceLabs.region <region>` when it is not us-west-1.",
  hub() {
    const user = process.env.SAUCE_USERNAME?.trim();
    const key = process.env.SAUCE_ACCESS_KEY?.trim();
    if (!user || !key) return null;
    return {
      url: `https://ondemand.${getSauceLabsRegion()}.saucelabs.com/wd/hub`,
      headers: { Authorization: basicAuth(user, key) },
    };
  },
  defaultCapabilities: () => getSauceLabsCapabilities() ?? {},
  prepareCapabilities: (capabilities) => capabilities,
  appFileTypes: [".apk", ".aab", ".ipa", ".zip"],
  appFileHint:
    "For an iPhone, pass an `.ipa` built for real devices. For an iOS simulator, pass a `.zip` " +
    "of the simulator `.app`.",
  async uploadApp(hub, localPath, signal) {
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    const { status, text } = await uploadMultipart(
      `https://${serviceHost(hub, "api")}/v1/storage/upload`,
      localPath,
      { fileField: "payload", fields: { name: basename(localPath) } },
      {
        method: "POST",
        headers: hub.headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }
    );
    const id = uploadedFileId(text);
    if (!id) throw new Error(`HTTP ${status}: ${text.slice(0, 300)}`);
    return `storage:${id}`;
  },
  /** Sauce Labs waits up to 30 minutes for a real device (`sessionCreationTimeout`), then sets it up. */
  newSessionTimeoutSeconds: 35 * 60,
  idleTimeoutSeconds: () => 60,
  async sessionLinks(hub, sessionId) {
    const app = serviceHost(hub, "app").replace("us-west-1.", "");
    return { dashboard: `https://${app}/tests/${sessionId}` };
  },
};
