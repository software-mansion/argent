import { afterEach, describe, expect, it, vi } from "vitest";
import { testMuAiProvider } from "../src/utils/webdriver/providers/testmuai";

const hub = { url: "https://mobile-hub.lambdatest.com/wd/hub", headers: {} };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TestMu AI capabilities", () => {
  it("sends the uploaded app and the device options in LT:Options", () => {
    const request = testMuAiProvider.prepareCapabilities({
      "platformName": "Android",
      "appium:app": "lt://APP1016",
      "lt:options": { deviceName: "Galaxy S24", idleTimeout: 300 },
    });

    expect(request).toEqual({
      "platformName": "Android",
      "LT:Options": {
        isRealMobile: true,
        w3c: true,
        platformName: "Android",
        deviceName: "Galaxy S24",
        idleTimeout: 300,
        app: "lt://APP1016",
      },
    });
    expect(testMuAiProvider.idleTimeoutSeconds(request)).toBe(300);
  });

  it("reads the vendor options in any letter case", () => {
    const request = testMuAiProvider.prepareCapabilities({
      "platformName": "iOS",
      "Lt:Options": { deviceName: "iPhone 16", platformVersion: "18" },
    });

    expect(request).toEqual({
      "platformName": "iOS",
      "LT:Options": {
        isRealMobile: true,
        w3c: true,
        platformName: "iOS",
        deviceName: "iPhone 16",
        platformVersion: "18",
      },
    });
  });
});

describe("TestMu AI uploads and links", () => {
  it("refuses a file that real devices cannot install before uploading it", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(testMuAiProvider.uploadApp!(hub, "/builds/App.zip")).rejects.toThrow(
      /install an \.apk, \.aab, or \.ipa file, not App\.zip/
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the video link only when it is a full https URL", async () => {
    const answer = (video_url: string) =>
      new Response(JSON.stringify({ data: { video_url } }), { status: 200 });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(answer("?mobile=true&testID=AMABJDFAB9G&auth=0880eb"))
        .mockResolvedValueOnce(answer("https://videos.example/AMABJDFAB9G.mp4"))
    );

    expect(await testMuAiProvider.sessionLinks!(hub, "s1")).toEqual({});
    expect(await testMuAiProvider.sessionLinks!(hub, "s2")).toEqual({
      video: "https://videos.example/AMABJDFAB9G.mp4",
    });
  });
});
