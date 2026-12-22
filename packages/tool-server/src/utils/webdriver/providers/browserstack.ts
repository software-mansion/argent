import { getBrowserStackCapabilities } from "@argent/configuration-core";
import type { WebDriverProvider } from "../provider";
import { uploadMultipart } from "../upload-body";
import { basicAuth } from "../wire";

const HUB_URL = "https://hub-cloud.browserstack.com/wd/hub";
const API_URL = "https://api-cloud.browserstack.com/app-automate";
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const LINKS_TIMEOUT_MS = 15_000;

function uploadedAppUrl(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { app_url?: string }).app_url;
  } catch {
    return undefined;
  }
}

/** BrowserStack App Automate: real Android phones and iPhones. */
export const browserStackProvider: WebDriverProvider = {
  id: "browserstack",
  name: "BrowserStack App Automate",
  setupHint:
    "Set BROWSERSTACK_USERNAME and BROWSERSTACK_ACCESS_KEY in the environment of the tool-server.",
  hub() {
    const user = process.env.BROWSERSTACK_USERNAME?.trim();
    const key = process.env.BROWSERSTACK_ACCESS_KEY?.trim();
    if (!user || !key) return null;
    return { url: HUB_URL, headers: { Authorization: basicAuth(user, key) } };
  },
  defaultCapabilities: () => getBrowserStackCapabilities() ?? {},
  prepareCapabilities: (capabilities) => capabilities,
  appFileTypes: [".apk", ".aab", ".xapk", ".ipa"],
  appFileHint: "For an iPhone, pass an `.ipa` built for real devices.",
  async uploadApp(hub, localPath, signal) {
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    const { status, text } = await uploadMultipart(
      `${API_URL}/upload`,
      localPath,
      { fileField: "file" },
      {
        method: "POST",
        headers: hub.headers,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }
    );
    const appUrl = uploadedAppUrl(text);
    if (!appUrl) throw new Error(`HTTP ${status}: ${text.slice(0, 300)}`);
    return appUrl;
  },
  /** BrowserStack queues a session for up to 15 minutes, then sets the device up. */
  newSessionTimeoutSeconds: 20 * 60,
  idleTimeoutSeconds: () => 90,
  isSessionGone: ({ message }) => message.includes("Session not started or terminated"),
  async sessionLinks(hub, sessionId) {
    const response = await fetch(`${API_URL}/sessions/${sessionId}.json`, {
      headers: hub.headers,
      signal: AbortSignal.timeout(LINKS_TIMEOUT_MS),
    });
    const { automation_session: session } = (await response.json()) as {
      automation_session?: { browser_url?: string };
    };
    return { dashboard: session?.browser_url };
  },
};
