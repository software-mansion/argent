import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { kobitonProvider } from "../src/utils/webdriver/providers/kobiton";
import { UploadAuthRejectedError } from "../src/utils/webdriver/upload-body";

vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));

const HUB = { url: "http://kobiton.test/wd/hub", headers: { Authorization: "Basic x" } };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Kobiton session ended answer", () => {
  it("treats Kobiton's 404 for an ended session as gone, and a missing element as not gone", () => {
    expect(
      kobitonProvider.isSessionGone?.({
        status: 404,
        error: "unknown error",
        message:
          "WebDriver GET /session/abc/source failed (unknown error): The session abc is not " +
          "running on Kobiton and device. Please rerun your test script again to start new session.",
      })
    ).toBe(true);
    expect(
      kobitonProvider.isSessionGone?.({
        status: 404,
        error: "no such element",
        message: "An element could not be located on the page using the given search parameters.",
      })
    ).toBe(false);
  });
});

describe("Kobiton app capabilities", () => {
  it("installs the uploaded appium:app over a kobiton:app passed with it", () => {
    const prepared = kobitonProvider.prepareCapabilities({
      "platformName": "Android",
      "appium:app": "kobiton-store:v2",
      "kobiton:app": "kobiton-store:1",
    });
    expect(prepared["kobiton:app"]).toBe("kobiton-store:v2");
    expect(prepared).not.toHaveProperty("appium:app");
  });
});

describe("KOBITON_PORTAL", () => {
  beforeEach(() => {
    vi.stubEnv("KOBITON_USER", "user");
    vi.stubEnv("KOBITON_API_KEY", "key");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(["https://api.kobiton.com/wd/hub", "https://portal.kobiton.com", "127.0.0.1:3000"])(
    "refuses %s with a message that names the setting",
    (portal) => {
      vi.stubEnv("KOBITON_PORTAL", portal);
      expect(() => kobitonProvider.hub()).toThrow(/KOBITON_PORTAL is ".*"\. Set it to/);
    }
  );

  it("takes a standalone host with its port", () => {
    vi.stubEnv("KOBITON_PORTAL", "https://example.kobiton.com:3000/");
    expect(kobitonProvider.hub()?.url).toBe("https://example.kobiton.com:3000/wd/hub");
  });
});

describe("Kobiton app upload", () => {
  let app: string;
  let storage: Server;
  let putUrl: string;

  beforeEach(async () => {
    app = join(mkdtempSync(join(tmpdir(), "kobiton-upload-")), "demo.apk");
    writeFileSync(app, "apk");
    storage = createServer((req, res) => req.resume().on("end", () => res.end()));
    await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
    putUrl = `http://127.0.0.1:${(storage.address() as AddressInfo).port}/put`;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    storage.close();
  });

  function stubKobiton(versionAnswers: Array<() => Response>): string[] {
    const polls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/v1/apps/uploadUrl")) {
          return json({ appPath: "apps/demo.apk", url: putUrl });
        }
        if (url.endsWith("/v1/apps")) return json({ appId: 1, versionId: 7 });
        polls.push(url);
        return versionAnswers[Math.min(polls.length, versionAnswers.length) - 1]!();
      })
    );
    return polls;
  }

  it("keeps waiting through one 502 while Kobiton processes the app", async () => {
    const polls = stubKobiton([
      () => json({ state: "PARSING" }),
      () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
      () => json({ state: "OK" }),
    ]);
    await expect(kobitonProvider.uploadApp!(HUB, app)).resolves.toBe("kobiton-store:v7");
    expect(polls).toHaveLength(3);
  });

  it("reports refused credentials at once when Kobiton refuses the status request", async () => {
    const polls = stubKobiton([() => json({ message: "Forbidden" }, 403)]);
    await expect(kobitonProvider.uploadApp!(HUB, app)).rejects.toBeInstanceOf(
      UploadAuthRejectedError
    );
    expect(polls).toHaveLength(1);
  });
});
