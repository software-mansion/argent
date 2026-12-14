import { describe, expect, it } from "vitest";
import { testMuAiProvider } from "../src/utils/webdriver/providers/testmuai";

describe("TestMu AI capabilities", () => {
  it("sends the uploaded app and the device options in LT:Options", () => {
    const request = testMuAiProvider.prepareCapabilities({
      "platformName": "Android",
      "appium:app": "lt://APP1016",
      "lt:options": { deviceName: "Galaxy S24", idleTimeout: 300 },
    });

    expect(request).toEqual({
      "platformName": "Android",
      "LT:Options": {
        isRealMobile: true,
        w3c: true,
        platformName: "Android",
        deviceName: "Galaxy S24",
        idleTimeout: 300,
        app: "lt://APP1016",
      },
    });
    expect(testMuAiProvider.idleTimeoutSeconds(request)).toBe(300);
  });
});
