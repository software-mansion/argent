import { basename } from "node:path";
import { getTestMuAiCapabilities } from "@argent/configuration-core";
import type { WebDriverProvider } from "../provider";
import { uploadMultipart } from "../upload-body";
import { basicAuth, type Capabilities } from "../wire";

const HUB_URL = "https://mobile-hub.lambdatest.com/wd/hub";
const UPLOAD_URL = "https://manual-api.lambdatest.com/app/upload/realDevice";
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

function uploadedAppUrl(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { app_url?: string }).app_url;
  } catch {
    return undefined;
  }
}

/** The TestMu AI (formerly LambdaTest) real device cloud. */
export const testMuAiProvider: WebDriverProvider = {
  id: "testmuai",
  name: "TestMu AI",
  setupHint: "Set LT_USERNAME and LT_ACCESS_KEY in the environment of the tool-server.",
  hub() {
    const user = process.env.LT_USERNAME?.trim();
    const key = process.env.LT_ACCESS_KEY?.trim();
    if (!user || !key) return null;
    return { url: HUB_URL, headers: { Authorization: basicAuth(user, key) } };
  },
  defaultCapabilities: () => getTestMuAiCapabilities() ?? {},
  /** TestMu AI reads the Appium capabilities only inside `LT:Options`, without their prefix. */
  prepareCapabilities(capabilities) {
    const options: Capabilities = {
      isRealMobile: true,
      w3c: true,
      platformName: capabilities.platformName,
    };
    const rest: Capabilities = {};
    for (const [key, value] of Object.entries(capabilities)) {
      if (key.startsWith("appium:")) options[key.slice("appium:".length)] = value;
      else if (key.toLowerCase() === "lt:options") Object.assign(options, value);
      else rest[key] = value;
    }
    return { ...rest, "LT:Options": options };
  },
  appFileTypes: [".apk", ".aab", ".ipa"],
  appFileHint: "For an iPhone, pass an `.ipa` built for real devices.",
  async uploadApp(hub, localPath, signal) {
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    const { status, text } = await uploadMultipart(
      UPLOAD_URL,
      localPath,
      { fileField: "appFile", fields: { name: basename(localPath) } },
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
  /** TestMu AI queues a session for up to 15 minutes, then sets the device up. */
  newSessionTimeoutSeconds: 20 * 60,
  idleTimeoutSeconds: () => 60,
};
