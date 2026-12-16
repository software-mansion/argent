import { describe, expect, it, vi } from "vitest";
import type { WebDriverProvider, WebDriverReservation } from "../src/utils/webdriver/provider";
import {
  openWebDriverSession,
  releaseAllWebDriverDevices,
  releaseWebDriverDevice,
  webDriverCommand,
} from "../src/utils/webdriver/sessions";
import type { Capabilities } from "../src/utils/webdriver/wire";

const wire = vi.hoisted(() => ({
  newSession: vi.fn(),
  wireCommand: vi.fn(),
}));

vi.mock("../src/utils/webdriver/wire", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/webdriver/wire")>()),
  newSession: wire.newSession,
  wireCommand: wire.wireCommand,
  hubError: (err: unknown) => (err as { answer?: unknown }).answer ?? null,
}));

const API = { url: "http://cloud.test", headers: {} };

function reservation(
  release: () => Promise<void>,
  ended?: () => Promise<boolean>
): WebDriverReservation {
  return {
    hub: { url: "http://device.test/wd/hub", headers: {} },
    capabilities: { platformName: "Android" },
    release,
    ...(ended ? { ended } : {}),
  };
}

function cloud(reserveDevice: WebDriverProvider["reserveDevice"]): WebDriverProvider {
  return {
    id: "cloud",
    name: "Test cloud",
    setupHint: "Set TEST_CLOUD_KEY.",
    hub: () => API,
    defaultCapabilities: () => ({ platformName: "Android" }),
    prepareCapabilities: (capabilities: Capabilities) => capabilities,
    idleTimeoutSeconds: () => 300,
    reserveDevice,
  };
}

describe("WebDriver commands on a reserved device", () => {
  it("asks the cloud whether the reservation ended only when the hub gave no W3C answer", async () => {
    wire.newSession.mockResolvedValue({ sessionId: "open", capabilities: {} });
    const ended = vi.fn(async () => false);
    const device = await openWebDriverSession({
      provider: cloud(async () => reservation(async () => {}, ended)),
      capabilities: {},
    });
    const answer = (status: number, error: string) => ({
      answer: { status, error, message: error },
    });

    wire.wireCommand.mockRejectedValueOnce(answer(404, "no such element"));
    await expect(webDriverCommand(device, "POST", "/element")).rejects.toBeDefined();
    expect(ended).not.toHaveBeenCalled();

    wire.wireCommand.mockRejectedValueOnce(answer(403, "http 403"));
    await expect(webDriverCommand(device, "POST", "/element")).rejects.toBeDefined();
    expect(ended).toHaveBeenCalledTimes(1);

    await releaseWebDriverDevice(device.id);
  });
});

describe("WebDriver shutdown with reserved devices", () => {
  it("gives back open and still preparing devices without waiting for the hub", async () => {
    wire.newSession.mockResolvedValue({ sessionId: "open", capabilities: {} });
    wire.wireCommand.mockReturnValue(new Promise(() => {}));
    const releaseOpen = vi.fn(async () => {});
    const releasePreparing = vi.fn(async () => {});
    let preparing!: AbortSignal;
    const reserveDevice = vi
      .fn<NonNullable<WebDriverProvider["reserveDevice"]>>()
      .mockResolvedValueOnce(reservation(releaseOpen))
      .mockImplementationOnce(async (_hub, _capabilities, signal) => {
        preparing = signal;
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        await releasePreparing();
        throw new Error("canceled");
      });
    const provider = cloud(reserveDevice);
    await openWebDriverSession({ provider, capabilities: {} });
    const boot = openWebDriverSession({ provider, capabilities: {} });
    await vi.waitFor(() => expect(reserveDevice).toHaveBeenCalledTimes(2));

    const shutdown = releaseAllWebDriverDevices();

    await expect(boot).rejects.toThrow(/stopping/);
    await shutdown;
    expect(preparing.aborted).toBe(true);
    expect(releaseOpen).toHaveBeenCalled();
    expect(releasePreparing).toHaveBeenCalled();
    expect(wire.wireCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      "DELETE",
      expect.anything(),
      undefined,
      expect.anything()
    );
  });
});
