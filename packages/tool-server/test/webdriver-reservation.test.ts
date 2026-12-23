import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebDriverProvider, WebDriverReservation } from "../src/utils/webdriver/provider";
import {
  listWebDriverDevices,
  openWebDriverSession,
  releaseAllWebDriverDevices,
  releaseWebDriverDevice,
  webDriverCommand,
} from "../src/utils/webdriver/sessions";

const wire = vi.hoisted(() => ({
  newSession: vi.fn(),
  wireCommand: vi.fn(),
}));

vi.mock("../src/utils/webdriver/wire", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/webdriver/wire")>()),
  newSession: wire.newSession,
  wireCommand: wire.wireCommand,
}));

const DEVICE_HUB = { url: "http://device.test/wd/hub", headers: {} };

function reservation(overrides: Partial<WebDriverReservation> = {}) {
  return {
    ready: async () => DEVICE_HUB,
    ended: async () => false,
    release: vi.fn(async () => {}),
    ...overrides,
  };
}

function cloud(reserved: WebDriverReservation): WebDriverProvider {
  return {
    id: "cloud",
    name: "Test cloud",
    setupHint: "Set TEST_CLOUD_KEY.",
    hub: () => ({ url: "project", headers: {} }),
    defaultCapabilities: () => ({ platformName: "Android" }),
    prepareCapabilities: (capabilities) => capabilities,
    idleTimeoutSeconds: () => 300,
    reserveDevice: async () => reserved,
  };
}

function open(reserved: WebDriverReservation, signal?: AbortSignal) {
  return openWebDriverSession({ provider: cloud(reserved), capabilities: {}, signal });
}

beforeEach(() => {
  wire.newSession.mockReset().mockResolvedValue({ sessionId: "open", capabilities: {} });
  wire.wireCommand.mockReset().mockResolvedValue(null);
});

describe("A failed command on a reserved device", () => {
  it("forgets the device only when the cloud ended the reservation", async () => {
    const ended = vi.fn(async () => false);
    const device = await open(reservation({ ended }));
    wire.wireCommand.mockRejectedValue(new Error("Forbidden"));

    await expect(webDriverCommand(device, "GET", "/source")).rejects.toThrow("Forbidden");
    expect(listWebDriverDevices()).toEqual([device]);

    ended.mockResolvedValue(true);
    await expect(webDriverCommand(device, "GET", "/source")).rejects.toThrow(
      /No WebDriver session is open/
    );
    expect(listWebDriverDevices()).toEqual([]);
  });
});

describe("Giving a reserved device back", () => {
  it("on release-device", async () => {
    const reserved = reservation();
    const device = await open(reserved);

    await releaseWebDriverDevice(device.id);

    expect(reserved.release).toHaveBeenCalledTimes(1);
  });

  it("when the session does not open", async () => {
    const reserved = reservation();
    wire.newSession.mockRejectedValue(new Error("no automation server"));

    await expect(open(reserved)).rejects.toThrow("no automation server");

    expect(reserved.release).toHaveBeenCalledTimes(1);
  });

  it("when the call is canceled while the session opens, without waiting for the hub", async () => {
    const reserved = reservation();
    const controller = new AbortController();
    wire.newSession.mockReturnValue(new Promise(() => {}));
    const boot = open(reserved, controller.signal);
    await vi.waitFor(() => expect(wire.newSession).toHaveBeenCalled());

    controller.abort(new Error("canceled"));

    await expect(boot).rejects.toThrow("canceled");
    expect(reserved.release).toHaveBeenCalledTimes(1);
  });

  it("when the tool-server stops, open or still preparing", async () => {
    const opened = reservation();
    await open(opened);
    const ready = vi.fn<WebDriverReservation["ready"]>(
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason as Error))
        )
    );
    const preparing = reservation({ ready });
    const boot = open(preparing);
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());

    const shutdown = releaseAllWebDriverDevices();

    await expect(boot).rejects.toThrow(/stopping/);
    await shutdown;
    expect(opened.release).toHaveBeenCalledTimes(1);
    expect(preparing.release).toHaveBeenCalledTimes(1);
  });
});
