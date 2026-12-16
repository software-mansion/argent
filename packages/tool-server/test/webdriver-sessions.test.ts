import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
import { UploadAuthRejectedError, uploadMultipart } from "../src/utils/webdriver/upload-body";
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
    ).rejects.toThrow(/is a folder.*\.ipa/);
    expect(uploadApp).not.toHaveBeenCalled();
    expect(wire.newSession).not.toHaveBeenCalled();
  });

  it("names the provider's file types for an .app folder when it takes no .zip", async () => {
    const app = join(dir, "Store.app");
    mkdirSync(app, { recursive: true });

    await expect(
      openWebDriverSession({
        provider: provider({ uploadApp: vi.fn(), appFileTypes: [".apk", ".ipa"] }),
        capabilities: { "appium:app": app },
      })
    ).rejects.toThrow(
      `is a folder (${app}). Pass a .apk or .ipa file, or the id of an app already uploaded to the hub.`
    );
  });

  it("adds the provider's hint to the folder and file type refusals", async () => {
    const folder = join(dir, "Device.app");
    mkdirSync(folder, { recursive: true });
    const zip = join(dir, "Device.zip");
    writeFileSync(zip, "zip");
    const appFileHint = "Pass an .ipa built for real iPhones (not a simulator build).";
    const boot = (app: string) =>
      openWebDriverSession({
        provider: provider({ uploadApp: vi.fn(), appFileTypes: [".apk", ".ipa"], appFileHint }),
        capabilities: { "appium:app": app },
      });

    await expect(boot(folder)).rejects.toThrow(
      `is a folder (${folder}). Pass a .apk or .ipa file, or the id of an app already uploaded to the hub. ${appFileHint}`
    );
    await expect(boot(zip)).rejects.toThrow(
      `Test cloud installs .apk or .ipa files, not Device.zip. ${appFileHint}`
    );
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

  it.each([401, 403])(
    "says an upload refused with HTTP %i was refused for the credentials",
    async (status) => {
      const app = join(dir, `auth-${status}.apk`);
      writeFileSync(app, "apk");
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => res.writeHead(status).end('{"message":"Invalid credentials"}'));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/upload`;
      const uploadApp: WebDriverProvider["uploadApp"] = (_hub, path) =>
        uploadMultipart(url, path, { fileField: "file" }, { method: "POST" }).then(
          () => "cloud://app",
          (err: unknown) => {
            throw new Error("Cannot upload", { cause: err });
          }
        );

      try {
        await expect(
          openWebDriverSession({
            provider: provider({ uploadApp }),
            capabilities: { "appium:app": app },
          })
        ).rejects.toThrow(
          `Test cloud rejected the credentials (app upload, HTTP ${status}: ` +
            '{"message":"Invalid credentials"}). Set TEST_CLOUD_KEY. After you change'
        );
      } finally {
        server.close();
      }
    }
  );

  it("gives the credentials hint for a refusal the provider's own API call throws", async () => {
    const app = join(dir, "auth-api.apk");
    writeFileSync(app, "apk");
    const uploadApp = vi.fn(async () => {
      throw new UploadAuthRejectedError(401, '{"message":"Unauthorized"}');
    });

    await expect(
      openWebDriverSession({
        provider: provider({ uploadApp }),
        capabilities: { "appium:app": app },
      })
    ).rejects.toThrow(
      'Test cloud rejected the credentials (app upload, HTTP 401: {"message":"Unauthorized"}). ' +
        "Set TEST_CLOUD_KEY. After you change"
    );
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

  it.each(["MyApp", "user/MyApp", "MyApp.apk"])("sends the cloud app id %s as is", async (app) => {
    const uploadApp = vi.fn();
    await openWebDriverSession({
      provider: provider({ uploadApp }),
      capabilities: { "appium:app": app },
    });

    expect(uploadApp).not.toHaveBeenCalled();
    expect(sentCapabilities()["appium:app"]).toBe(app);
  });

  it.each(["./app.apk", "..\\build\\app.apk", "package.json"])(
    "refuses the relative path %s",
    async (app) => {
      await expect(
        openWebDriverSession({ provider: provider(), capabilities: { "appium:app": app } })
      ).rejects.toThrow(/relative path/);
    }
  );

  it("waits for a queued session as long as the provider allows", async () => {
    await openWebDriverSession({
      provider: provider({ newSessionTimeoutSeconds: 900 }),
      capabilities: {},
    });

    expect(wire.newSession.mock.calls.at(-1)![2]).toBe(900_000);
  });

  it.each(["C:\\apps\\my.apk", "C:/apps/my.apk", "\\\\build-server\\apps\\my.apk"])(
    "sends the Windows path %s to the Appium server as is",
    async (app) => {
      await openWebDriverSession({ provider: provider(), capabilities: { "appium:app": app } });

      expect(sentCapabilities()["appium:app"]).toBe(app);
    }
  );

  it("uploads again for another hub account", async () => {
    const app = join(dir, "accounts.apk");
    writeFileSync(app, "apk");
    const uploadApp = vi.fn(async (hub: { headers: Record<string, string> }) => {
      return `cloud://${hub.headers.Authorization}`;
    });
    for (const key of ["one", "two"]) {
      const hub = { ...HUB, headers: { Authorization: key } };
      const device = await openWebDriverSession({
        provider: provider({ uploadApp, hub: () => hub }),
        capabilities: { "appium:app": app },
      });
      await releaseWebDriverDevice(device.id);
    }

    expect(uploadApp).toHaveBeenCalledTimes(2);
    expect(sentCapabilities()["appium:app"]).toBe("cloud://two");
  });

  it("uploads again after the hub refused a session with the uploaded app", async () => {
    const app = join(dir, "expired.apk");
    writeFileSync(app, "apk");
    let uploads = 0;
    const uploadApp = vi.fn(async () => `cloud://${++uploads}`);
    wire.newSession.mockRejectedValueOnce(
      Object.assign(new Error("App cloud://1 not found"), {
        answer: { status: 500, error: "session not created", message: "App cloud://1 not found" },
      })
    );
    const boot = () =>
      openWebDriverSession({
        provider: provider({ uploadApp }),
        capabilities: { "appium:app": app },
      });

    await expect(boot()).rejects.toThrow(/not found/);
    await boot();

    expect(sentCapabilities()["appium:app"]).toBe("cloud://2");
  });

  it("uploads again when the provider recognizes the hub's refusal of the app", async () => {
    const app = join(dir, "deleted.apk");
    writeFileSync(app, "apk");
    let uploads = 0;
    const uploadApp = vi.fn(async () => `cloud://${++uploads}`);
    const message = "[CLOUD_INVALID_APP_CAP] The app capability is invalid.";
    wire.newSession.mockRejectedValueOnce(
      Object.assign(new Error(message), {
        answer: { status: 500, error: "session not created", message },
      })
    );
    const boot = () =>
      openWebDriverSession({
        provider: provider({
          uploadApp,
          isAppRefused: (refusal) => refusal.includes("CLOUD_INVALID_APP_CAP"),
        }),
        capabilities: { "appium:app": app },
      });

    await expect(boot()).rejects.toThrow(message);
    await boot();

    expect(sentCapabilities()["appium:app"]).toBe("cloud://2");
  });

  it("keeps the upload when the hub refuses the session for another reason", async () => {
    const app = join(dir, "kept.apk");
    writeFileSync(app, "apk");
    const uploadApp = vi.fn(async () => "cloud://kept");
    const message = "All parallel sessions are in use";
    wire.newSession.mockRejectedValueOnce(
      Object.assign(new Error(message), {
        answer: { status: 500, error: "session not created", message },
      })
    );
    const boot = () =>
      openWebDriverSession({
        provider: provider({ uploadApp }),
        capabilities: { "appium:app": app },
      });

    await expect(boot()).rejects.toThrow(message);
    await boot();

    expect(uploadApp).toHaveBeenCalledTimes(1);
  });

  it("keeps a shared upload going when one of its callers cancels", async () => {
    const app = join(dir, "shared.apk");
    writeFileSync(app, "apk");
    let finish = (_id: string) => {};
    const uploadApp = vi.fn(
      (_hub: unknown, _path: string, signal?: AbortSignal) =>
        new Promise<string>((resolve, reject) => {
          finish = resolve;
          signal?.addEventListener("abort", () => reject(signal.reason as Error));
        })
    );
    const cancelled = new AbortController();
    const boot = (signal?: AbortSignal) =>
      openWebDriverSession({
        provider: provider({ uploadApp }),
        capabilities: { "appium:app": app },
        signal,
      });

    const first = boot(cancelled.signal);
    const second = boot();
    await vi.waitFor(() => expect(uploadApp).toHaveBeenCalledTimes(1));
    cancelled.abort(new Error("call A cancelled"));
    await expect(first).rejects.toThrow("call A cancelled");
    finish("cloud://shared");

    await expect(second).resolves.toMatchObject({ id: expect.any(String) });
    expect(sentCapabilities()["appium:app"]).toBe("cloud://shared");
  });

  it("refuses a file type the provider does not install, before the upload", async () => {
    const app = join(dir, "App.zip");
    writeFileSync(app, "zip");
    const uploadApp = vi.fn();

    await expect(
      openWebDriverSession({
        provider: provider({ uploadApp, appFileTypes: [".apk", ".ipa"] }),
        capabilities: { "appium:app": app },
      })
    ).rejects.toThrow("Test cloud installs .apk or .ipa files, not App.zip.");
    expect(uploadApp).not.toHaveBeenCalled();
  });
});

describe("WebDriver session lifecycle", () => {
  it("refuses a second session on a device that already has one", async () => {
    const capabilities = { "appium:udid": "emulator-5554" };
    const first = await openWebDriverSession({ provider: provider(), capabilities });

    await expect(openWebDriverSession({ provider: provider(), capabilities })).rejects.toThrow(
      `You already have emulator-5554 open as ${first.id}`
    );
  });

  it("refuses a session without appium:udid while another is open on a server that does not allocate devices", async () => {
    const server = provider({ allocatesDevices: false });
    wire.newSession.mockResolvedValueOnce({
      sessionId: "first",
      capabilities: { deviceName: "emulator-5554", deviceUDID: "emulator-5554" },
    });
    const first = await openWebDriverSession({
      provider: server,
      capabilities: {},
      session: "agent-a",
    });
    const boot = (session: string, capabilities: Capabilities = {}) =>
      openWebDriverSession({ provider: server, capabilities, session });

    await expect(boot("agent-a")).rejects.toThrow(
      `You already have ${first.id} open on the Test cloud. Drive it, or release it with release-device first.`
    );
    await expect(boot("agent-b")).rejects.toThrow(
      `Another Argent session has ${first.id} open on the Test cloud, and a session without \`appium:udid\` may take its device. Pass \`appium:udid\` to pick another device, or ask the user. If that session has ended, ask the user to run \`argent run release-device --udid ${first.id}\``
    );
    await expect(boot("agent-b", { "appium:udid": "emulator-5554" })).rejects.toThrow(
      `emulator-5554 is open in another Argent session (${first.id})`
    );
    await expect(boot("agent-b", { "appium:udid": "emulator-5556" })).resolves.toMatchObject({
      id: expect.any(String),
    });
    await expect(
      openWebDriverSession({ provider: provider(), capabilities: {} })
    ).resolves.toMatchObject({ id: expect.any(String) });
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

    expect(takeWebDriverRestartNote(device.id)).toMatch(/opened a new one.*may have restarted/);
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

  it("releases quietly a session the provider says its hub already ended", async () => {
    const device = await openWebDriverSession({
      provider: provider({ isSessionGone: (answer) => answer.message.includes("not running") }),
      capabilities: {},
    });
    wire.wireCommand.mockRejectedValueOnce(
      Object.assign(new Error("not running"), {
        answer: { status: 404, error: "unknown error", message: "Session is not running" },
      })
    );

    expect(await releaseWebDriverDevice(device.id)).toEqual({ id: device.id });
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
