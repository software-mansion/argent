import { describe, expect, it, vi } from "vitest";
import type { WebDriverProvider, WebDriverReservation } from "../src/utils/webdriver/provider";
import { openWebDriverSession, releaseAllWebDriverDevices } from "../src/utils/webdriver/sessions";
import type { Capabilities } from "../src/utils/webdriver/wire";

const wire = vi.hoisted(() => ({
  newSession: vi.fn(),
  wireCommand: vi.fn(),
}));

vi.mock("../src/utils/webdriver/wire", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/webdriver/wire")>()),
  newSession: wire.newSession,
  wireCommand: wire.wireCommand,
}));

const API = { url: "http://cloud.test", headers: {} };

function reservation(release: () => Promise<void>): WebDriverReservation {
  return {
    hub: { url: "http://device.test/wd/hub", headers: {} },
    capabilities: { platformName: "Android" },
    release,
  };
}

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
    const provider: WebDriverProvider = {
      id: "cloud",
      name: "Test cloud",
      setupHint: "Set TEST_CLOUD_KEY.",
      hub: () => API,
      defaultCapabilities: () => ({ platformName: "Android" }),
      prepareCapabilities: (capabilities: Capabilities) => capabilities,
      idleTimeoutSeconds: () => 300,
      reserveDevice,
    };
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
