/**
 * Only a credential's own tool-server leases Argent Cloud Android emulators.
 * Every other tool-server of the same Argent home (the shared one, or another
 * credential's) must treat a leased serial as absent, under every spelling adb
 * accepts, and no child process may inherit the key.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import supertest from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { createHttpApp } from "../src/http";
import { adbArgv, parseAdbDevices } from "../src/utils/adb";
import {
  captureCloudAndroidConfig,
  cloudAndroidConfig,
  forgetOrphanedCloudAndroidSerial,
  isForeignCloudAndroidSerial,
  orphanedCloudAndroidSerials,
  registerCloudAndroidSerial,
  unregisterCloudAndroidSerial,
} from "../src/utils/cloud-android/config";
import { cloudAndroidMarkerFile, prepareCloudAndroidMarkersDir } from "@argent/configuration-core";
import { scopeCloudMarkers } from "./helpers/cloud-markers";

scopeCloudMarkers();

const SERIAL = "127.0.0.1:10001";

/** A marker as another tool-server process writes it, last refreshed `ageMs` ago. */
function markAsOtherProcess(serial: string, pid: number, ageMs = 0): void {
  prepareCloudAndroidMarkersDir();
  const file = cloudAndroidMarkerFile(serial);
  fs.writeFileSync(file, JSON.stringify({ serial, pid, lease: "their-lease" }));
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
}

/** A pid that no process has. */
function deadPid(): number {
  for (let pid = 4_000_000; ; pid++) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a serial another tool-server leased", () => {
  it("is absent from adb's list and refused as a target, under every alias", () => {
    markAsOtherProcess(SERIAL, process.ppid);
    const listing = `List of devices attached\n${SERIAL}\tdevice\nemulator-5554\tdevice\n`;

    expect(parseAdbDevices(listing).map((d) => d.serial)).toEqual(["emulator-5554"]);
    for (const alias of [
      SERIAL,
      `tcp:${SERIAL}`,
      `udp:${SERIAL}`,
      "localhost:10001",
      "127.0.0.1",
      "localhost",
    ]) {
      expect(isForeignCloudAndroidSerial(alias), alias).toBe(true);
      expect(() => adbArgv(["-s", alias, "shell"]), alias).toThrow("Device not found");
    }
    expect(isForeignCloudAndroidSerial("127.0.0.1:10002")).toBe(false);
    expect(isForeignCloudAndroidSerial("emulator-5554")).toBe(false);
  });

  it("hides a serial marked in its localhost spelling, as gmsaas prints it", () => {
    markAsOtherProcess("localhost:10001", process.ppid);

    expect(parseAdbDevices("List of devices attached\nlocalhost:10001\tdevice\n")).toEqual([]);
  });

  it("is this process's own while it holds it", () => {
    registerCloudAndroidSerial(SERIAL, "my-lease");

    expect(isForeignCloudAndroidSerial(SERIAL)).toBe(false);
    expect(parseAdbDevices(`List of devices attached\n${SERIAL}\tdevice\n`)).toHaveLength(1);
  });

  it("keeps the marker of a newer lease on the same port", () => {
    registerCloudAndroidSerial(SERIAL, "old-lease");
    registerCloudAndroidSerial(SERIAL, "new-lease");

    const marker = cloudAndroidMarkerFile(SERIAL);

    unregisterCloudAndroidSerial(SERIAL, "old-lease");
    // The old lease's cleanup did not take the new one's marker.
    expect(fs.existsSync(marker)).toBe(true);
    unregisterCloudAndroidSerial(SERIAL, "new-lease");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("stays hidden after its tool-server died, until the orphan is cleaned up", () => {
    markAsOtherProcess(SERIAL, deadPid());

    expect(isForeignCloudAndroidSerial(SERIAL)).toBe(true);
    expect(orphanedCloudAndroidSerials()).toEqual([SERIAL]);
    forgetOrphanedCloudAndroidSerial(SERIAL);
    expect(isForeignCloudAndroidSerial(SERIAL)).toBe(false);
  });

  it("is an orphan once its owner stopped refreshing it, even if the pid is alive", () => {
    // A live pid that is not the owner any more (reused after a reboot, say).
    markAsOtherProcess(SERIAL, process.ppid, 3 * 60_000);
    expect(orphanedCloudAndroidSerials()).toEqual([SERIAL]);

    markAsOtherProcess(SERIAL, process.ppid, 0);
    expect(orphanedCloudAndroidSerials()).toEqual([]);
  });

  it("is marked under concurrent writers without a torn or shared temp file", () => {
    // Several leases of this process registering and refreshing at once.
    const serials = Array.from({ length: 20 }, (_, i) => `127.0.0.1:${11000 + i}`);
    for (const serial of serials) registerCloudAndroidSerial(serial, `lease-${serial}`);
    for (const serial of serials) registerCloudAndroidSerial(serial, `lease-${serial}`);

    expect(fs.readdirSync(path.dirname(cloudAndroidMarkerFile(SERIAL))).sort()).toEqual(
      serials.map((s) => path.basename(cloudAndroidMarkerFile(s))).sort()
    );
  });

  it("gets 404 from a tool call that targets it", async () => {
    markAsOtherProcess(SERIAL, process.ppid);
    const invokeTool = vi.fn(async () => ({ ok: true }));
    const registry = {
      getTool: (id: string) => ({ id, inputSchema: { type: "object", properties: {} } }),
      getSnapshot: () => ({
        services: new Map(),
        namespaces: [],
        tools: ["describe", "e2e-add-step"],
      }),
      invokeTool,
    } as unknown as Registry;
    const app = createHttpApp(registry);
    try {
      const http = supertest(app.app);
      await http
        .post("/tools/describe")
        .send({ udid: `tcp:${SERIAL}` })
        .expect(404);
      await http
        .post("/tools/e2e-add-step")
        .send({ udid: SERIAL, step: "tap: { id: save }" })
        .expect(404);
      expect(invokeTool).not.toHaveBeenCalled();
      await http.post("/tools/describe").send({ udid: "emulator-5554" }).expect(200);
    } finally {
      app.dispose();
    }
  });
});

describe("the tool-server's credential", () => {
  it("is read once at start and kept from every child process", () => {
    vi.stubEnv("ARGENT_CLOUD_URL", "https://cloud.example.test");
    vi.stubEnv("ARGENT_CLOUD_API_KEY", "invited");

    captureCloudAndroidConfig();

    expect(process.env.ARGENT_CLOUD_API_KEY).toBeUndefined();
    expect(process.env.ARGENT_CLOUD_URL).toBeUndefined();
    expect(cloudAndroidConfig()).toEqual({
      baseUrl: "https://cloud.example.test",
      apiKey: "invited",
    });
  });
});
