import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry, ToolContext } from "@argent/registry";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";

const bootBrowserMock = vi.fn();
vi.mock("../src/tools/devices/boot-browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/devices/boot-browser")>()),
  bootBrowser: (opts: unknown) => bootBrowserMock(opts),
}));
const bootElectronAppMock = vi.fn();
vi.mock("../src/tools/devices/boot-electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/devices/boot-electron")>()),
  bootElectronApp: (opts: unknown) => bootElectronAppMock(opts),
}));
const untrackMock = vi.fn();
// Keeps booted ports out of the real home's port registry.
vi.mock("../src/utils/chromium-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/chromium-discovery")>()),
  trackChromiumPort: () => {},
  untrackChromiumPort: (port: number) => untrackMock(port),
}));

import { createBootDeviceTool } from "../src/tools/devices/boot-device";
import { deviceClaims } from "../src/utils/device-claims";
import { isLoopbackPortAnswering, pickFreePort } from "../src/utils/free-port";

describe("boot-device browser", () => {
  const tool = createBootDeviceTool({} as Registry);

  it("boots the browser with the shared Chromium port and args", async () => {
    bootBrowserMock.mockResolvedValue({ platform: "chromium", id: "chromium-cdp-9333" });
    const { signal } = new AbortController();
    const res = await tool.execute!(
      {},
      { browser: "edge", electronPort: 9333, electronArgs: ["--headless=new"] },
      { signal } as ToolContext
    );
    expect(bootBrowserMock).toHaveBeenCalledWith({
      browser: "edge",
      port: 9333,
      extraArgs: ["--headless=new"],
      signal,
    });
    expect(res).toEqual({ platform: "chromium", id: "chromium-cdp-9333" });
  });

  it("passes the call's signal to an Electron boot", async () => {
    bootElectronAppMock.mockResolvedValue({ platform: "chromium", id: "chromium-cdp-9334" });
    const { signal } = new AbortController();
    await tool.execute!({}, { electronAppPath: "/x.app", electronPort: 9334 }, {
      signal,
    } as ToolContext);
    expect(bootElectronAppMock).toHaveBeenCalledWith({
      appPath: "/x.app",
      port: 9334,
      signal,
      extraArgs: undefined,
    });
  });

  it("counts browser as a target in the exactly-one check", async () => {
    bootBrowserMock.mockClear();
    const err = await tool.execute!({}, { browser: "chrome", electronAppPath: "/x" }).catch(
      (e: unknown) => e
    );
    expect(getFailureSignal(err)?.error_code).toBe(
      FAILURE_CODES.BOOT_DEVICE_TARGET_SELECTION_INVALID
    );
    expect(bootBrowserMock).not.toHaveBeenCalled();
  });

  it("names the browser in its progress messages", () => {
    expect(tool.interaction!.startedMsg!({ params: { browser: "edge" } } as never)).toBe(
      "Starting edge"
    );
    // Every empty target field is skipped, as the exactly-one check skips it.
    for (const field of ["udid", "avdName", "vvdImage", "harmonyInstance", "electronAppPath"]) {
      expect(
        tool.interaction!.startedMsg!({ params: { [field]: "", browser: "edge" } } as never)
      ).toBe("Starting edge");
    }
  });

  it("is open-world, since a browser boots on any start URL in electronArgs", () => {
    expect(tool.openWorld).toBe(true);
  });

  it("rejects a browser outside the supported set at the schema", () => {
    expect(tool.zodSchema!.safeParse({ browser: "firefox" }).success).toBe(false);
    expect(tool.zodSchema!.safeParse({ browser: "brave" }).success).toBe(true);
  });

  describe("when the caller does not take what it booted", () => {
    let dir: string;
    let app: string;
    let lingering: string;
    const ports: number[] = [];
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "boot-device-claim-"));
      // Answers CDP's readiness probe on the port it is given, as a browser does.
      app = path.join(dir, "fake-browser");
      fs.writeFileSync(
        app,
        `#!${process.execPath}\n` +
          `const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port=")).split("=")[1]);\n` +
          `require("http").createServer((_, res) => res.end(JSON.stringify({ Browser: "Fake/1" }))).listen(port, "127.0.0.1");\n`
      );
      fs.chmodSync(app, 0o755);
      // Stops answering at once on SIGTERM, but exits only 1.5 s later.
      lingering = path.join(dir, "lingering-browser");
      fs.writeFileSync(
        lingering,
        fs.readFileSync(app, "utf8").replace("require(", "const server = require(") +
          `process.on("SIGTERM", () => { server.close(); setTimeout(() => process.exit(0), 1500); });\n`
      );
      fs.chmodSync(lingering, 0o755);
    });
    afterEach(async () => {
      const { killChromiumByPortAndWait } = await vi.importActual<
        typeof import("../src/tools/devices/boot-electron")
      >("../src/tools/devices/boot-electron");
      for (const port of ports.splice(0)) await killChromiumByPortAndWait(port);
      deviceClaims.release("other");
      deviceClaims.release("mine");
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    const launches = async (target: "browser" | "Electron app", binary = app) => {
      const { bootElectronApp } = await vi.importActual<
        typeof import("../src/tools/devices/boot-electron")
      >("../src/tools/devices/boot-electron");
      const pids: number[] = [];
      const booting = async (opts: Parameters<typeof bootElectronApp>[0]) => {
        const result = await bootElectronApp(opts);
        pids.push(result.pid);
        return result;
      };
      bootBrowserMock.mockImplementation((opts: { port: number }) =>
        booting({ appPath: binary, port: opts.port, kind: "browser" })
      );
      bootElectronAppMock.mockImplementation(booting);
      const port = await pickFreePort();
      ports.push(port);
      const params =
        target === "browser"
          ? { browser: "chrome" as const, electronPort: port }
          : { electronAppPath: binary, electronPort: port };
      return { port, params, pids };
    };

    /** Holds the next claim until the returned `release` is called. */
    const holdNextClaim = () => {
      const claim = deviceClaims.claim.bind(deviceClaims);
      let claiming!: () => void;
      const started = new Promise<void>((resolve) => (claiming = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const spy = vi.spyOn(deviceClaims, "claim").mockImplementationOnce(async (...args) => {
        claiming();
        await released;
        return claim(...args);
      });
      return { started, release, restore: () => spy.mockRestore() };
    };

    for (const target of ["browser", "Electron app"] as const) {
      it(
        `stops the ${target} it launched when its session cannot claim it`,
        { timeout: 30_000 },
        async () => {
          const { port, params } = await launches(target);
          // Another session's call on an earlier instance at this port is still in flight.
          const held = await deviceClaims.claim("other", [`chromium-cdp-${port}`]);
          expect(held.ok).toBe(true);
          untrackMock.mockClear();

          const err = await tool.execute!({}, params, { session: "mine" } as ToolContext).catch(
            (e: unknown) => e
          );

          expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.DEVICE_IN_USE);
          expect(await isLoopbackPortAnswering(port)).toBe(false);
          expect(untrackMock.mock.calls).toEqual([[port]]);
        }
      );

      it(
        `stops the ${target} it launched when the call is cancelled during its claim`,
        { timeout: 30_000 },
        async () => {
          const { port, params } = await launches(target);
          const { started, release, restore } = holdNextClaim();
          untrackMock.mockClear();
          const controller = new AbortController();
          try {
            const call = tool.execute!({}, params, {
              session: "mine",
              signal: controller.signal,
            } as ToolContext).catch((e: unknown) => e);
            await started;
            controller.abort();
            release();
            const err = await call;

            expect((err as Error).name).toBe("AbortError");
            expect((err as Error).message).toBe(
              `${target === "browser" ? "Browser" : "Electron"} boot was cancelled.`
            );
            expect(await isLoopbackPortAnswering(port)).toBe(false);
            expect(untrackMock.mock.calls).toEqual([[port]]);
            expect(deviceClaims.isClaimed(`chromium-cdp-${port}`)).toBe(false);
          } finally {
            restore();
          }
        }
      );

      it(
        `keeps the registration of a boot that takes the port while the ${target} it stops is exiting`,
        { timeout: 30_000 },
        async () => {
          const { port, params } = await launches(target, lingering);
          const { started, release, restore } = holdNextClaim();
          const controller = new AbortController();
          const events: string[] = [];
          untrackMock.mockImplementation(() => events.push("untracked"));
          try {
            const call = tool.execute!({}, params, {
              session: "mine",
              signal: controller.signal,
            } as ToolContext).catch((e: unknown) => e);
            await started;
            controller.abort();
            release();
            await vi.waitFor(async () => expect(await isLoopbackPortAnswering(port)).toBe(false));
            // Another session's: the cancelled call left no claim on the port.
            await tool.execute!({}, params, { session: "theirs" } as ToolContext);
            events.push("replaced");

            expect(((await call) as Error).name).toBe("AbortError");
            expect(events).toEqual(["untracked", "replaced"]);
          } finally {
            restore();
            untrackMock.mockReset();
            deviceClaims.release("theirs");
          }
        }
      );

      for (const ending of ["cancelled", "refused"] as const) {
        it(
          `leaves the ${target} another boot put on its port alone when its claim is ${ending}`,
          { timeout: 30_000 },
          async () => {
            const { port, params, pids } = await launches(target);
            const { started, release, restore } = holdNextClaim();
            const controller = new AbortController();
            // Refused by another session's claim; cancelled, it could undo its own session's.
            const next = ending === "cancelled" ? "mine" : "theirs";
            try {
              const call = tool.execute!({}, params, {
                session: "mine",
                signal: controller.signal,
              } as ToolContext).catch((e: unknown) => e);
              await started;
              // Its instance dies, and another call boots one on the same port.
              process.kill(pids[0]!, "SIGKILL");
              await vi.waitFor(async () => expect(await isLoopbackPortAnswering(port)).toBe(false));
              await tool.execute!({}, params, { session: next } as ToolContext);
              if (ending === "cancelled") controller.abort();
              untrackMock.mockClear();
              release();
              const err = await call;

              if (ending === "cancelled") expect((err as Error).name).toBe("AbortError");
              else expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.DEVICE_IN_USE);
              expect(await isLoopbackPortAnswering(port)).toBe(true);
              expect(process.kill(pids[1]!, 0)).toBe(true);
              expect(untrackMock).not.toHaveBeenCalled();
              expect(deviceClaims.holderOf(`chromium-cdp-${port}`)?.session).toBe(next);
            } finally {
              restore();
              deviceClaims.release("theirs");
            }
          }
        );
      }
    }
  });
});
