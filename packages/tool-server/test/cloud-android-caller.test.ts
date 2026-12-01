import { expect, it, vi } from "vitest";
import { adbArgv, parseAdbDevices } from "../src/utils/adb";
import {
  withCloudAndroidCaller,
  registerCloudAndroidSerial,
  unregisterCloudAndroidSerial,
} from "../src/utils/cloud-android/config";

it("filters a leased adb device by caller even if the server inherited its owner's key", async () => {
  const baseUrl = "https://example.test",
    apiKey = "invited",
    serial = "127.0.0.1:10001";
  vi.stubEnv("ARGENT_CLOUD_API_KEY", apiKey);
  vi.stubEnv("ARGENT_CLOUD_URL", baseUrl);
  const header = (key: string) => Buffer.from(JSON.stringify([baseUrl, key])).toString("base64url");
  registerCloudAndroidSerial(serial, { baseUrl, apiKey });
  try {
    await Promise.all(
      [header(apiKey), undefined, header("another"), "malformed"].map(async (caller, i) =>
        withCloudAndroidCaller(caller, async () => {
          await Promise.resolve();
          const rows = parseAdbDevices("List of devices attached\n" + serial + "\tdevice\n");
          if (i === 0) {
            expect(rows).toHaveLength(1);
            expect(adbArgv(["-s", serial, "shell"])).toContain(serial);
          } else {
            expect(rows).toHaveLength(0);
            expect(() => adbArgv(["-s", serial, "shell"])).toThrow("Device not found");
          }
        })
      )
    );
  } finally {
    unregisterCloudAndroidSerial(serial);
    vi.unstubAllEnvs();
  }
});
