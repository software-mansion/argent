import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setConfigValue } from "@argent/configuration-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { browserStackProvider } from "../src/utils/webdriver/providers/browserstack";

describe("BrowserStack capabilities", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "argent-browserstack-"));
    process.env.ARGENT_HOME_DIR = home;
  });

  afterEach(() => {
    delete process.env.ARGENT_HOME_DIR;
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps configured bstack:options keys that boot-device does not set", () => {
    setConfigValue("browserstack.capabilities", {
      "platformName": "Android",
      "bstack:options": { projectName: "Shop", deviceName: "Google Pixel 8" },
    });
    const merged = {
      ...browserStackProvider.defaultCapabilities!(),
      "bstack:options": { deviceName: "Samsung Galaxy S24", idleTimeout: 600 },
    };

    const prepared = browserStackProvider.prepareCapabilities(merged);

    expect(prepared["bstack:options"]).toEqual({
      projectName: "Shop",
      deviceName: "Samsung Galaxy S24",
      idleTimeout: 600,
    });
    expect(browserStackProvider.idleTimeoutSeconds(prepared)).toBe(300);
  });
});
