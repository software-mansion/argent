/**
 * Argent Cloud Android is invitation-only: nothing about it may show unless the
 * router confirmed the key's Android grant. Leases go through the Argent Cloud
 * client (`argent-cloud acquire --platform android`), whose daemon holds them;
 * Argent connects adb, notices a lease the client gave up, and releases what it
 * no longer needs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import supertest from "supertest";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import { cloudAndroidConfig } from "../src/utils/cloud-android/config";
import { cloudAndroidAccess, forgetCloudAndroidAccess } from "../src/utils/cloud-android/access";
import { ArgentCloudCliError } from "../src/utils/cloud-android/cli";
import {
  CLOUD_ANDROID_DEVICE_ID,
  __setCloudAndroidAdbForTesting,
  __setCloudAndroidCliForTesting,
  __setCloudAndroidTimingForTesting,
  cloudAndroidLeases,
  leaseCloudAndroidEmulator,
  noteCloudAndroidCall,
  releaseCloudAndroidLeases,
  __reopenCloudAndroidForTesting,
  cloudAndroidListing,
  endedCloudAndroidSerials,
  hasHeldLease,
  type CloudAndroidAdb,
} from "../src/utils/cloud-android/leases";
import { createBootDeviceTool } from "../src/tools/devices/boot-device";
import { createHttpApp } from "../src/http";
import { startFakeCloudRouter, type FakeCloudRouter } from "./helpers/fake-cloud-router";
import { FIRST_SERIAL, fakeCloudCli, type FakeCloudCli } from "./helpers/fake-cloud-cli";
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
let client: FakeCloudCli;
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

const releases = () => client.calls.filter((c) => c.startsWith("release"));

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (e: unknown) => e
  );

beforeEach(async () => {
  savedAdbEnv = Object.fromEntries(ADB_SERVER_ENV.map((name) => [name, process.env[name]]));
  for (const name of ADB_SERVER_ENV) delete process.env[name];
  router = await startFakeCloudRouter();
  client = fakeCloudCli();
  adbCalls = [];
  adbState = "device";
  adbDialed = false;
  __setCloudAndroidAdbForTesting(fakeAdb());
  __setCloudAndroidCliForTesting(client.cli);
});

afterEach(async () => {
  await releaseCloudAndroidLeases();
  __reopenCloudAndroidForTesting();
  __setCloudAndroidAdbForTesting(null);
  __setCloudAndroidCliForTesting(null);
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
  it("releases only its own Android grant in a shared login", async () => {
    vi.stubEnv("ARGENT_USE_CLOUD_LOGIN", "1");
    const status = vi
      .spyOn(await import("../src/utils/cloud-android/cli"), "sessionAllowsAndroid")
      .mockResolvedValue(true);
    try {
      const others = [
        { lease_id: "ios-manual", platform: "ios" as const, held_here: true },
        {
          lease_id: "android-manual",
          platform: "android" as const,
          instance_id: "manual",
          adb_serial: "127.0.0.1:18000",
          held_here: true,
        },
      ];
      client.held.push(...others);
      expect((await cloudAndroidListing()).offer).toBe(true);
      const acquired = await leaseCloudAndroidEmulator({ timeoutMs: 10000 });
      expect(acquired?.serial).toBe(FIRST_SERIAL);
      await releaseCloudAndroidLeases();
      expect(releases()).toEqual(["release lease-1"]);
      expect(client.held).toEqual(others);
      expect(router.requests).toEqual([]);
    } finally {
      status.mockRestore();
      vi.unstubAllEnvs();
    }
  });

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

  it("asks the router which platforms a runner key may lease", async () => {
    useKey("paid-invited");
    expect((await cloudAndroidAccess()).granted).toBe(true);
    expect(requestsTo("/auth/login")[0]!.body).toEqual({
      api_key: "paid-invited",
      allow_android_only: true,
    });
    expect(requestsTo("/leases")[0]!.headers.authorization).toBe("Bearer token-paid-invited");

    // A runner subscription without an invitation is a refusal, not a grant.
    useKey("paid");
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: true, keyRefused: false });

    useKey("uninvited");
    expect(await cloudAndroidAccess()).toEqual({ granted: false, denied: true, keyRefused: true });
  });

  it("takes only a platforms list naming android as a grant", async () => {
    for (const body of [{ platforms: "android" }, { platforms: [] }, { leases: [] }, null]) {
      useKey("paid-invited");
      router.behavior.access = { status: 200, body };
      expect(await cloudAndroidAccess()).toEqual({
        granted: false,
        denied: false,
        keyRefused: false,
      });
    }
  });

  it("falls back to the Android-only login on a router without the platforms field", async () => {
    router.behavior.access = { status: 200, body: { leases: [] } };

    useKey("paid-invited");
    expect((await cloudAndroidAccess()).granted).toBe(false);

    useKey("invited-android-only");
    expect((await cloudAndroidAccess()).granted).toBe(true);
  });

  it("takes a refusal only with the router's own answers", async () => {
    // A gateway in front of the router answering 403 or 401.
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
    expect((await cloudAndroidAccess()).granted).toBe(false);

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

  it("shows the offer once a slow access check finishes, without waiting for it", async () => {
    useKey("paid-invited");
    router.behavior.loginDelayMs = 3_000;
    const started = Date.now();

    expect((await cloudAndroidListing()).offer).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_000);
    await new Promise((r) => setTimeout(r, 3_200));
    expect((await cloudAndroidListing()).offer).toBe(true);
  }, 10_000);
});

describe("Argent Cloud Android leases", () => {
  it("leases nothing without a confirmed grant", async () => {
    useKey("paid");

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 1_000 })).toBeNull();
    expect(client.calls).toEqual([]);
  });

  it("leases through the client and connects adb to the serial it opened", async () => {
    useKey("invited-android-only");

    const emulator = await leaseCloudAndroidEmulator({ timeoutMs: 120_000 });

    expect(emulator).toEqual({ serial: FIRST_SERIAL, instanceId: "host1/emu-1", reused: false });
    expect(adbCalls).toContain(`connect ${FIRST_SERIAL}`);
    expect(cloudAndroidLeases()).toEqual([{ serial: FIRST_SERIAL, instanceId: "host1/emu-1" }]);
    // The queue gets what the attach does not need of the boot timeout.
    expect(client.lastAcquire!.timeoutSecs).toBeGreaterThan(80);
    expect(client.lastAcquire!.timeoutSecs).toBeLessThanOrEqual(90);
  });

  it("asks once without waiting when the boot timeout leaves no room to queue", async () => {
    useKey("invited-android-only");

    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    expect(client.lastAcquire!.timeoutSecs).toBe(0);
  });

  it("reuses the held emulator unless asked for a fresh one", async () => {
    useKey("invited-android-only");
    const first = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toEqual({
      ...first,
      reused: true,
    });
    expect(client.calls.filter((c) => c === "acquire")).toHaveLength(1);

    const fresh = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }))!;
    expect(releases()).toEqual(["release lease-1"]);
    expect(fresh).toMatchObject({ instanceId: "host1/emu-2", reused: false });
  });

  it("adopts the lease a previous tool-server of the session left behind", async () => {
    client.held.push({
      lease_id: "lease-0",
      platform: "android",
      instance_id: "host1/emu-0",
      adb_serial: "127.0.0.1:15545",
      held_here: true,
    });
    adbDialed = true;
    useKey("invited-android-only");

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toEqual({
      serial: "127.0.0.1:15545",
      instanceId: "host1/emu-0",
      reused: true,
    });
    expect(client.calls).not.toContain("acquire");
  });

  it("maps the client's refusals to failures the agent can act on", async () => {
    useKey("invited-android-only");
    const cases: Array<[ArgentCloudCliError, string]> = [
      [
        new ArgentCloudCliError("no emulator became free within 90 s", "failed"),
        FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR,
      ],
      [
        new ArgentCloudCliError(
          "Your plan allows at most 1 simultaneous emulator; release one",
          "failed"
        ),
        FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR,
      ],
      [
        new ArgentCloudCliError("the Argent Cloud client is not installed", "missing"),
        FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
      ],
      [
        new ArgentCloudCliError("could not reach sim-router", "failed"),
        FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED,
      ],
    ];
    for (const [error, code] of cases) {
      client.acquire.push({ error });
      const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));
      expect(getFailureSignal(failure)?.error_code).toBe(code);
      expect((failure as Error).message).toContain(error.message);
    }
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("releases an emulator that adb cannot use", async () => {
    adbState = "unauthorized";
    useKey("invited-android-only");

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    await until(() => releases().length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("gives the lease back when the account's markers directory is not private", async () => {
    const { cloudAndroidMarkersDir } = await import("@argent/configuration-core");
    const fs = await import("node:fs");
    fs.mkdirSync(cloudAndroidMarkersDir(), { recursive: true, mode: 0o700 });
    fs.chmodSync(cloudAndroidMarkersDir(), 0o777);
    useKey("invited-android-only");

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect((failure as Error).message).toMatch(/other accounts can read or write it.*given back/);
    await until(() => releases().length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("keeps a replacement emulator when an earlier status request finishes", async () => {
    __setCloudAndroidTimingForTesting({ statusMs: 20 });
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    const snapshot = [...client.held];
    let finishStatus!: () => void;
    const statusReply = new Promise<typeof snapshot>((resolve) => {
      finishStatus = () => resolve(snapshot);
    });
    const status = vi.spyOn(client.cli, "heldAndroidLeases").mockReturnValueOnce(statusReply);
    await until(() => status.mock.calls.length > 0);
    const replacement = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }))!;

    finishStatus();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cloudAndroidLeases().map((lease) => lease.serial)).toEqual([replacement.serial]);
    expect(adbCalls).not.toContain(`disconnect ${replacement.serial}`);
  });

  it("forgets a lease the client released on its own, without releasing it", async () => {
    __setCloudAndroidTimingForTesting({ statusMs: 20 });
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;

    // An unreadable status first: the lease stays.
    client.statusError = new ArgentCloudCliError("the daemon is not responding", "failed");
    await until(() => client.calls.filter((c) => c === "status").length >= 3);
    expect(cloudAndroidLeases()).toHaveLength(1);

    // The daemon's idle release.
    client.statusError = null;
    client.held = [];
    await until(() => cloudAndroidLeases().length === 0);
    expect(releases()).toEqual([]);
    expect(adbCalls).toContain(`disconnect ${serial}`);
  });

  it("releases a held emulator once the router refuses the key", async () => {
    __setCloudAndroidTimingForTesting({ statusMs: 20 });
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    // An outage first: the lease stays.
    router.behavior.loginStatus = 503;
    forgetCloudAndroidAccess();
    await until(() => client.calls.filter((c) => c === "status").length >= 3);
    expect(cloudAndroidLeases()).toHaveLength(1);

    router.behavior.loginStatus = null;
    router.behavior.loginRefusesEveryKey = true;
    forgetCloudAndroidAccess();
    await until(() => releases().length === 1);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("keeps a held emulator when the router reads the plan as absent", async () => {
    // A dashboard outage past the router's grace window answers the same way.
    useKey("paid-invited");
    const held = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    router.behavior.access = { status: 200, body: { leases: [], platforms: ["ios"] } };
    forgetCloudAndroidAccess();

    // Its owner still gets it back, but nothing new is offered or leased.
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toEqual({
      ...held,
      reused: true,
    });
    expect((await cloudAndroidListing()).offer).toBe(false);
    expect(
      getFailureSignal(
        await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }))
      )?.error_code
    ).toBe(FAILURE_CODES.CLOUD_ANDROID_ACCESS_DENIED);
    expect(releases()).toEqual([]);
  });

  it("returns the caller's own emulator during an outage but offers nothing", async () => {
    useKey("invited-android-only");
    const held = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    router.behavior.loginStatus = 503;
    forgetCloudAndroidAccess();

    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toEqual({
      ...held,
      reused: true,
    });
    expect(await cloudAndroidListing()).toEqual({ offer: false, held: new Map() });
  });

  it("says the router could not be reached rather than answer as for an unknown id", async () => {
    useKey("invited-android-only");
    router.behavior.loginStatus = 503;

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
  });

  it("releases every lease of the session when the tool server stops", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });

    await releaseCloudAndroidLeases();

    expect(client.calls).toContain("release --all");
    expect(client.held).toEqual([]);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("runs no client command at shutdown when nothing was leased", async () => {
    useKey("invited-android-only");
    await releaseCloudAndroidLeases();
    expect(client.calls).toEqual([]);
  });
});

describe("Argent Cloud Android leases under cancellation and failures", () => {
  it("answers a cancelled call at once and gives back a grant that came back anyway", async () => {
    useKey("invited-android-only");
    client.acquire.push({ delayMs: 10_000, grantOnAbort: true });
    const controller = new AbortController();
    const boot = leaseCloudAndroidEmulator({ timeoutMs: 60_000, signal: controller.signal });
    await until(() => client.calls.includes("acquire"));

    controller.abort(new Error("cancelled"));

    await expect(boot).rejects.toThrow("cancelled");
    await until(() => releases().length === 1);
    expect(client.held).toEqual([]);
    expect(cloudAndroidLeases()).toEqual([]);
  });

  it("gives back a grant the shutdown cut short", async () => {
    useKey("invited-android-only");
    client.acquire.push({ delayMs: 10_000, grantOnAbort: true });
    const boot = failureOf(leaseCloudAndroidEmulator({ timeoutMs: 60_000 }));
    await until(() => client.calls.includes("acquire"));

    await releaseCloudAndroidLeases();

    expect(await boot).toBeInstanceOf(Error);
    expect(client.calls).toContain("release --all");
  });

  it("keeps the whole boot within its timeout", async () => {
    useKey("invited-android-only");
    client.acquire.push({ delayMs: 10_000 });
    const started = Date.now();

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 500 }));

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_NO_EMULATOR);
  });

  it("replaces a held emulator that no longer answers over adb", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    adbState = "offline";
    const fresh = leaseCloudAndroidEmulator({ timeoutMs: 30_000 });
    // The second emulator answers again.
    await until(() => releases().length === 1, 15_000);
    adbState = "device";

    expect(await fresh).toMatchObject({ instanceId: "host1/emu-2", reused: false });
  }, 20_000);

  it("keeps an unresponsive emulator when the client cannot be asked about it", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    adbState = "offline";
    client.statusError = new ArgentCloudCliError("the daemon is not responding", "failed");

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 30_000 }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_CONNECT_FAILED);
    expect(releases()).toEqual([]);
    expect(cloudAndroidLeases()).toHaveLength(1);
  }, 20_000);

  it("refuses to force a fresh emulator while another call drives the current one", async () => {
    useKey("invited-android-only");
    const { serial } = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
    const endCall = noteCloudAndroidCall(serial);

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }));

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_LEASE_IN_USE);
    expect(releases()).toEqual([]);
    endCall();
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true });
    expect(releases()).toEqual(["release lease-1"]);
  });

  it("leases nothing new while the client may still hold the previous emulator", async () => {
    useKey("invited-android-only");
    await leaseCloudAndroidEmulator({ timeoutMs: 10_000 });
    client.releaseError = new ArgentCloudCliError("could not reach sim-router", "failed");

    const failure = await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000, force: true }));
    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
    expect(
      getFailureSignal(await failureOf(leaseCloudAndroidEmulator({ timeoutMs: 10_000 })))
        ?.error_code
    ).toBe(FAILURE_CODES.CLOUD_ANDROID_ACQUIRE_FAILED);
    expect(client.calls.filter((c) => c === "acquire")).toHaveLength(1);

    client.releaseError = null;
    expect(await leaseCloudAndroidEmulator({ timeoutMs: 10_000 })).toMatchObject({
      instanceId: "host1/emu-2",
    });
    expect(client.held.map((l) => l.lease_id)).toEqual(["lease-2"]);
  });

  it("tells a later call why its emulator ended", async () => {
    useKey("invited-android-only");
    const first = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!;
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
    expect(client.calls).toEqual([]);
  });

  it("leases an emulator for an invited key", async () => {
    useKey("invited-android-only");

    const result = await bootDevice.execute({}, { udid: CLOUD_ANDROID_DEVICE_ID });

    expect(result).toMatchObject({
      platform: "android",
      serial: FIRST_SERIAL,
      booted: true,
      cloud: { instanceId: "host1/emu-1" },
    });
  });
});
