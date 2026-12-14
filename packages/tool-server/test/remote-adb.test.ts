import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { RemoteAdbCloud, RemoteAdbInstance } from "../src/utils/remote-adb/adapter";
import type { RemoteAdb } from "../src/utils/remote-adb/connection";
import {
  __resetRemoteAdbForTesting,
  __setRemoteAdbForTesting,
  bootRemoteAdbDevice,
  endedRemoteAdbReason,
  noteRemoteAdbCall,
  releaseRemoteAdbLeases,
  remoteAdbSerialsHeldBy,
  stopReleasedRemoteAdbDevice,
} from "../src/utils/remote-adb/leases";
import { scopeCloudMarkers } from "./helpers/cloud-markers";

scopeCloudMarkers();

interface FakeCloud extends RemoteAdbCloud {
  calls: string[];
  live: Map<string, RemoteAdbInstance>;
  leftOver: RemoteAdbInstance[];
  isConfigured: boolean;
}

function fakeCloud(): FakeCloud {
  let next = 0;
  const cloud: FakeCloud = {
    id: "fakecloud",
    label: "Fake Cloud",
    targetName: "target",
    setupHint: "Set FAKE_TOKEN.",
    calls: [],
    live: new Map(),
    leftOver: [],
    isConfigured: true,
    capture: () => {},
    configured: () => cloud.isConfigured,
    targets: async () => [{ id: "phone", name: "Phone" }],
    async start(target, name) {
      const instance = { id: `i-${++next}`, name };
      cloud.calls.push(`start ${target}`);
      cloud.live.set(instance.id, instance);
      return instance;
    },
    connect: async (instance) => `127.0.0.1:${40000 + Number(instance.id.slice(2))}`,
    status: async (instance) => (cloud.live.has(instance.id) ? "running" : "gone"),
    running: async () => [...cloud.live.values(), ...cloud.leftOver],
    async stop(instance) {
      cloud.calls.push(`stop ${instance.id}`);
      cloud.live.delete(instance.id);
    },
  };
  return cloud;
}

function fakeAdb(): RemoteAdb {
  const connected = new Set<string>();
  return {
    readPublicKey: async () => "key",
    connect: async (serial) => void connected.add(serial),
    disconnect: async (serial) => void connected.delete(serial),
    state: async (serial) => (connected.has(serial) ? "device" : null),
    bootCompleted: async () => true,
    disconnectOrphan: async () => {},
  };
}

async function until(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const boot = (options: { force?: boolean } = {}) =>
  bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, ...options });

let cloud: FakeCloud;

beforeEach(() => {
  cloud = fakeCloud();
  __setRemoteAdbForTesting({ adb: fakeAdb(), clouds: [cloud] });
});

afterEach(async () => {
  await releaseRemoteAdbLeases();
  __resetRemoteAdbForTesting();
  __setRemoteAdbForTesting({ adb: null, clouds: null, timing: null });
});

describe("remote-adb leases", () => {
  it("answers null for an id of no remote-adb cloud", async () => {
    expect(await bootRemoteAdbDevice("argent-cloud:android", { timeoutMs: 1_000 })).toBeNull();
  });

  it("says what to set when the cloud has no credentials", async () => {
    cloud.isConfigured = false;
    const err = await boot().catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.REMOTE_ADB_NOT_CONFIGURED);
    expect(String(err)).toContain("Set FAKE_TOKEN.");
  });

  it("reuses the held device, and force replaces it after stopping it", async () => {
    const first = await boot();
    const again = await boot();
    expect(again).toMatchObject({ serial: first!.serial, reused: true });
    const fresh = await boot({ force: true });
    expect(fresh!.serial).not.toBe(first!.serial);
    expect(cloud.calls).toEqual(["start phone", "stop i-1", "start phone"]);
    expect(endedRemoteAdbReason(first!.serial)).toMatch(/force/);
  });

  it("ends a device the cloud stopped, and starts a new one on the next boot", async () => {
    __setRemoteAdbForTesting({ timing: { statusMs: 20 } });
    const first = await boot();
    cloud.live.clear();
    await until(() => endedRemoteAdbReason(first!.serial) !== undefined);
    expect(endedRemoteAdbReason(first!.serial)).toBe("Fake Cloud stopped it");
    expect((await boot())!.reused).toBe(false);
  });

  it("stops an idle device, but never one a tool call is using", async () => {
    __setRemoteAdbForTesting({ timing: { statusMs: 20, idleMs: 60 } });
    const device = await boot();
    const end = noteRemoteAdbCall(device!.serial);
    await new Promise((r) => setTimeout(r, 200));
    expect(cloud.calls).toEqual(["start phone"]);
    end();
    await until(() => cloud.calls.includes("stop i-1"));
    expect(endedRemoteAdbReason(device!.serial)).toMatch(/without a tool call/);
  });

  it("stops a released device of the session that booted it, after its running call", async () => {
    const device = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    expect(remoteAdbSerialsHeldBy("b", undefined, [])).toEqual([]);
    expect(remoteAdbSerialsHeldBy("a", "fakecloud:phone", [])).toEqual([device!.serial]);
    const end = noteRemoteAdbCall(device!.serial);
    await stopReleasedRemoteAdbDevice(device!.serial);
    expect(cloud.calls).toEqual(["start phone"]);
    end();
    await until(() => cloud.calls.includes("stop i-1"));
    expect(endedRemoteAdbReason(device!.serial)).toBe("released with release-device");
  });

  it("stops its devices when the tool server stops", async () => {
    await boot();
    await releaseRemoteAdbLeases();
    expect(cloud.calls).toEqual(["start phone", "stop i-1"]);
  });

  it("stops a device a dead tool server of this host left running, and no other", async () => {
    await boot();
    const prefix = [...cloud.live.values()][0]!.name.split(`${process.pid}-`)[0]!;
    await releaseRemoteAdbLeases();
    __resetRemoteAdbForTesting();
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    cloud.leftOver = [
      { id: "orphan", name: `${prefix}${dead}-aaaaaa` },
      { id: "alive", name: `${prefix}${process.ppid}-bbbbbb` },
      { id: "other-host", name: `argent-00000000-${dead}-cccccc` },
    ];
    cloud.calls = [];
    await boot();
    expect(cloud.calls).toEqual(["stop orphan", "start phone"]);
  });
});
