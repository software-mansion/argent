import { expect, it } from "vitest";
import { testMuAiProvider } from "../src/utils/webdriver/providers/testmuai";

it("sends every Appium capability to TestMu AI in LT:Options", () => {
  const request = testMuAiProvider.prepareCapabilities({
    "platformName": "Android",
    "appium:deviceName": "Galaxy S24",
    "appium:app": "lt://APP1016",
    "lt:options": { build: "nightly" },
  });

  expect(request).toEqual({
    "platformName": "Android",
    "LT:Options": {
      isRealMobile: true,
      w3c: true,
      platformName: "Android",
      deviceName: "Galaxy S24",
      app: "lt://APP1016",
      build: "nightly",
    },
  });
});
