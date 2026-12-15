import { beforeEach, describe, expect, it, vi } from "vitest";
import { PNG } from "pngjs";
import type { ActionEnv } from "../src/tools/flows/flow-actions";
import { capturePixelsWithin } from "../src/tools/flows/flow-pixels";
import { resolveDevice } from "../src/utils/device-info";
import { webDriverPressButton, webDriverType } from "../src/utils/webdriver/actions";
import type { WebDriverDevice } from "../src/utils/webdriver/sessions";

const command = vi.hoisted(() => vi.fn());

vi.mock("../src/utils/webdriver/sessions", () => ({
  webDriverCommand: command,
  requireWebDriverDevice: (id: string) => ({ id, os: "ios" }),
}));

const IOS = { id: "webdriver-appium-abc123", os: "ios" } as WebDriverDevice;

function screenshotBase64(): string {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(200);
  return PNG.sync.write(png).toString("base64");
}

beforeEach(() => command.mockReset());

describe("WebDriver idle capture", () => {
  it("captures through the hub, never the simulator-server", async () => {
    command.mockResolvedValue(screenshotBase64());
    const resolveService = vi.fn();
    const env = {
      device: resolveDevice(IOS.id),
      registry: { resolveService },
    } as unknown as ActionEnv;

    const frame = await capturePixelsWithin(env, Date.now() + 30_000, true);

    expect(frame).toMatchObject({ width: 2, height: 2 });
    expect(command).toHaveBeenCalledWith(
      expect.objectContaining({ id: IOS.id }),
      "GET",
      "/screenshot"
    );
    expect(resolveService).not.toHaveBeenCalled();
  });
});

describe("WebDriver iOS home button", () => {
  it("brings SpringBoard forward: XCUITest's home press does nothing on iOS 27.1", async () => {
    await webDriverPressButton(IOS, "home");

    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith(IOS, "POST", "/execute/sync", {
      body: { script: "mobile: activateApp", args: [{ bundleId: "com.apple.springboard" }] },
    });
  });
});

describe("WebDriver Android typing", () => {
  it("types at the cursor: UiAutomator2's element value command replaces the field", async () => {
    const android = { id: "webdriver-appium-def456", os: "android" } as WebDriverDevice;

    await webDriverType(android, "zażółć");

    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith(android, "POST", "/execute/sync", {
      body: { script: "mobile: type", args: [{ text: "zażółć" }] },
    });
  });
});
