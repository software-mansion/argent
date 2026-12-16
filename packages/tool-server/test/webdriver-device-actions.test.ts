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

vi.mock("../src/utils/webdriver/wire", () => ({
  hubError: (err: unknown) => (err as { answer?: unknown }).answer ?? null,
}));

const IOS = { id: "webdriver-appium-abc123", os: "ios" } as WebDriverDevice;

function screenshotBase64(): string {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(200);
  return PNG.sync.write(png).toString("base64");
}

beforeEach(() => {
  command.mockReset();
});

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
  const android = { id: "webdriver-appium-def456", os: "android" } as WebDriverDevice;
  const FIELD = { "element-6066-11e4-a52e-4f735466cecf": "field-1" };

  function hub(answers: Record<string, () => unknown>) {
    command.mockImplementation(async (_device, _method, path: string, options) => {
      const key = options?.body?.script ?? path;
      const answer = answers[key];
      if (!answer) throw new Error(`unexpected ${key}`);
      return answer();
    });
  }

  it("types at the cursor: UiAutomator2's element value command replaces the field", async () => {
    hub({ "/element": () => FIELD, "mobile: type": () => null });

    await webDriverType(android, "zażółć");

    expect(command).toHaveBeenCalledWith(android, "POST", "/execute/sync", {
      body: { script: "mobile: type", args: [{ text: "zażółć" }] },
    });
  });

  it("refuses to type when no field has focus: mobile: type would type nowhere", async () => {
    hub({
      "/element": () => {
        throw new Error("no such element");
      },
      "mobile: type": () => null,
    });

    await expect(webDriverType(android, "lost")).rejects.toThrow(/No text field has focus/);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("types through the focused element on a driver without mobile: type, and says it replaced the text", async () => {
    hub({
      "/element": () => FIELD,
      "mobile: type": () => {
        throw Object.assign(new Error("Unknown mobile command"), {
          answer: { status: 404, error: "unknown command", message: "Unknown mobile command" },
        });
      },
      "/element/field-1/value": () => null,
    });

    expect(await webDriverType(android, "hi")).toMatch(/replaced the field's content/);
    expect(command).toHaveBeenLastCalledWith(android, "POST", "/element/field-1/value", {
      body: { text: "hi", value: ["h", "i"] },
    });
  });
});
