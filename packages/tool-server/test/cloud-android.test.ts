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
  __reopenCloudAndroidForTesting,
  cloudAndroidListing,
  holdCloudAndroidLease,
  endedCloudAndroidSerials,
  hasHeldLease,
  type CloudAndroidAdb,
} from "../src/utils/cloud-android/leases";
import { createBootDeviceTool } from "../src/tools/devices/boot-device";
import { createHttpApp } from "../src/http";
import { LEASE, startFakeCloudRouter, type FakeCloudRouter } from "./helpers/fake-cloud-router";
import { scopeTempHome } from "./helpers/temp-home";
import { scopeCloudMarkers } from "./helpers/cloud-markers";

// Leases write ownership markers under the Argent home.
scopeTempHome("argent-cloud-android-");
scopeCloudMarkers();

/** A developer's own adb server settings would make every lease refuse. */
const ADB_SERVER_ENV = [
  "ADB_SERVER_SOCKET",
  "ANDROID_ADB_SERVER_ADDRESS",
  "ANDROID_ADB_SERVER_PORT",
];
let savedAdbEnv: Record<string, string | undefined> = {};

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
    disconnectOrphan: async (serial) => void adbCalls.push(`disconnect-orphan ${serial}`),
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
  savedAdbEnv = Object.fromEntries(ADB_SERVER_ENV.map((name) => [name, process.env[name]]));
  for (const name of ADB_SERVER_ENV) delete process.env[name];
  router = await startFakeCloudRouter();
  adbCalls = [];
  adbState = "device";
  adbDialed = false;
  __setCloudAndroidAdbForTesting(fakeAdb());
});

afterEach(async () => {
  await releaseCloudAndroidLeases();
  __reopenCloudAndroidForTesting();
  __setCloudAndroidAdbForTesting(null);
  __setCloudAndroidTimingForTesting(null);
  delete process.env.ARGENT_CLOUD_URL;
  delete process.env.ARGENT_CLOUD_API_KEY;
  forgetCloudAndroidAccess();
  await router.close();
  for (const name of ADB_SERVER_ENV) {
    if (savedAdbEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedAdbEnv[name];
  }
});

describe("Argent Cloud Android access", () => {
  it("makes no request without a configured router and key", async () => {
    process.env.ARGENT_CLOUD_URL = router.url;
    forgetCloudAndroidAccess();

    expect(await cloudAndroidAccess()).toEqual({
      granted: false,
      denied: false,
      keyRefused: false,
    });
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
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: true, keyRefused: false });

    useKey("uninvited");
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: true, keyRefused: true });
  });

  it("takes only a literal enabled: true as a grant", async () => {
    for (const body of [{ enabled: "true" }, { enabled: 1 }, {}, null]) {
      useKey("paid-invited");
      router.behavior.access = { status: 200, body };
      expect(await cloudAndroidAccess()).toEqual({
        granted: false,
        denied: false,
        keyRefused: false,
      });
    }
  });

  it("falls back to the Android-only login on a router without /android/access", async () => {
    router.behavior.access = { status: 404, body: { error: "not found", code: "not_found" } };

    useKey("paid-invited");
    expect(await cloudAndroidAccess()).toEqual({
      granted: false,
      denied: false,
      keyRefused: false,
    });

    useKey("invited-android-only");
    expect((await cloudAndroidAccess()).granted).toBe(true);
  });

  it("takes a refusal only with the router's own codes", async () => {
    // A gateway in front of the router answering 403 or 401 without them.
    useKey("paid-invited");
    router.behavior.access = { status: 403, body: { error: "blocked by policy" } };
    expect(await cloudAndroidAccess()).toEqual({
      granted: false,
      denied: false,
      keyRefused: false,
    });

    useKey("paid-invited");
    router.behavior.access = null;
    router.behavior.loginStatus = 403;
    expect(await cloudAndroidAccess()).toEqual({
      granted: false,
      denied: false,
      keyRefused: false,
    });
  });

  it("fails closed when the router is down or unreachable", async () => {
    useKey("paid-invited");
    router.behavior.access = { status: 503, body: { error: "unavailable", code: "unavailable" } };
    expect(await cloudAndroidAccess()).toEqual({
      granted: false,
      denied: false,
      keyRefused: false,
    });

    useKey("invited-android-only");
    router.behavior.loginStatus = 503;
    expect(await cloudAndroidAccess()).toEqual({
      granted: false,
      denied: false,
      keyRefused: false,
    });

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
    // The `user@host` comment of adbkey.pub stays on this host.
    expect(asks[1]!.body).toMatchObject({
      adb_pubkey: "QUFBQQ==",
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
    // Open tunnels end with the lease, in afterEach.
    echo.close();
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
    await until(() => requestsTo("/android/release").length === 1);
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

  it("keeps the emulator through a tool call naming it that outlasts the idle release", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 100 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    let releasesDuringCall = -1;
    const slowCall = async () => {
      await new Promise((r) => setTimeout(r, 400));
      releasesDuringCall = requestsTo("/android/release").length;
      return { ok: true };
    };
    const registry = {
      getSnapshot: vi.fn(() => ({ services: new Map(), namespaces: [], tools: ["describe"] })),
      getTool: vi.fn((name: string) =>
        name === "describe"
          ? {
              id: "describe",
              inputSchema: { type: "object", properties: {} },
              services: () => ({}),
              execute: slowCall,
            }
          : undefined
      ),
      invokeTool: vi.fn(slowCall),
    } as unknown as Registry;
    const handle = createHttpApp(registry);

    const res = await supertest(handle.app).post("/tools/describe").send({ udid: serial });

    expect(res.status).toBe(200);
    expect(releasesDuringCall).toBe(0);
    await until(() => requestsTo("/android/release").length === 1);
    handle.dispose();
  });

  it("keeps the emulator while adb sends it work, whoever runs adb", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 300 });
    const sink = net.createServer((socket) => socket.resume());
    await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
    router.adbTarget = { port: (sink.address() as AddressInfo).port };
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    const adbServer = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
    adbServer.on("error", () => {});
    await until(() => requestsTo("/android/adb").length >= 1);
    // An adb OPEN message every 100 ms, as a shell running adb commands sends.
    const open = Buffer.alloc(24);
    open.writeUInt32LE(0x4e45504f, 0);
    open.writeUInt32LE((0x4e45504f ^ 0xffffffff) >>> 0, 20);
    const sender = setInterval(() => adbServer.write(open), 100);

    await new Promise((r) => setTimeout(r, 800));
    expect(requestsTo("/android/release")).toEqual([]);

    clearInterval(sender);
    await until(() => requestsTo("/android/release").length === 1);
    adbServer.destroy();
    sink.close();
  });

  it("holds the emulator while a profiler capture records, then idles out", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 100 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    const endHold = holdCloudAndroidLease(serial, { maxMs: 60_000 });

    await new Promise((r) => setTimeout(r, 400));
    expect(requestsTo("/android/release")).toEqual([]);

    endHold();
    await until(() => requestsTo("/android/release").length === 1);
  });

  it("idles out an abandoned capture once its hold runs out", async () => {
    // A capture started and never stopped, with a client keeping the tool-server up.
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 200 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    holdCloudAndroidLease(serial, { maxMs: 300 });

    await new Promise((r) => setTimeout(r, 400));
    // The hold just ran out: the idle release counts from there.
    expect(requestsTo("/android/release")).toEqual([]);
    await until(() => requestsTo("/android/release").length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("gives the lease back when the account's markers directory is not private", async () => {
    const { cloudAndroidMarkersDir } = await import("@argent/configuration-core");
    const fs = await import("node:fs");
    fs.mkdirSync(cloudAndroidMarkersDir(), { recursive: true, mode: 0o700 });
    fs.chmodSync(cloudAndroidMarkersDir(), 0o777);
    useKey("invited-android-only");

    const failure = await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }).catch((e: unknown) => e);

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect((failure as Error).message).toMatch(/other accounts can read or write it.*given back/);
    await until(() => requestsTo("/android/release").length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("releases a held emulator once the router refuses the key", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 60_000 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    // An outage first: the lease stays.
    router.behavior.loginStatus = 503;
    forgetCloudAndroidAccess();
    await until(() => requestsTo("/android/heartbeat").length >= 3);
    expect(cloudAndroidLeases()).toHaveLength(1);

    router.behavior.loginStatus = null;
    process.env.ARGENT_CLOUD_API_KEY = "invited-android-only";
    // The dashboard revoked the key: the router answers 401 authentication_failed.
    router.behavior.loginRefusesEveryKey = true;
    forgetCloudAndroidAccess();
    await until(() => requestsTo("/android/release").length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
    expect(adbCalls).toContain(`disconnect ${serial}`);
  });

  it("keeps a held emulator when the router reads the plan as absent", async () => {
    // A dashboard outage past the router's grace window answers the same way.
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 60_000 });
    useKey("paid-invited");
    const held = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    router.behavior.access = {
      status: 403,
      body: { error: "Android access is not enabled", code: "android_access_not_enabled" },
    };
    forgetCloudAndroidAccess();

    await until(() => requestsTo("/android/heartbeat").length >= 3);
    expect(cloudAndroidLeases()).toHaveLength(1);
    expect(requestsTo("/android/release")).toEqual([]);
    // Its owner still gets it back, but nothing new is offered or leased.
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toEqual({
      ...held,
      reused: true,
    });
    expect((await cloudAndroidListing()).offer).toBe(false);
    expect(
      getFailureSignal(
        await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }).catch((e: unknown) => e)
      )?.error_code
    ).toBe(FAILURE_CODES.CLOUD_ANDROID_ACCESS_DENIED);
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

describe("Argent Cloud Android leases under cancellation, deadlines and failures", () => {
  const failureOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e
    );

  it("answers a cancelled call at once and abandons its ask so the router grants nothing", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({ status: 200, body: LEASE, delayMs: 600 });
    const controller = new AbortController();
    const started = Date.now();

    const pending = failureOf(
      leaseCloudAndroidEmulator({ timeoutMs: 30_000, signal: controller.signal })
    );
    setTimeout(() => controller.abort(new Error("cancelled")), 100);

    expect(await pending).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(500);
    await until(() => router.abandonedAsks === 1);
    expect(requestsTo("/android/release")).toEqual([]);
    expect(cloudAndroidLeases()).toEqual([]);
    expect(adbCalls).toEqual([]);
  });

  it("stops asking once a queued call is cancelled", async () => {
    useKey("invited-android-only");
    router.behavior.acquireDefault = {
      status: 503,
      body: { error: "busy", code: "no_available_instance", queue_ticket: "t" },
    };
    const controller = new AbortController();
    const pending = failureOf(
      leaseCloudAndroidEmulator({ timeoutMs: 60_000, signal: controller.signal })
    );
    await until(() => requestsTo("/android/acquire").length >= 1);
    controller.abort(new Error("cancelled"));
    await pending;
    const asked = requestsTo("/android/acquire").length;

    await new Promise((r) => setTimeout(r, 1_500));
    expect(requestsTo("/android/acquire")).toHaveLength(asked);
  });

  it("backs off when the router answers the queue at once", async () => {
    useKey("invited-android-only");
    router.behavior.acquireDefault = {
      status: 429,
      body: { error: "at limit", code: "instance_limit_reached", instance_limit: 1 },
    };

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 8_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR);
    expect((failure as Error).message).toMatch(/holds the 1 Android emulator its plan allows/);
    // 1 s, 2 s, 4 s, then the deadline: a handful of asks, not one per round trip.
    const asks = requestsTo("/android/acquire").map((r) => r.at);
    expect(asks.length).toBeLessThanOrEqual(5);
    expect(asks.length).toBeGreaterThanOrEqual(3);
    // Each pause is about twice the one before.
    expect(asks[2]! - asks[1]!).toBeGreaterThan(1.6 * (asks[1]! - asks[0]!));
  }, 12_000);

  it("keeps the whole boot within its timeout and abandons the ask at the deadline", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({ status: 200, body: LEASE, delayMs: 2_500 });
    const started = Date.now();

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 1_500 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR);
    expect(Date.now() - started).toBeLessThan(2_000);
    await until(() => router.abandonedAsks === 1);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("gives the attach only what is left of the boot timeout", async () => {
    useKey("invited-android-only");
    adbState = "offline";
    const started = Date.now();

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 3_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect(Date.now() - started).toBeLessThan(3_500);
    await until(() => requestsTo("/android/release").length === 1);
  });

  it("gives up after a few refused tunnels and names the router's reason", async () => {
    useKey("invited-android-only");
    // adb dials the loopback port, which opens one tunnel per connection.
    __setCloudAndroidAdbForTesting({
      ...fakeAdb(),
      connect: async (serial) => {
        const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
        socket.on("error", () => {});
        socket.on("close", () => socket.destroy());
      },
      state: async () => "offline",
    });
    router.behavior.adbRefusal = {
      status: 502,
      body: { error: "tunnel timed out", code: "tunnel_timeout" },
    };
    const started = Date.now();

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 60_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect((failure as Error).message).toMatch(/HTTP 502: tunnel timed out/);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(requestsTo("/android/adb").length).toBeLessThanOrEqual(4);
    await until(() => requestsTo("/android/release").length === 1);
  }, 15_000);

  /** adb dialing the loopback port: each dial opens one tunnel. */
  const dialingAdb = (state: () => string | null) => ({
    ...fakeAdb(),
    connect: async (serial: string) => {
      adbCalls.push(`connect ${serial}`);
      const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
      socket.on("error", () => {});
      socket.on("close", () => socket.destroy());
    },
    state: async () => state(),
  });

  /** Waits for the tunnel the attach opened, so a refusal set next hits a later one. */
  const tunnelOpened = async () => {
    await until(() => requestsTo("/android/adb").length >= 1);
    await new Promise((r) => setTimeout(r, 100));
  };

  it("fails the attach with the reason once the router confirms the lease is gone", async () => {
    useKey("invited-android-only");
    __setCloudAndroidAdbForTesting(dialingAdb(() => "offline"));
    router.behavior.adbRefusal = {
      status: 404,
      body: { error: "lease not found", code: "lease_not_found" },
    };
    router.behavior.heartbeat = {
      status: 404,
      body: { error: "lease not found", code: "lease_not_found" },
    };
    const started = Date.now();

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 60_000 }));

    expect((failure as Error).message).toMatch(
      /released while Argent connected to it: the router no longer holds the lease/
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(requestsTo("/android/adb")).toHaveLength(1);
  }, 15_000);

  it("recovers from one refused tunnel once adb dials again", async () => {
    // The reported failure: a 401 on one tunnel, then a dropped adb connection.
    __setCloudAndroidTimingForTesting({ heartbeatMs: 50, idleMs: 60_000 });
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    router.adbTarget = { port: (echo.address() as AddressInfo).port };
    let online = true;
    __setCloudAndroidAdbForTesting(dialingAdb(() => (online ? "device" : "offline")));
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    await tunnelOpened();
    const tunnels = () => requestsTo("/android/adb").length;

    router.behavior.adbRefusal = {
      status: 401,
      body: { error: "invalid or expired token", code: "invalid_token" },
      times: 1,
    };
    online = false;
    const before = tunnels();
    await until(() => tunnels() >= before + 2);
    online = true;

    // The router is asked again, and boot-device hands back a working emulator.
    expect(requestsTo("/auth/login").length).toBeGreaterThanOrEqual(2);
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toMatchObject({
      serial,
      reused: true,
    });
    expect(requestsTo("/android/release")).toEqual([]);
    // Open tunnels end with the lease, in afterEach.
    echo.close();
  });

  it("keeps a lease whose tunnel the router briefly did not know", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 60_000, idleMs: 60_000 });
    let online = true;
    __setCloudAndroidAdbForTesting(dialingAdb(() => (online ? "device" : "offline")));
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    router.behavior.adbRefusal = {
      status: 404,
      body: { error: "lease not found", code: "lease_not_found" },
      times: 1,
    };
    online = false;
    const { serial } = cloudAndroidLeases()[0]!;
    const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
    socket.on("error", () => {});

    // The refusal has the lease checked: the heartbeat says it is held.
    await until(() => requestsTo("/android/heartbeat").length === 1);
    online = true;
    expect(cloudAndroidLeases()).toHaveLength(1);
    expect(requestsTo("/android/release")).toEqual([]);
  });

  it("pauses tunnels after a run of refusals, then tries again", async () => {
    __setCloudAndroidTimingForTesting({ cooldownMs: 400, unusableMs: 60_000 });
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    router.adbTarget = { port: (echo.address() as AddressInfo).port };
    __setCloudAndroidAdbForTesting(dialingAdb(() => "device"));
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    await tunnelOpened();
    router.behavior.adbRefusal = { status: 502, body: { error: "busy", code: "tunnel_timeout" } };
    const dial = () => {
      const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
      socket.on("error", () => {});
      return new Promise<void>((resolve) => socket.on("close", () => resolve()));
    };
    for (let i = 0; i < 3; i++) await dial();
    const refused = requestsTo("/android/adb").length;

    await dial();
    expect(requestsTo("/android/adb")).toHaveLength(refused);
    await new Promise((r) => setTimeout(r, 450));
    await dial();
    expect(requestsTo("/android/adb")).toHaveLength(refused + 1);
    // Open tunnels end with the lease, in afterEach.
    echo.close();
  });

  it("releases an emulator the router stopped opening tunnels for", async () => {
    __setCloudAndroidTimingForTesting({ cooldownMs: 0, unusableMs: 200 });
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    router.adbTarget = { port: (echo.address() as AddressInfo).port };
    __setCloudAndroidAdbForTesting(dialingAdb(() => "device"));
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    await tunnelOpened();
    router.behavior.adbRefusal = { status: 502, body: { error: "busy", code: "tunnel_timeout" } };
    const dial = () => {
      const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
      socket.on("error", () => {});
      return new Promise<void>((resolve) => socket.on("close", () => resolve()));
    };

    await dial();
    await new Promise((r) => setTimeout(r, 250));
    await dial();
    await dial();

    await until(() => requestsTo("/android/release").length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
    // Open tunnels end with the lease, in afterEach.
    echo.close();
  });

  it("replaces a held emulator that no longer answers over adb", async () => {
    useKey("invited-android-only");
    const first = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    adbState = "offline";
    router.behavior.acquire.push({ status: 200, body: { ...LEASE, lease_id: "lease-2" } });
    const second = leaseCloudAndroidEmulator({ timeoutMs: 30_000 });
    await until(() => requestsTo("/android/release").length === 1, 15_000);
    adbState = "device";

    expect(await second).toMatchObject({ reused: false });
    expect((await second)!.serial).not.toBe(first.serial);
    expect(requestsTo("/android/release")[0]!.headers["x-android-lease-id"]).toBe("lease-1");
  }, 20_000);

  it("leaves the current emulator alone when force is cancelled while it prepares", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    const controller = new AbortController();
    __setCloudAndroidAdbForTesting({
      ...fakeAdb(),
      readPublicKey: async () => {
        controller.abort(new Error("cancelled"));
        return "QUFBQQ== user@host";
      },
    });

    await failureOf(
      leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true, signal: controller.signal })
    );

    expect(requestsTo("/android/release")).toEqual([]);
    expect(cloudAndroidLeases()).toHaveLength(1);
  });

  it("refuses force when a call starts on the current emulator while it prepares", async () => {
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    let endCall = () => {};
    __setCloudAndroidAdbForTesting({
      ...fakeAdb(),
      readPublicKey: async () => {
        endCall = noteCloudAndroidCall(serial);
        return "QUFBQQ== user@host";
      },
    });

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_LEASE_IN_USE);
    expect(requestsTo("/android/release")).toEqual([]);
    endCall();
  });

  it("refuses to force a fresh emulator while another call drives the current one", async () => {
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    const endCall = noteCloudAndroidCall(serial);

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_LEASE_IN_USE);
    expect(requestsTo("/android/release")).toEqual([]);
    endCall();
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true });
    expect(requestsTo("/android/release")).toHaveLength(1);
  });

  it("shows the offer once a slow access check finishes, without waiting for it", async () => {
    useKey("paid-invited");
    router.behavior.loginDelayMs = 3_000;
    const started = Date.now();

    expect((await cloudAndroidListing()).offer).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
    await new Promise((r) => setTimeout(r, 3_200));
    expect((await cloudAndroidListing()).offer).toBe(true);
  }, 10_000);

  it("reports an outage during a re-login as unreachable, not as a refused key", async () => {
    useKey("invited-android-only");
    await cloudAndroidAccess();
    router.behavior.acquire.push({
      status: 401,
      body: { error: "expired", code: "invalid_token" },
    });
    router.behavior.loginStatus = 503;

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
  });

  it("returns the caller's own emulator during an outage but offers nothing", async () => {
    useKey("invited-android-only");
    const first = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    router.behavior.loginStatus = 503;
    forgetCloudAndroidAccess();

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 2_000 })).toEqual({
      ...first,
      reused: true,
    });
    expect(await cloudAndroidListing()).toEqual({ offer: false, held: new Map() });
    expect(requestsTo("/android/acquire")).toHaveLength(1);
  });

  it("leaves the current emulator alone when a cancelled force never ran", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await failureOf(
      leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true, signal: controller.signal })
    );

    expect(requestsTo("/android/release")).toEqual([]);
    expect(cloudAndroidLeases()).toHaveLength(1);
  });

  it("answers a short boot behind a long one on time, and never runs it later", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({ status: 200, body: LEASE, delayMs: 1_200 });
    const first = leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    await until(() => requestsTo("/android/acquire").length === 1);
    const started = Date.now();

    const second = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 300, force: true }));

    expect(getFailureSignal(second)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR);
    expect(Date.now() - started).toBeLessThan(700);
    expect((await first)!.reused).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(requestsTo("/android/acquire")).toHaveLength(1);
    expect(requestsTo("/android/release")).toEqual([]);
    expect(cloudAndroidLeases()).toHaveLength(1);
  });

  it("answers as without a grant when the boot times out before access is known", async () => {
    useKey("invited-android-only");
    router.behavior.loginDelayMs = 2_000;
    const started = Date.now();

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 300 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(700);
    expect(requestsTo("/android/acquire")).toEqual([]);
  });

  it("strips the adbkey.pub comment before it leaves the host", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    expect(requestsTo("/android/acquire")[0]!.body).toMatchObject({ adb_pubkey: "QUFBQQ==" });
  });

  it("sends the release at shutdown without waiting for adb", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    __setCloudAndroidAdbForTesting({ ...fakeAdb(), disconnect: () => new Promise(() => {}) });
    const started = Date.now();

    await releaseCloudAndroidLeases();

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(requestsTo("/android/release")).toHaveLength(1);
  });

  it("abandons an ask still queued when the tool server stops", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({ status: 200, body: LEASE, delayMs: 300 });
    const pending = failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));
    await until(() => requestsTo("/android/acquire").length === 1);

    await releaseCloudAndroidLeases();

    expect(await pending).toBeInstanceOf(Error);
    await until(() => router.abandonedAsks === 1);
    expect(hasHeldLease()).toBe(false);
    // Nothing new is leased after a stop.
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 1_000 })).toBeNull();
  });

  it("keeps each caller's emulators to that caller", async () => {
    useKey("invited-android-only");
    const mine = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    useKey("paid-invited");
    expect(cloudAndroidLeases()).toEqual([]);
    expect(hasHeldLease()).toBe(true);
    const theirs = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }))!;
    expect(theirs.reused).toBe(false);
    expect(theirs.serial).not.toBe(mine.serial);
    // Neither the reuse nor the force touched the other caller's lease.
    expect(requestsTo("/android/release")).toEqual([]);

    useKey("invited-android-only");
    expect(cloudAndroidLeases()).toEqual([{ serial: mine.serial, instanceId: "host1/emu-1" }]);
  });
});

describe("Argent Cloud Android leases through router outages", () => {
  const failureOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e
    );
  const dialingAdb = (state: () => string | null) => ({
    ...fakeAdb(),
    connect: async (serial: string) => {
      adbCalls.push(`connect ${serial}`);
      const socket = net.connect(Number(serial.split(":")[1]), "127.0.0.1");
      socket.on("error", () => {});
      socket.on("close", () => socket.destroy());
    },
    state: async () => state(),
  });

  it("keeps the emulator while the router cannot be reached, however long adb redials", async () => {
    // The reported outage: every tunnel and request fails at the network level.
    __setCloudAndroidTimingForTesting({
      heartbeatMs: 20,
      idleMs: 60_000,
      cooldownMs: 0,
      unusableMs: 100,
    });
    const echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    router.adbTarget = { port: (echo.address() as AddressInfo).port };
    let online = true;
    __setCloudAndroidAdbForTesting(dialingAdb(() => (online ? "device" : "offline")));
    useKey("invited-android-only");
    const held = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    await until(() => requestsTo("/android/adb").length >= 1);

    online = false;
    router.behavior.adbReset = true;
    router.behavior.loginStatus = 503;
    router.behavior.heartbeat = { status: 503, body: { error: "unavailable" } };
    forgetCloudAndroidAccess();
    // adb redials a dropped network device on its own, well past the minute.
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((resolve) => {
        const socket = net.connect(Number(held.serial.split(":")[1]), "127.0.0.1");
        socket.on("error", () => {});
        socket.on("close", () => resolve());
      });
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(requestsTo("/android/adb").length).toBeGreaterThanOrEqual(8);
    expect(cloudAndroidLeases()).toHaveLength(1);
    expect(requestsTo("/android/release")).toEqual([]);

    // The router is back: the same emulator answers again, and nothing new is leased.
    router.behavior.adbReset = false;
    router.behavior.loginStatus = null;
    router.behavior.heartbeat = { status: 204, body: null };
    online = true;
    forgetCloudAndroidAccess();
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toEqual({
      ...held,
      reused: true,
    });
    expect(requestsTo("/android/acquire")).toHaveLength(1);
    echo.close();
  }, 15_000);

  it("keeps an unresponsive emulator when boot-device cannot ask the router about it", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    adbState = "offline";
    router.behavior.loginStatus = 503;
    router.behavior.heartbeat = { status: 503, body: { error: "unavailable" } };
    forgetCloudAndroidAccess();

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 30_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect((failure as Error).message).toMatch(/Argent keeps the lease/);
    expect(cloudAndroidLeases()).toHaveLength(1);
    expect(requestsTo("/android/release")).toEqual([]);
    expect(requestsTo("/android/acquire")).toHaveLength(1);
  }, 20_000);

  it("keeps an unresponsive emulator when only the router's heartbeat goes unanswered", async () => {
    // The grant is still cached as confirmed: only the lease check fails.
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    adbState = "offline";
    router.behavior.heartbeat = { status: 503, body: { error: "unavailable" } };

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 30_000 }));

    expect((failure as Error).message).toMatch(/Argent keeps the lease/);
    expect(cloudAndroidLeases()).toHaveLength(1);
    expect(requestsTo("/android/release")).toEqual([]);
    expect(requestsTo("/android/acquire")).toHaveLength(1);
  }, 20_000);

  it("leases nothing new after an idle release the router did not confirm", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 50, releaseRetryMs: 60_000 });
    useKey("invited-android-only");
    // Set before the lease: on a slow machine the 50 ms idle release can come first.
    router.behavior.release = { status: 503, body: { error: "unavailable" } };
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    await until(
      () => cloudAndroidLeases().length === 0 && requestsTo("/android/release").length >= 1
    );

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
    expect((failure as Error).message).toMatch(/release an earlier emulator first/);
    expect(requestsTo("/android/acquire")).toHaveLength(1);
  });

  it("leases nothing new while the router has not yet answered an idle release", async () => {
    __setCloudAndroidTimingForTesting({ heartbeatMs: 20, idleMs: 50, releaseRetryMs: 60_000 });
    useKey("invited-android-only");
    router.behavior.release = { status: 503, body: { error: "unavailable" }, delayMs: 300 };
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    // The lease has ended here, but the router's answer is still on its way.
    await until(
      () => cloudAndroidLeases().length === 0 && requestsTo("/android/release").length === 1
    );

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
    expect(requestsTo("/android/acquire")).toHaveLength(1);
  });

  it("never replaces an unresponsive emulator under a running call", async () => {
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    const endCall = noteCloudAndroidCall(serial);
    adbState = "offline";

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 30_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_LEASE_IN_USE);
    expect(requestsTo("/android/release")).toEqual([]);
    endCall();
  }, 20_000);

  it("leases nothing new while the router may still bill the previous emulator", async () => {
    __setCloudAndroidTimingForTesting({ releaseRetryMs: 50 });
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    router.behavior.release = { status: 503, body: { error: "unavailable" } };

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
    expect(requestsTo("/android/acquire")).toHaveLength(1);
    // The release keeps being tried, and once the router takes it, leasing works again.
    await until(() => requestsTo("/android/release").length >= 3);
    router.behavior.release = null;
    await until(() => !hasHeldLease());
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toMatchObject({ reused: false });
    expect(requestsTo("/android/acquire")).toHaveLength(2);
  });

  it("releases a grant whose answer was still arriving when the call was cancelled", async () => {
    useKey("invited-android-only");
    router.behavior.acquire.push({ status: 200, body: LEASE, bodyDelayMs: 300 });
    const controller = new AbortController();
    const pending = failureOf(
      leaseCloudAndroidEmulator({ timeoutMs: 10_000, signal: controller.signal })
    );
    await until(() => requestsTo("/android/acquire").length === 1);
    await new Promise((r) => setTimeout(r, 100));
    controller.abort(new Error("cancelled"));

    expect(await pending).toBeInstanceOf(Error);
    await until(() => requestsTo("/android/release").length === 1);
    expect(requestsTo("/android/release")[0]!.headers["x-android-lease-id"]).toBe("lease-1");
  });

  it("says the router could not be reached rather than answer as for an unknown id", async () => {
    useKey("invited-android-only");
    router.behavior.loginStatus = 503;

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
    expect((failure as Error).message).toMatch(/could not be reached/);
  });

  it("tells a later call why its emulator ended", async () => {
    useKey("invited-android-only");
    const first = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    router.behavior.acquire.push({ status: 200, body: { ...LEASE, lease_id: "lease-2" } });
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true });
    const registry = {
      getSnapshot: vi.fn(() => ({ services: new Map(), namespaces: [], tools: ["describe"] })),
      getTool: vi.fn(() => ({ id: "describe", inputSchema: { type: "object", properties: {} } })),
      invokeTool: vi.fn(async () => ({ ok: true })),
    } as unknown as Registry;
    const handle = createHttpApp(registry);

    const res = await supertest(handle.app).post("/tools/describe").send({ udid: first.serial });

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/was an Argent Cloud emulator.*replaced by a fresh lease/);
    handle.dispose();
  });

  it("disconnects and forgets a serial whose tool-server died", async () => {
    const { cloudAndroidMarkerFile, prepareCloudAndroidMarkersDir } =
      await import("@argent/configuration-core");
    const fs = await import("node:fs");
    prepareCloudAndroidMarkersDir();
    const file = cloudAndroidMarkerFile("127.0.0.1:10003");
    fs.writeFileSync(
      file,
      JSON.stringify({ serial: "127.0.0.1:10003", pid: process.ppid, lease: "x" })
    );
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(file, old, old);

    endedCloudAndroidSerials([]);

    await until(() => !fs.existsSync(file));
    expect(adbCalls).toContain("disconnect-orphan 127.0.0.1:10003");
  });

  it("sees a lease another tool-server of this user holds", async () => {
    const { cloudAndroidMarkerFile, prepareCloudAndroidMarkersDir } =
      await import("@argent/configuration-core");
    const fs = await import("node:fs");
    expect(hasHeldLease()).toBe(false);
    prepareCloudAndroidMarkersDir();
    fs.writeFileSync(
      cloudAndroidMarkerFile("127.0.0.1:10004"),
      JSON.stringify({ serial: "127.0.0.1:10004", pid: process.ppid, lease: "x" })
    );

    expect(hasHeldLease()).toBe(true);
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
