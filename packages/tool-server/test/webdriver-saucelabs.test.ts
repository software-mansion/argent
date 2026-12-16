import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sauceLabsProvider } from "../src/utils/webdriver/providers/saucelabs";

describe("Sauce Labs provider", () => {
  beforeEach(() => {
    vi.stubEnv("ARGENT_HOME_DIR", mkdtempSync(join(tmpdir(), "argent-sauce-")));
    vi.stubEnv("SAUCE_USERNAME", "user");
    vi.stubEnv("SAUCE_ACCESS_KEY", "key");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("asks for the longest session on emulators and simulators only", () => {
    const options = (deviceName: string, sauce: Record<string, unknown> = {}) =>
      sauceLabsProvider.prepareCapabilities({
        "appium:deviceName": deviceName,
        "sauce:options": sauce,
      })["sauce:options"];

    expect(options("Android GoogleAPI Emulator")).toMatchObject({ maxDuration: 10_800 });
    expect(options("iPhone 15 Simulator")).toMatchObject({ maxDuration: 10_800 });
    expect(options("Google Pixel.*")).not.toHaveProperty("maxDuration");
    expect(options("Android GoogleAPI Emulator", { maxDuration: 600 })).toMatchObject({
      maxDuration: 600,
    });
  });

  it("refuses a stored region that names no data center", () => {
    writeFileSync(
      join(process.env.ARGENT_HOME_DIR!, "config.json"),
      JSON.stringify({ sauceLabs: { region: "eu" } })
    );
    expect(() => sauceLabsProvider.hub()).toThrow(/sauceLabs.region "eu".*eu-central-1/);
  });
});
