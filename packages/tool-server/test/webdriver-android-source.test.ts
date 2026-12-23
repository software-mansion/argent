import { expect, it, vi } from "vitest";
import { webDriverAndroidSource } from "../src/tools/describe/platforms/webdriver";
import type { WebDriverDevice } from "../src/utils/webdriver/sessions";

vi.mock("../src/utils/webdriver/sessions", () => ({
  webDriverCommand: async (_device: unknown, _method: string, path: string) =>
    path === "/source"
      ? '<hierarchy rotation="0" width="720" height="1462"></hierarchy>'
      : { x: 0, y: 0, width: 720, height: 1608 },
}));

it("scales frames by the window that taps use, not by a hierarchy without the system bars", async () => {
  const device = { id: "webdriver-appium-abc123", os: "android" } as WebDriverDevice;

  expect(await webDriverAndroidSource(device)).toMatchObject({ width: 720, height: 1608 });
});
