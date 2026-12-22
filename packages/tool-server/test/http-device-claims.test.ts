import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Registry, type ToolContext } from "@argent/registry";
import { z } from "zod";
import type { AddressInfo } from "node:net";
import { createHttpApp } from "../src/http";
import { InvalidToolInputError } from "../src/utils/capability";
import { DeviceClaims, claimPickedDevice, deviceClaims } from "../src/utils/device-claims";
import { releaseDeviceTool } from "../src/tools/devices/release-device";
import { createStopAllSimulatorServersTool } from "../src/tools/simulator/stop-all-simulator-servers";

const SIM = "11111111-2222-3333-4444-555555555555";
const OTHER_SIM = "AAAAAAAA-2222-3333-4444-555555555555";
const EMU = "emulator-5556";

const CHROMIUM = "chromium-cdp-9333";

const emulatorBoot = vi.hoisted(() => ({ id: "" }));
const browser = vi.hoisted(() => ({ url: "" }));
vi.mock("../src/chromium-server/cdp-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/chromium-server/cdp-session")>()),
  ensureCdpReachable: async () => ({ webSocketDebuggerUrl: browser.url }),
}));
vi.mock("../src/utils/emulator-console", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/emulator-console")>()),
  runEmuConsole: async () => `${emulatorBoot.id}\nOK\n`,
}));

const releaseWebDriver = vi.hoisted(() =>
  vi.fn(async (id: string) => (id.startsWith("webdriver-") ? { id } : null))
);
const openWebDriver = vi.hoisted(() => [] as { id: string; openedBy?: string }[]);
vi.mock("../src/utils/webdriver/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/webdriver/sessions")>()),
  releaseWebDriverDevice: releaseWebDriver,
  listWebDriverDevices: () => openWebDriver,
}));

let finishHold = (): void => {};
let holdRuns = 0;

function app() {
  const registry = new Registry();
  registry.registerTool({
    id: "hold",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    async execute() {
      holdRuns += 1;
      await new Promise<void>((resolve) => (finishHold = resolve));
      return {};
    },
  });
  registry.registerTool({
    id: "tap",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    async execute(_services: Record<string, unknown>, _params: unknown, ctx?: ToolContext) {
      return { session: ctx?.session ?? null };
    },
  });
  for (const id of ["network-capture-start", "network-capture-stop"]) {
    registry.registerTool({
      id,
      zodSchema: z.object({ udid: z.string() }),
      services: () => ({}),
      async execute() {
        return {};
      },
    });
  }
  registry.registerTool({
    id: "device-logs",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    async execute(_services: Record<string, unknown>, params: { udid: string }) {
      throw new InvalidToolInputError(`No log capture runs on ${params.udid}.`);
    },
  });
  registry.registerTool({
    id: "await-network-request",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    async execute(_services: Record<string, unknown>, _params: unknown, ctx?: ToolContext) {
      await new Promise<void>((_, reject) => {
        ctx?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return {};
    },
  });
  registry.registerTool({
    id: "pick",
    zodSchema: z.object({}),
    services: () => ({}),
    async execute(_services: Record<string, unknown>, _params: unknown, ctx?: ToolContext) {
      (await claimPickedDevice(ctx?.session, SIM))();
      return {};
    },
  });
  registry.registerTool(releaseDeviceTool);
  registry.registerTool(createStopAllSimulatorServersTool(registry));
  return createHttpApp(registry).app;
}

function tap(server: Parameters<typeof request>[0], udid: string, session?: string) {
  const call = request(server).post("/tools/tap");
  if (session !== undefined) call.set("x-argent-session", session);
  return call.send({ udid });
}

function readLogs(server: ReturnType<typeof app>) {
  return request(server)
    .post("/tools/device-logs")
    .set("x-argent-session", "a")
    .send({ udid: SIM });
}

function release(server: ReturnType<typeof app>, session: string | undefined, udid?: string) {
  const call = request(server).post("/tools/release-device");
  if (session !== undefined) call.set("x-argent-session", session);
  return call.send(udid === undefined ? {} : { udid });
}

afterEach(() => {
  openWebDriver.length = 0;
  vi.useRealTimers();
  for (const session of ["a", "b", "session-alpha"]) deviceClaims.release(session);
});

describe("device claims over HTTP", () => {
  it("refuses a second session on a claimed device with DEVICE_IN_USE", async () => {
    const server = app();
    const first = await tap(server, SIM, "session-alpha");
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ session: "session-alpha" });

    const second = await tap(server, SIM, "b");
    expect(second.status).toBe(409);
    expect(second.body.error_code).toBe("DEVICE_IN_USE");
    expect(second.body.error).toContain(
      `Device ${SIM} has been claimed by Argent session session-alpha`
    );

    expect((await tap(server, OTHER_SIM, "b")).status).toBe(200);
    expect((await tap(server, SIM, "session-alpha")).status).toBe(200);
  });

  it("frees a device 60 s after the last call of its session ended", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = app();
    await tap(server, SIM, "a");
    await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(60_000);
    expect((await tap(server, SIM, "b")).status).toBe(409);
    await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(60_000 + 1);
    expect((await tap(server, SIM, "b")).status).toBe(200);
  });

  it("refuses a device a tool picked itself with 409 when another session holds it", async () => {
    const server = app();
    await tap(server, SIM, "a");
    const picked = await request(server).post("/tools/pick").set("x-argent-session", "b").send({});
    expect(picked.status).toBe(409);
    expect(picked.body.error_code).toBe("DEVICE_IN_USE");
  });

  it("keeps a device claimed while its session's capture runs, past the idle window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = app();
    const capture = (tool: string) =>
      request(server).post(`/tools/${tool}`).set("x-argent-session", "a").send({ udid: SIM });
    expect((await capture("network-capture-start")).status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(120_000);
    expect((await tap(server, SIM, "b")).status).toBe(409);

    expect((await capture("network-capture-stop")).status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(60_000 + 1);
    expect((await tap(server, SIM, "b")).status).toBe(200);
  });

  it("ends a capture's hold when stop-all-simulator-servers stops every device's services", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = app();
    const start = await request(server)
      .post("/tools/network-capture-start")
      .set("x-argent-session", "a")
      .send({ udid: SIM });
    expect(start.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    vi.advanceTimersByTime(60_000 + 1);
    expect((await tap(server, SIM, "b")).status).toBe(409);

    expect((await request(server).post("/tools/stop-all-simulator-servers").send({})).status).toBe(
      200
    );
    expect((await tap(server, SIM, "b")).status).toBe(200);
  });

  it("lets another session drive a new emulator on the serial of a claimed one", async () => {
    const server = app();
    emulatorBoot.id = "/avd/running/pid_100.ini";
    expect((await tap(server, EMU, "a")).status).toBe(200);
    expect((await tap(server, EMU, "b")).status).toBe(409);

    emulatorBoot.id = "/avd/running/pid_200.ini";
    expect((await tap(server, EMU, "b")).status).toBe(200);
    expect((await tap(server, EMU, "a")).status).toBe(409);
  });

  it("lets another session drive a new Chromium instance on the port of a claimed one", async () => {
    const server = app();
    browser.url = "ws://127.0.0.1:9333/devtools/browser/first";
    expect((await tap(server, CHROMIUM, "a")).status).toBe(200);
    expect((await tap(server, CHROMIUM, "b")).status).toBe(409);

    browser.url = "ws://127.0.0.1:9333/devtools/browser/second";
    expect((await tap(server, CHROMIUM, "b")).status).toBe(200);
  });

  it("lets a caller without a session drive a claimed device and claims nothing for it", async () => {
    const server = app();
    expect((await tap(server, SIM)).status).toBe(200);
    expect((await tap(server, SIM, "a")).status).toBe(200);
    const anonymous = await tap(server, SIM);
    expect(anonymous.status).toBe(200);
    expect(anonymous.body.data).toEqual({ session: null });
  });

  it("frees the device for another session after release-device", async () => {
    const server = app();
    await tap(server, SIM, "a");
    await tap(server, OTHER_SIM, "a");

    const releasedOne = await release(server, "a", SIM);
    expect(releasedOne.body.data).toEqual({ released: [SIM] });
    expect((await release(server, "a", SIM)).body.data).toEqual({ released: [] });
    expect((await tap(server, SIM, "b")).status).toBe(200);
    expect((await tap(server, OTHER_SIM, "b")).status).toBe(409);

    expect((await release(server, "a")).body.data).toEqual({ released: [OTHER_SIM] });
    expect((await tap(server, OTHER_SIM, "b")).status).toBe(200);
  });

  it("does not let release-device free another session's claim", async () => {
    const server = app();
    await tap(server, SIM, "a");
    const res = await release(server, "b", SIM);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ released: [] });
    expect((await tap(server, SIM, "b")).status).toBe(409);
  });

  it("does not let release-device end another session's WebDriver session", async () => {
    const server = app();
    const device = "webdriver-appium-abc123";
    await tap(server, device, "a");
    releaseWebDriver.mockClear();

    const res = await release(server, "b", device);

    expect(res.status).toBe(409);
    expect(res.body.error_code).toBe("DEVICE_IN_USE");
    expect(releaseWebDriver).not.toHaveBeenCalled();
    expect((await release(server, "a", device)).body.data).toEqual({ released: [device] });
  });

  it("keeps a WebDriver device for the session that opened it after its claim lapsed", async () => {
    const server = app();
    const device = "webdriver-appium-def456";
    openWebDriver.push({ id: device, openedBy: "a" });
    releaseWebDriver.mockClear();

    const refused = await release(server, "b", device);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("was opened by another Argent session");
    expect(refused.body.error).not.toContain("retry");
    expect(refused.body.error).toContain(`\`argent run release-device --udid ${device}\``);
    await tap(server, device, "b");
    expect((await release(server, "b")).body.data).toEqual({ released: [device] });
    expect(releaseWebDriver).not.toHaveBeenCalled();

    expect((await release(server, "a")).body.data).toEqual({ released: [device] });
    expect(releaseWebDriver.mock.calls[0]?.[0]).toBe(device);
  });

  it("leaves a WebDriver session opened without an Argent session open when an agent that used it ends", async () => {
    const server = app();
    const device = "webdriver-appium-789abc";
    openWebDriver.push({ id: device });
    releaseWebDriver.mockClear();
    await tap(server, device, "b");

    expect((await release(server, "b")).body.data).toEqual({ released: [device] });

    expect(releaseWebDriver).not.toHaveBeenCalled();
  });

  it("keeps the device claimed until a cancelled call has stopped", async () => {
    const server = app().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const abort = new AbortController();
    const held = fetch(`http://127.0.0.1:${port}/tools/hold`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-argent-session": "a" },
      body: JSON.stringify({ udid: SIM }),
      signal: abort.signal,
    }).catch(() => undefined);
    await vi.waitFor(async () => expect(await deviceClaims.ownerOf(SIM, "a")).toBe("this session"));
    abort.abort();
    await held;
    await new Promise((resolve) => setImmediate(resolve));

    deviceClaims.release("a");
    expect((await tap(server, SIM, "b")).status).toBe(409);
    finishHold();
    await vi.waitFor(async () => expect((await tap(server, SIM, "b")).status).toBe(200));
    server.close();
  });

  it("runs no tool for a caller without a session that hung up while other tool-servers were asked", async () => {
    let asking = (): void => {};
    const asked = new Promise<void>((resolve) => (asking = resolve));
    let finishAsking = (): void => {};
    const endCall = vi.fn();
    const spy = vi.spyOn(deviceClaims, "callWithoutSession").mockImplementation(async () => {
      asking();
      await new Promise<void>((resolve) => (finishAsking = resolve));
      return endCall;
    });
    const server = app().listen(0, "127.0.0.1");
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const hungUp = new Promise<void>((resolve) =>
        server.once("connection", (socket) => socket.once("close", () => resolve()))
      );
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const call = fetch(`http://127.0.0.1:${port}/tools/hold`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ udid: SIM }),
        signal: abort.signal,
      }).catch(() => undefined);
      await asked;
      abort.abort();
      await Promise.all([call, hungUp]);
      const runsBefore = holdRuns;
      finishAsking();
      await vi.waitFor(() =>
        expect(endCall.mock.calls.length + holdRuns).toBeGreaterThan(runsBefore)
      );
      expect(holdRuns).toBe(runsBefore);
    } finally {
      finishHold();
      spy.mockRestore();
      server.close();
    }
  });

  it("refuses release-device with an unknown key and keeps every claim", async () => {
    const server = app();
    await tap(server, SIM, "a");
    await tap(server, OTHER_SIM, "a");

    const res = await request(server)
      .post("/tools/release-device")
      .set("x-argent-session", "a")
      .send({ device_id: SIM });
    expect(res.status).toBe(400);
    expect((await tap(server, SIM, "b")).status).toBe(409);
    expect((await tap(server, OTHER_SIM, "b")).status).toBe(409);
  });

  it("matches a physical iPhone UDID in any case", async () => {
    const server = app();
    await tap(server, "00008110-001A2B3C4D5E801E", "a");
    expect((await tap(server, "00008110-001a2b3c4d5e801e", "b")).status).toBe(409);
    expect((await release(server, "a", "00008110-001a2b3c4d5e801e")).body.data).toEqual({
      released: ["00008110-001A2B3C4D5E801E"],
    });
  });

  it("asks for a session when release-device has none", async () => {
    const res = await release(app(), undefined);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("ARGENT_SESSION");
  });

  it("refuses a malformed session header", async () => {
    const res = await tap(app(), SIM, "two words");
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("x-argent-session");
  });

  describe("after another tool-server took the device", () => {
    const HAND_OVER = `Another Argent tool-server took device ${SIM} at`;
    let other: DeviceClaims | undefined;
    let dir: string | undefined;

    /** Lets another tool-server take SIM once session "a" left it idle, and keeps it there. */
    async function handOver(server: ReturnType<typeof app>): Promise<void> {
      vi.useFakeTimers({ toFake: ["Date"] });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-"));
      deviceClaims.shareAcrossServers(dir, async () => {});
      other = new DeviceClaims(
        60_000,
        () => Date.now(),
        async () => null
      );
      other.shareAcrossServers(dir, async () => {});
      expect((await tap(server, SIM, "a")).status).toBe(200);
      await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(60_000 + 1);
      const claim = await other.claim("b", [SIM]);
      expect(claim.ok).toBe(true);
      if (claim.ok) claim.done(true);
    }

    afterEach(() => {
      other?.stopSharing();
      other = undefined;
      deviceClaims.stopSharing();
      deviceClaims.handOverNote("device-logs", [SIM]);
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it("tells a refused call that reads captured data once", async () => {
      const server = app();
      await handOver(server);

      const refused = await readLogs(server);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toContain("is in use by another Argent tool-server");
      expect(refused.body.error).toContain(HAND_OVER);
      expect((await readLogs(server)).body.error).not.toContain(HAND_OVER);
    });

    it("tells a failed call that reads captured data once", async () => {
      const server = app();
      await handOver(server);
      other!.release("b");

      const failed = await readLogs(server);
      expect(failed.status).toBe(400);
      expect(failed.body.error).toContain(`No log capture runs on ${SIM}.`);
      expect(failed.body.error).toContain(HAND_OVER);
      expect((await readLogs(server)).body.error).not.toContain(HAND_OVER);
    });

    it("keeps the note when a caller hangs up before a failed read answers", async () => {
      const server = app();
      await handOver(server);
      other!.release("b");

      const listener = server.listen(0, "127.0.0.1");
      try {
        await new Promise((resolve) => listener.once("listening", resolve));
        const { port } = listener.address() as AddressInfo;
        const abort = new AbortController();
        const hungUp = new Promise<void>((resolve) =>
          listener.once("connection", (socket) => socket.once("close", () => resolve()))
        );
        const call = fetch(`http://127.0.0.1:${port}/tools/await-network-request`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-argent-session": "a" },
          body: JSON.stringify({ udid: SIM }),
          signal: abort.signal,
        }).catch(() => undefined);
        await vi.waitFor(async () =>
          expect(await deviceClaims.ownerOf(SIM, "a")).toBe("this session")
        );
        abort.abort();
        await Promise.all([call, hungUp]);
        await new Promise((resolve) => setImmediate(resolve));

        const next = await readLogs(server);
        expect(next.status).toBe(400);
        expect(next.body.error).toContain(HAND_OVER);
      } finally {
        listener.close();
      }
    });
  });
});
