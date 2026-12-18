import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import express from "express";
import request from "supertest";
import { mediaDir } from "../src/chromium-server/cdp-session";
import { createChromiumServerRouter } from "../src/chromium-server/http-api";
import { __resetSharpCacheForTests, captureScreenshot } from "../src/chromium-server/screenshot";
import type { ChromiumServer } from "../src/chromium-server/types";
import type { CDPClient } from "../src/utils/debugger/cdp-client";

// 1×1 transparent PNG — small enough to embed inline, valid IHDR so the
// internal readPngSize check succeeds.
const ONE_PX_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgAAIAAAUAAeImBZsAAAAASUVORK5CYII=";

function stubCdp(captureBase64 = ONE_PX_PNG_BASE64) {
  const send = vi.fn().mockResolvedValue({ data: captureBase64 });
  return { send } as unknown as CDPClient;
}

const filesToCleanup: string[] = [];

beforeEach(() => {
  __resetSharpCacheForTests();
});

afterEach(() => {
  for (const p of filesToCleanup.splice(0)) {
    try {
      fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
});

describe("chromium-server/screenshot", () => {
  it("writes a PNG and returns file:// url + absolute path", async () => {
    const cdp = stubCdp();
    const out = await captureScreenshot({ cdp, deviceId: "chromium-cdp-12345" });
    filesToCleanup.push(out.path);
    expect(out.path).toMatch(/argent-chromium-media/);
    expect(out.path).toMatch(/argent-screenshot-chromium-cdp-12345-/);
    expect(out.url).toBe(`file://${out.path}`);
    expect(fs.existsSync(out.path)).toBe(true);
  });

  it("calls Page.captureScreenshot with format png + no captureBeyondViewport", async () => {
    const cdp = stubCdp();
    const out = await captureScreenshot({ cdp, deviceId: "test" });
    filesToCleanup.push(out.path);
    const send = (cdp as unknown as { send: ReturnType<typeof vi.fn> }).send;
    expect(send).toHaveBeenCalledWith("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: false,
    });
  });

  it("POST /api/screenshot ignores a body id, so a caller cannot choose the file path", async () => {
    const cdp = stubCdp();
    const server = {
      captureScreenshot: (opts?: Parameters<ChromiumServer["captureScreenshot"]>[0]) =>
        captureScreenshot({ cdp, deviceId: "test" }, opts),
    } as unknown as ChromiumServer;
    const app = express();
    app.use(express.json());
    app.use(createChromiumServerRouter(server));

    const res = await request(app)
      .post("/api/screenshot")
      .send({ id: "/../../escaped-screenshot" });
    if (typeof res.body?.path === "string") filesToCleanup.push(res.body.path);

    expect(res.status).toBe(200);
    expect(path.dirname(res.body.path)).toBe(mediaDir());
    expect(path.basename(res.body.path)).not.toContain("escaped");
  });

  it("sanitizes deviceId for use in the filename", async () => {
    const cdp = stubCdp();
    // Slashes and colons would break the file path; the sanitizer replaces
    // them with underscores so a malformed id can't escape the media dir.
    const out = await captureScreenshot({ cdp, deviceId: "../../etc/passwd:bad" });
    filesToCleanup.push(out.path);
    expect(out.path).toMatch(/argent-screenshot-______etc_passwd_bad-\d+-\d+\.png$/);
  });

  it("emits a one-time stderr warning when sharp is missing and downscale was requested", async () => {
    // Force the dynamic `require("sharp")` to throw — independent of whether
    // sharp is actually installed in the test environment — by stubbing
    // Module._resolveFilename to fail for "sharp" specifically.

    const Module = require("node:module") as {
      _resolveFilename: (...args: unknown[]) => string;
    };
    const original = Module._resolveFilename.bind(Module);
    Module._resolveFilename = ((request: string, ...rest: unknown[]) => {
      if (request === "sharp") throw new Error("forced sharp-missing for test");
      return original(request, ...rest);
    }) as typeof Module._resolveFilename;

    const cdp = stubCdp();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const out = await captureScreenshot({ cdp, deviceId: "test" }, { scale: 0.5 });
      filesToCleanup.push(out.path);
      const warnings = stderr.mock.calls
        .map((args) => String(args[0]))
        .filter((s) => s.includes("[chromium-screenshot]"));
      expect(warnings.length).toBeGreaterThanOrEqual(1);
      expect(warnings[0]).toMatch(/sharp is not installed/);
    } finally {
      stderr.mockRestore();
      Module._resolveFilename = original as typeof Module._resolveFilename;
    }
  });

  it("does not emit the sharp warning when no post-processing was requested", async () => {
    const cdp = stubCdp();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const out = await captureScreenshot({ cdp, deviceId: "test" });
      filesToCleanup.push(out.path);
      const warnings = stderr.mock.calls
        .map((args) => String(args[0]))
        .filter((s) => s.includes("[chromium-screenshot]"));
      expect(warnings.length).toBe(0);
    } finally {
      stderr.mockRestore();
    }
  });

  it("throws a clear error when CDP returns no data", async () => {
    const send = vi.fn().mockResolvedValue({});
    const cdp = { send } as unknown as CDPClient;
    await expect(captureScreenshot({ cdp, deviceId: "test" })).rejects.toThrow(/returned no data/);
  });
});
