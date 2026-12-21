import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { argentHomeDir } from "@argent/configuration-core";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { RemoteAdbCloud, RemoteAdbInstance } from "../src/utils/remote-adb/adapter";
import type { RemoteAdb } from "../src/utils/remote-adb/connection";
import {
  __resetRemoteAdbForTesting,
  __setRemoteAdbForTesting,
  bootRemoteAdbDevice,
  cancelRemoteAdbBoots,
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
  startDelay: Promise<void>;
}

function fakeCloud(): FakeCloud {
  let next = 0;
  const cloud: FakeCloud = {
    id: "fakecloud",
    label: "Fake Cloud",
    targetName: "target",
    setupHint: "Set FAKE_TOKEN.",
    runLimitHint: "Set FAKE_LIMIT to change it",
    calls: [],
    live: new Map(),
    leftOver: [],
    isConfigured: true,
    startDelay: Promise.resolve(),
    capture: () => {},
    configured: () => cloud.isConfigured,
    targets: async () => [{ id: "phone", name: "Phone" }],
    async start(target, name) {
      const instance = { id: `i-${++next}`, name };
      cloud.calls.push(`start ${target}`);
      await cloud.startDelay;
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
  vi.stubEnv("ARGENT_HOME_DIR", mkdtempSync(join(tmpdir(), "argent-home-")));
  cloud = fakeCloud();
  __setRemoteAdbForTesting({ adb: fakeAdb(), clouds: [cloud] });
});

afterEach(async () => {
  await releaseRemoteAdbLeases();
  __resetRemoteAdbForTesting();
  __setRemoteAdbForTesting({ adb: null, clouds: null, timing: null });
  rmSync(argentHomeDir(), { recursive: true, force: true });
  vi.unstubAllEnvs();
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

  it("leaves the devices of a machine with the same host name and home path running", async () => {
    await boot();
    const otherMachine = [...cloud.live.values()][0]!.name.replace(`${process.pid}-`, "999999-");
    await releaseRemoteAdbLeases();
    __resetRemoteAdbForTesting();
    rmSync(join(argentHomeDir(), "remote-adb-owner"));
    cloud.leftOver = [{ id: "other-machine", name: otherMachine }];
    cloud.calls = [];
    await boot();
    expect(cloud.calls).toEqual(["start phone"]);
  });

  it("keeps a boot its caller cancelled, for the session's next boot-device", async () => {
    let finishStart = () => {};
    cloud.startDelay = new Promise((resolve) => (finishStart = resolve));
    const caller = new AbortController();
    const cancelled = bootRemoteAdbDevice("fakecloud:phone", {
      timeoutMs: 5_000,
      session: "a",
      signal: caller.signal,
    });
    await until(() => cloud.calls.length === 1);
    caller.abort(new Error("client timeout"));
    await expect(cancelled).rejects.toThrow("client timeout");
    finishStart();
    const next = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    expect(next!.reused).toBe(true);
    expect(cloud.calls).toEqual(["start phone"]);
  });

  it("gives another session its own device, and its force leaves the first one running", async () => {
    const a = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    const b = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "b" });
    expect(b).toMatchObject({ reused: false });
    expect(b!.serial).not.toBe(a!.serial);
    await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "b", force: true });
    expect(cloud.calls).toEqual(["start phone", "start phone", "stop i-2", "start phone"]);
  });

  it("does not reuse a device booted without a session while another session claims it", async () => {
    const first = await boot();
    const other = await bootRemoteAdbDevice("fakecloud:phone", {
      timeoutMs: 5_000,
      session: "b",
      heldElsewhere: async (serial) => serial === first!.serial,
    });
    expect(other!.serial).not.toBe(first!.serial);
    expect(cloud.calls).toEqual(["start phone", "start phone"]);
  });

  it("reuses the device it booted after another session took its first one", async () => {
    const first = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    const takenByB = async (serial: string) => serial === first!.serial;
    const boot = () =>
      bootRemoteAdbDevice("fakecloud:phone", {
        timeoutMs: 5_000,
        session: "a",
        heldElsewhere: takenByB,
      });
    const second = await boot();
    expect(await boot()).toMatchObject({ serial: second!.serial, reused: true });
    expect(cloud.calls).toEqual(["start phone", "start phone"]);
    expect(remoteAdbSerialsHeldBy("a", "fakecloud:phone", []).sort()).toEqual(
      [first!.serial, second!.serial].sort()
    );
  });

  it("stays on the device the session used last when its other device is free again", async () => {
    const first = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    const second = await bootRemoteAdbDevice("fakecloud:phone", {
      timeoutMs: 5_000,
      session: "a",
      heldElsewhere: async (serial) => serial === first!.serial,
    });
    await new Promise((r) => setTimeout(r, 5));
    noteRemoteAdbCall(second!.serial)();
    const again = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    expect(again).toMatchObject({ serial: second!.serial, reused: true });
  });

  it("releases only the session's own devices of a target, not those booted without a session", async () => {
    const own = await bootRemoteAdbDevice("fakecloud:phone", { timeoutMs: 5_000, session: "a" });
    await boot();
    expect(remoteAdbSerialsHeldBy("a", "fakecloud:phone", [])).toEqual([own!.serial]);
  });

  it("stops a device whose start answer failed, at the next boot and at shutdown", async () => {
    const start = cloud.start.bind(cloud);
    cloud.start = async (target, name, signal) => {
      await start(target, name, signal);
      throw new Error("HTTP 504");
    };
    await expect(boot()).rejects.toThrow("HTTP 504");
    cloud.start = start;
    await boot();
    expect(cloud.calls).toEqual(["start phone", "stop i-1", "start phone"]);
    cloud.start = async (target, name, signal) => {
      await start(target, name, signal);
      throw new Error("HTTP 504");
    };
    await expect(bootRemoteAdbDevice("fakecloud:tablet", { timeoutMs: 5_000 })).rejects.toThrow(
      "HTTP 504"
    );
    await releaseRemoteAdbLeases();
    expect(cloud.calls.slice(3).sort()).toEqual(["start tablet", "stop i-2", "stop i-3"]);
  });

  it("stops the device of a boot that release-device cancelled", async () => {
    let finishStart = () => {};
    cloud.startDelay = new Promise((resolve) => (finishStart = resolve));
    const caller = new AbortController();
    const cancelled = bootRemoteAdbDevice("fakecloud:phone", {
      timeoutMs: 5_000,
      session: "a",
      signal: caller.signal,
    }).catch(() => {});
    await until(() => cloud.calls.length === 1);
    caller.abort(new Error("client timeout"));
    await cancelled;
    expect(await cancelRemoteAdbBoots("b", undefined)).toEqual([]);
    const release = cancelRemoteAdbBoots("a", undefined);
    finishStart();
    expect(await release).toEqual([{ udid: "fakecloud:phone", startSent: true }]);
    expect(cloud.calls).toEqual(["start phone", "stop i-1"]);
  });

  it("reports that a boot release-device cancelled before its start request started nothing", async () => {
    let finishListing = () => {};
    const listing = new Promise<void>((resolve) => (finishListing = resolve));
    const running = cloud.running.bind(cloud);
    cloud.running = async () => {
      await listing;
      return running();
    };
    const caller = new AbortController();
    const cancelled = bootRemoteAdbDevice("fakecloud:phone", {
      timeoutMs: 5_000,
      session: "a",
      signal: caller.signal,
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    caller.abort(new Error("client timeout"));
    await cancelled;
    const release = cancelRemoteAdbBoots("a", undefined);
    finishListing();
    expect(await release).toEqual([{ udid: "fakecloud:phone", startSent: false }]);
    expect(cloud.calls).toEqual([]);
  });

  it("stops at shutdown a device whose start request is still running", async () => {
    cloud.start = async (target, name) => {
      const instance = { id: "i-1", name };
      cloud.calls.push(`start ${target}`);
      cloud.live.set(instance.id, instance);
      await new Promise((r) => setTimeout(r, 200));
      throw new Error("request timed out");
    };
    const failed = boot().catch(() => {});
    await until(() => cloud.calls.length === 1);
    await releaseRemoteAdbLeases();
    await failed;
    expect(cloud.calls).toEqual(["start phone", "stop i-1"]);
  });

  it("says when the cloud stopped a device at its run limit", async () => {
    __setRemoteAdbForTesting({ timing: { statusMs: 20 } });
    const start = cloud.start.bind(cloud);
    cloud.start = async (target, name, signal) => ({
      ...(await start(target, name, signal)),
      runLimitMinutes: 0.001,
    });
    const device = await boot();
    expect(device!.runLimitMinutes).toBe(0.001);
    await new Promise((r) => setTimeout(r, 80));
    cloud.live.clear();
    await until(() => endedRemoteAdbReason(device!.serial) !== undefined);
    expect(endedRemoteAdbReason(device!.serial)).toBe(
      "Fake Cloud stopped it at its run limit, 0.001 min after its boot. Set FAKE_LIMIT to change it"
    );
  });

  it("lets a release that names a device booted without a session stop it", async () => {
    const device = await boot();
    expect(remoteAdbSerialsHeldBy("ci", undefined, [])).toEqual([]);
    expect(remoteAdbSerialsHeldBy("ci", device!.serial, [])).toEqual([device!.serial]);
    expect(remoteAdbSerialsHeldBy(undefined, undefined, [])).toEqual([device!.serial]);
  });

  it("waits at shutdown for the stop of a device whose boot failed", async () => {
    let finishStop = () => {};
    const stopped = new Promise<void>((resolve) => (finishStop = resolve));
    cloud.connect = async () => {
      throw new Error("no tunnel");
    };
    const stop = cloud.stop.bind(cloud);
    cloud.stop = async (instance) => {
      await stopped;
      await stop(instance);
    };
    const failed = boot().catch(() => {});
    await until(() => cloud.calls.length === 1);
    const shutdown = releaseRemoteAdbLeases();
    setTimeout(finishStop, 50);
    await shutdown;
    await failed;
    expect([...new Set(cloud.calls)]).toEqual(["start phone", "stop i-1"]);
  });
});
