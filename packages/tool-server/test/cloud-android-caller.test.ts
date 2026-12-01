import supertest from "supertest";
import { CLOUD_ANDROID_CALLER_HEADER, LINKED_CALL_HEADER, type Registry } from "@argent/registry";
import { createHttpApp } from "../src/http";
import { expect, it, vi } from "vitest";
import { adbArgv, parseAdbDevices } from "../src/utils/adb";
import {
  cloudAndroidConfig,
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

it("never inherits another client's invitation over HTTP, including a loopback link", async () => {
  const baseUrl = "https://example.test";
  vi.stubEnv("ARGENT_CLOUD_API_KEY", "inherited");
  vi.stubEnv("ARGENT_CLOUD_URL", baseUrl);
  const registry = {
    getTool: () => ({ id: "who", inputSchema: { type: "object", properties: {} } }),
    getSnapshot: () => ({ services: new Map(), namespaces: [], tools: ["who"] }),
    invokeTool: async () => ({ configured: cloudAndroidConfig() !== null }),
  } as unknown as Registry;
  const app = createHttpApp(registry);
  const http = supertest(app.app);
  const caller = Buffer.from(JSON.stringify([baseUrl, "local"])).toString("base64url");
  try {
    const local = http.post("/tools/who").set(CLOUD_ANDROID_CALLER_HEADER, caller);
    const anonymous = http.post("/tools/who");
    const linked = http
      .post("/tools/who")
      .set(CLOUD_ANDROID_CALLER_HEADER, caller)
      .set(LINKED_CALL_HEADER, "1");
    const responses = await Promise.all(
      [local, anonymous, linked].map((request) => request.send({}).expect(200))
    );
    expect(responses.map((r) => r.body.data)).toEqual([
      { configured: true },
      { configured: false },
      { configured: false },
    ]);
  } finally {
    app.dispose();
    vi.unstubAllEnvs();
  }
});
