/**
 * Argent Cloud Android is invitation-only: nothing about it may show unless the
 * router confirmed the key's Android grant, and a lease, which bills per
 * started minute, must end when nothing uses it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import supertest from "supertest";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { cloudAndroidConfig } from "../src/utils/cloud-android/config";
import { cloudAndroidAccess, forgetCloudAndroidAccess } from "../src/utils/cloud-android/access";
import {
  CLOUD_ANDROID_DEVICE_ID,
  __setCloudAndroidAdbForTesting,
  __setCloudAndroidTimingForTesting,
  cloudAndroidLeases,
  leaseCloudAndroidEmulator,
  noteCloudAndroidCall,
  releaseCloudAndroidLeases,
  type CloudAndroidAdb,
} from "../src/utils/cloud-android/leases";
import { createBootDeviceTool } from "../src/tools/devices/boot-device";
import { createHttpApp } from "../src/http";
import { startFakeCloudRouter, type FakeCloudRouter } from "./helpers/fake-cloud-router";

let router: FakeCloudRouter;
let adbCalls: string[];
/** What `adb devices` says once adb dialed the serial; before that it is not listed. */
let adbState: string;
let adbDialed: boolean;

function fakeAdb(): CloudAndroidAdb {
  return {
    readPublicKey: async () => "QUFBQQ== user@host",
    connect: async (serial) => {
      adbCalls.push(`connect ${serial}`);
      adbDialed = true;
    },
    disconnect: async (serial) => {
      adbCalls.push(`disconnect ${serial}`);
      adbDialed = false;
    },
    state: async () => (adbDialed ? adbState : null),
    bootCompleted: async () => true,
  };
}

function useKey(key: string): void {
  process.env.ARGENT_CLOUD_URL = router.url;
  process.env.ARGENT_CLOUD_API_KEY = key;
  forgetCloudAndroidAccess();
}

function requestsTo(path: string) {
  return router.requests.filter((r) => r.path === path);
}

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  router = await startFakeCloudRouter();
  adbCalls = [];
  adbState = "device";
  adbDialed = false;
  __setCloudAndroidAdbForTesting(fakeAdb());
});

afterEach(async () => {
  await releaseCloudAndroidLeases();
  __setCloudAndroidAdbForTesting(null);
  __setCloudAndroidTimingForTesting(null);
  delete process.env.ARGENT_CLOUD_URL;
  delete process.env.ARGENT_CLOUD_API_KEY;
  forgetCloudAndroidAccess();
  await router.close();
});

describe("Argent Cloud Android access", () => {
  it("makes no request without a configured router and key", async () => {
    process.env.ARGENT_CLOUD_URL = router.url;
    forgetCloudAndroidAccess();

    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: false });
    expect(router.requests).toEqual([]);
  });

  it("asks the router about a runner key's Android grant", async () => {
    useKey("paid-invited");
    expect((await cloudAndroidAccess()).granted).toBe(true);
    expect(requestsTo("/auth/login")[0]!.body).toEqual({
      api_key: "paid-invited",
      allow_android_only: true,
    });
    expect(requestsTo("/android/access")[0]!.headers.authorization).toBe(
      "Bearer token-paid-invited"
    );

    // A runner subscription without an invitation is a refusal, not a grant.
    useKey("paid");
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: true });

    useKey("uninvited");
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: true });
  });

  it("takes only a literal enabled: true as a grant", async () => {
    for (const body of [{ enabled: "true" }, { enabled: 1 }, {}, null]) {
      useKey("paid-invited");
      router.behavior.access = { status: 200, body };
      expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: false });
    }
  });

  it("falls back to the Android-only login on a router without /android/access", async () => {
    router.behavior.access = { status: 404, body: { error: "not found", code: "not_found" } };

    useKey("paid-invited");
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: false });

    useKey("invited-android-only");
    expect((await cloudAndroidAccess()).granted).toBe(true);
  });

  it("fails closed when the router is down or unreachable", async () => {
    useKey("paid-invited");
    router.behavior.access = { status: 503, body: { error: "unavailable", code: "unavailable" } };
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: false });

    useKey("invited-android-only");
    router.behavior.loginStatus = 503;
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: false });

    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    process.env.ARGENT_CLOUD_URL = `http://127.0.0.1:${port}`;
    forgetCloudAndroidAccess();
    expect((await cloudAndroidAccess()).granted).toBe(false);
  });

  it("never sends the key unencrypted off this host", () => {
    expect(
      cloudAndroidConfig({
        ARGENT_CLOUD_URL: "http://cloud.example.com",
        ARGENT_CLOUD_API_KEY: "k",
      })
    ).toBeNull();
    expect(
      cloudAndroidConfig({
        ARGENT_CLOUD_URL: "https://cloud.example.com/",
        ARGENT_CLOUD_API_KEY: "k",
      })
    ).toEqual({ baseUrl: "https://cloud.example.com", apiKey: "k" });
  });
});

describe("Argent Cloud Android leases", () => {
  it("leases nothing without a confirmed grant", async () => {
    useKey("paid");

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 1_000 })).toBeNull();
    expect(requestsTo("/android/acquire")).toEqual([]);
  });

  it("keeps its place in the queue and connects adb to the leased emulator", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({
      status: 503,
      body: { error: "busy", code: "no_available_instance", queue_ticket: "ticket-1" },
    });

    const emulator = await leaseCloudAndroidEmulator({ timeoutMs: 60_000 });

    expect(emulator).toMatchObject({ instanceId: "host1/emu-1", reused: false });
    expect(emulator!.serial).toMatch(/^127\.0\.0\.1:\d+$/);
    const asks = requestsTo("/android/acquire");
    expect(asks).toHaveLength(2);
    expect(asks[1]!.body).toMatchObject({
      adb_pubkey: "QUFBQQ== user@host",
      queue_ticket: "ticket-1",
    });
    expect(asks[1]!.headers.authorization).toBe("Bearer token-android");
    expect(adbCalls).toContain(`connect ${emulator!.serial}`);
    expect(cloudAndroidLeases()).toEqual([{ serial: emulator!.serial, instanceId: "host1/emu-1" }]);
  });

  it("tunnels adb connections to the emulator through the router", async () => {
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    router.adbTarget = { port: (echo.address() as AddressInfo).port };
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1", () => {
        socket.write("CNXN");
      });
      socket.once("data", (data) => {
        resolve(data.toString());
        socket.destroy();
      });
      socket.on("error", reject);
    });

    expect(reply).toBe("CNXN");
    const upgrade = requestsTo("/android/adb")[0]!;
    expect(upgrade.headers.authorization).toBe("Bearer token-android");
    expect(upgrade.headers["x-android-lease-id"]).toBe("lease-1");
    await new Promise<void>((resolve) => echo.close(() => resolve()));
  });

  it("reuses the held emulator unless asked for a fresh one", async () => {
    useKey("invited-android-only");
    const first = await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    const again = await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    expect(again).toEqual({ ...first, reused: true });
    expect(requestsTo("/android/acquire")).toHaveLength(1);

    await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true });
    expect(requestsTo("/android/release")).toHaveLength(1);
    expect(requestsTo("/android/acquire")).toHaveLength(2);
  });

  it("reports a refused grant without leasing", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({
      status: 403,
      body: { error: "Android access is not enabled", code: "android_access_not_enabled" },
    });

    const failure = await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }).catch((e: unknown) => e);

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACCESS_DENIED);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("releases an emulator that adb cannot use", async () => {
    useKey("invited-android-only");
    adbState = "unauthorized";

    const failure = await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }).catch((e: unknown) => e);

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect(requestsTo("/android/release")[0]!.headers["x-android-lease-id"]).toBe("lease-1");
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("heartbeats while a call runs and releases once the emulator idles", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 100 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    const endCall = noteCloudAndroidCall(serial);
    await until(() => requestsTo("/android/heartbeat").length >= 8);
    expect(requestsTo("/android/release")).toEqual([]);

    endCall();
    await until(() => requestsTo("/android/release").length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
    expect(adbCalls).toContain(`disconnect ${serial}`);
  });

  it("keeps the emulator through a tool call that outlasts the idle release", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 100 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    let releasesDuringCall = -1;
    const slowTool = async () => {
      await new Promise((r) => setTimeout(r, 400));
      releasesDuringCall = requestsTo("/android/release").length;
      return { ok: true };
    };
    const registry = {
      getSnapshot: vi.fn(() => ({ services: new Map(), namespaces: [], tools: ["slow-tool"] })),
      getTool: vi.fn((name: string) =>
        name === "slow-tool"
          ? {
              id: "slow-tool",
              inputSchema: { type: "object", properties: {} },
              services: () => ({}),
              execute: slowTool,
            }
          : undefined
      ),
      invokeTool: vi.fn(slowTool),
    } as unknown as Registry;
    const handle = createHttpApp(registry);

    const res = await supertest(handle.app).post("/tools/slow-tool").send({ udid: serial });

    expect(res.status).toBe(200);
    expect(releasesDuringCall).toBe(0);
    await until(() => requestsTo("/android/release").length === 1);
    handle.dispose();
  });

  it("releases the emulator once the router refuses the grant, but not during an outage", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 60_000 });
    useKey("paid-invited");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    router.behavior.access = { status: 503, body: { error: "unavailable", code: "unavailable" } };
    forgetCloudAndroidAccess();
    await until(() => requestsTo("/android/heartbeat").length >= 3);
    expect(cloudAndroidLeases()).toHaveLength(1);

    router.behavior.access = {
      status: 403,
      body: { error: "Android access is not enabled", code: "android_access_not_enabled" },
    };
    forgetCloudAndroidAccess();
    await until(() => cloudAndroidLeases().length === 0);
    expect(requestsTo("/android/release")).toHaveLength(1);
    expect(adbCalls).toContain(`disconnect ${serial}`);
  });

  it("drops a lease the router no longer holds without releasing it", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 60_000 });
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    router.behavior.heartbeat = {
      status: 404,
      body: { error: "lease not found", code: "lease_not_found" },
    };

    await until(() => cloudAndroidLeases().length === 0);
    expect(requestsTo("/android/release")).toEqual([]);
  });

  it("releases every lease when the tool server stops", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    await releaseCloudAndroidLeases();

    expect(requestsTo("/android/release")).toHaveLength(1);
    expect(cloudAndroidLeases()).toEqual([]);
  });
});

describe("boot-device with the Argent Cloud Android id", () => {
  const bootDevice = createBootDeviceTool({} as Registry);

  it("answers as for any unknown id without a confirmed grant", async () => {
    useKey("paid");

    const answer = async (udid: string) => {
      const failure = await bootDevice.execute({}, { udid }).catch((e: unknown) => e as Error);
      expect(failure).toBeInstanceOf(Error);
      return (failure as Error).message.replaceAll(udid, "<udid>");
    };

    expect(await answer(CLOUD_ANDROID_DEVICE_ID)).toBe(await answer("unknown-device:android"));
    expect(requestsTo("/android/acquire")).toEqual([]);
  });

  it("leases an emulator for an invited key", async () => {
    useKey("invited-android-only");

    const result = await bootDevice.execute({}, { udid: CLOUD_ANDROID_DEVICE_ID });

    expect(result).toMatchObject({
      platform: "android",
      booted: true,
      cloud: { instanceId: "host1/emu-1" },
    });
  });
});
