import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebDriverProvider } from "../src/utils/webdriver/provider";
import {
  listWebDriverDevices,
  openWebDriverSession,
  releaseAllWebDriverDevices,
  releaseWebDriverDevice,
  takeWebDriverRestartNote,
  webDriverCommand,
} from "../src/utils/webdriver/sessions";
import { hubFromUrl, type Capabilities } from "../src/utils/webdriver/wire";

const wire = vi.hoisted(() => ({
  newSession: vi.fn(),
  wireCommand: vi.fn(),
}));

vi.mock("../src/utils/webdriver/wire", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/webdriver/wire")>()),
  newSession: wire.newSession,
  wireCommand: wire.wireCommand,
  isSessionGone: (err: unknown) => (err as { gone?: boolean }).gone === true,
  isAuthRejected: (err: unknown) => (err as { status?: number }).status === 401,
  hubError: (err: unknown) => (err as { answer?: unknown }).answer ?? null,
}));

const HUB = { url: "http://hub.test/wd/hub", headers: {} };

function provider(overrides: Partial<WebDriverProvider> = {}): WebDriverProvider {
  return {
    id: "cloud",
    name: "Test cloud",
    setupHint: "Set TEST_CLOUD_KEY.",
    hub: () => HUB,
    defaultCapabilities: () => ({ platformName: "Android" }),
    prepareCapabilities: (capabilities: Capabilities) => capabilities,
    idleTimeoutSeconds: () => 90,
    ...overrides,
  };
}

let sessions = 0;

beforeEach(() => {
  wire.newSession.mockReset().mockImplementation(async () => ({
    sessionId: `session-${++sessions}`,
    capabilities: {},
  }));
  wire.wireCommand.mockReset().mockResolvedValue(null);
});

afterEach(() => Promise.all(listWebDriverDevices().map((d) => releaseWebDriverDevice(d.id))));

function sentCapabilities(): Capabilities {
  return wire.newSession.mock.calls.at(-1)![1] as Capabilities;
}

describe("WebDriver capability merge", () => {
  it("merges vendor options key by key, matching the key without case", async () => {
    await openWebDriverSession({
      provider: provider({
        defaultCapabilities: () => ({
          "platformName": "Android",
          "LT:Options": { tunnel: true, build: "nightly" },
        }),
      }),
      capabilities: { "lt:options": { idleTimeout: 300 } },
    });

    const sent = sentCapabilities();
    expect(sent["LT:Options"]).toEqual({ tunnel: true, build: "nightly", idleTimeout: 300 });
    expect(sent).not.toHaveProperty("lt:options");
  });

  it("installs the agent's app over every configured app capability", async () => {
    await openWebDriverSession({
      provider: provider({
        appCapabilities: ["kobiton:app"],
        defaultCapabilities: () => ({
          "platformName": "Android",
          "kobiton:app": "kobiton-store:100",
        }),
      }),
      capabilities: { "appium:app": "kobiton-store:200" },
    });

    expect(sentCapabilities()).not.toHaveProperty("kobiton:app");
    expect(sentCapabilities()["appium:app"]).toBe("kobiton-store:200");
  });
});

describe("WebDriver app upload", () => {
  const dir = mkdtempSync(join(tmpdir(), "argent-webdriver-app-"));

  it("refuses an .app folder before the provider reads it", async () => {
    const app = join(dir, "Cart.app");
    mkdirSync(app, { recursive: true });
    const uploadApp = vi.fn();

    await expect(
      openWebDriverSession({
        provider: provider({ uploadApp }),
        capabilities: { "appium:app": app },
      })
    ).rejects.toThrow(/is a folder.*Zip/);
    expect(uploadApp).not.toHaveBeenCalled();
    expect(wire.newSession).not.toHaveBeenCalled();
  });

  it("refuses a missing local file instead of sending it as an app id", async () => {
    await expect(
      openWebDriverSession({
        provider: provider({ uploadApp: vi.fn() }),
        capabilities: { "appium:app": join(dir, "missing.apk") },
      })
    ).rejects.toThrow(/File not found/);
    expect(wire.newSession).not.toHaveBeenCalled();
  });

  it("turns an upload failure into a tool error", async () => {
    const app = join(dir, "app.apk");
    writeFileSync(app, "apk");

    await expect(
      openWebDriverSession({
        provider: provider({ uploadApp: () => Promise.reject(new Error("EISDIR: read")) }),
        capabilities: { "appium:app": app },
      })
    ).rejects.toThrow(/Uploading .*app\.apk to Test cloud failed: EISDIR/);
  });

  it("uploads a file once for repeated boot-device calls", async () => {
    const app = join(dir, "once.apk");
    writeFileSync(app, "apk");
    const uploadApp = vi.fn(async () => "cloud://once");

    for (let i = 0; i < 2; i++) {
      const device = await openWebDriverSession({
        provider: provider({ uploadApp }),
        capabilities: { "appium:app": app },
      });
      await releaseWebDriverDevice(device.id);
    }

    expect(uploadApp).toHaveBeenCalledTimes(1);
    expect(sentCapabilities()["appium:app"]).toBe("cloud://once");
  });

  it("sends a bare cloud app id as is", async () => {
    const uploadApp = vi.fn();
    await openWebDriverSession({
      provider: provider({ uploadApp }),
      capabilities: { "appium:app": "MyApp" },
    });

    expect(uploadApp).not.toHaveBeenCalled();
    expect(sentCapabilities()["appium:app"]).toBe("MyApp");
  });

  it("refuses a relative path", async () => {
    await expect(
      openWebDriverSession({ provider: provider(), capabilities: { "appium:app": "./app.apk" } })
    ).rejects.toThrow(/relative path/);
  });
});

describe("WebDriver session lifecycle", () => {
  it("refuses a second session on a device that already has one", async () => {
    const capabilities = { "appium:udid": "emulator-5554" };
    const first = await openWebDriverSession({ provider: provider(), capabilities });

    await expect(openWebDriverSession({ provider: provider(), capabilities })).rejects.toThrow(
      `emulator-5554 already has a session: ${first.id}`
    );
  });

  it("ends the session the hub opened for a cancelled call", async () => {
    const controller = new AbortController();
    wire.newSession.mockImplementation(async () => {
      controller.abort();
      return { sessionId: "late", capabilities: {} };
    });

    await expect(
      openWebDriverSession({ provider: provider(), capabilities: {}, signal: controller.signal })
    ).rejects.toThrow();
    expect(wire.wireCommand).toHaveBeenCalledWith(
      HUB,
      "DELETE",
      "/session/late",
      undefined,
      expect.any(Number)
    );
  });

  it("tells the next tool result once that the session was replaced", async () => {
    const device = await openWebDriverSession({ provider: provider(), capabilities: {} });
    wire.wireCommand.mockRejectedValueOnce(Object.assign(new Error("gone"), { gone: true }));

    await webDriverCommand(device, "GET", "/source");

    expect(takeWebDriverRestartNote(device.id)).toMatch(/opened a new one.*app restarted/);
    expect(takeWebDriverRestartNote(device.id)).toBeNull();
  });

  it("recovers when the provider recognizes its own session-ended answer", async () => {
    const device = await openWebDriverSession({
      provider: provider({
        isSessionGone: (answer) => answer.status === 404 && answer.message.includes("not running"),
      }),
      capabilities: {},
    });
    wire.wireCommand.mockRejectedValueOnce(
      Object.assign(new Error("ended"), {
        answer: { status: 404, error: "unknown error", message: "session is not running" },
      })
    );

    await webDriverCommand(device, "GET", "/source");

    expect(wire.newSession).toHaveBeenCalledTimes(2);
  });

  it("reports a session the hub did not end", async () => {
    const device = await openWebDriverSession({ provider: provider(), capabilities: {} });
    wire.wireCommand.mockRejectedValueOnce(new Error("hub answered 500"));

    const release = await releaseWebDriverDevice(device.id);

    expect(release?.problem).toMatch(/failed: hub answered 500/);
  });

  it("says the hub rejected the credentials, and where they are set", async () => {
    wire.newSession.mockRejectedValue(
      Object.assign(new Error("Authorization required"), { status: 401 })
    );

    await expect(openWebDriverSession({ provider: provider(), capabilities: {} })).rejects.toThrow(
      /rejected the credentials.*TEST_CLOUD_KEY.*argent server stop/
    );
  });
});

describe("hubFromUrl", () => {
  it("keeps a key with a stray % as typed", () => {
    const hub = hubFromUrl("http://user:pa%ss@127.0.0.1:4723");
    expect(hub.headers.Authorization).toBe(`Basic ${Buffer.from("user:pa%ss").toString("base64")}`);
  });
});

describe("WebDriver shutdown", () => {
  it("ends the session that a boot-device call was still waiting for", async () => {
    let answer!: (session: { sessionId: string; capabilities: Capabilities }) => void;
    wire.newSession.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const boot = openWebDriverSession({ provider: provider(), capabilities: {} });
    await vi.waitFor(() => expect(wire.newSession).toHaveBeenCalled());

    const shutdown = releaseAllWebDriverDevices();
    answer({ sessionId: "queued", capabilities: {} });

    await expect(boot).rejects.toThrow(/stopping/);
    await shutdown;
    expect(wire.wireCommand).toHaveBeenCalledWith(
      HUB,
      "DELETE",
      "/session/queued",
      undefined,
      expect.any(Number)
    );
  });
});
