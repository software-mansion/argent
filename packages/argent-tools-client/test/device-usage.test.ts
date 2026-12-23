import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

// The launcher reads its state dir from HOME at import, so redirect HOME first.
let launcher: typeof import("../src/launcher.js");
let fetchDeviceUsage: typeof import("../src/device-usage.js").fetchDeviceUsage;
let readDeviceUsageReport: typeof import("../src/device-usage.js").readDeviceUsageReport;
let TEST_HOME: string;
let restoreHome: () => void;

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-device-usage-test-"));
  restoreHome = redirectHomeTo(TEST_HOME);
  vi.resetModules();
  launcher = await import("../src/launcher.js");
  ({ fetchDeviceUsage, readDeviceUsageReport } = await import("../src/device-usage.js"));
});

afterAll(() => {
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const DEAD_PID = 2_147_483_646;
const servers: Server[] = [];

beforeEach(() => {
  rmSync(launcher.STATE_PATHS.STATE_DIR, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => {
      s.closeAllConnections();
      return new Promise((r) => s.close(r));
    })
  );
});

/**
 * A fake tool-server answering every request with `handler` (a string body as
 * HTML, `null` for no answer, `"reset"` to drop the connection), plus the paths
 * it was asked for.
 */
async function fakeServer(
  handler: (req: IncomingMessage) => { status: number; body?: unknown } | null | "reset"
): Promise<{ port: number; paths: string[] }> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    const answer = handler(req);
    if (answer === "reset") {
      req.socket.destroy();
      return;
    }
    if (!answer) return;
    const html = typeof answer.body === "string";
    res.writeHead(answer.status, { "Content-Type": html ? "text/html" : "application/json" });
    res.end(answer.body === undefined ? "" : html ? answer.body : JSON.stringify(answer.body));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, paths };
}

/** A tool-server older than `GET /device-usage`. */
const oldToolServer = (req: IncomingMessage) =>
  req.url === "/registry/snapshot"
    ? { status: 200, body: {} }
    : { status: 404, body: "<!DOCTYPE html>Cannot GET" };

async function record(bundle: string, port: number, extra: object = {}): Promise<void> {
  await launcher.writeToolsServerState({
    port,
    pid: process.pid,
    startedAt: "2026-12-09T00:00:00.000Z",
    bundlePath: bundle,
    host: "127.0.0.1",
    ...extra,
  });
}

describe("fetchDeviceUsage", () => {
  it("merges every live tool-server's devices, sending each its own token", async () => {
    const a = await fakeServer((req) =>
      req.headers.authorization === "Bearer token-a"
        ? {
            status: 200,
            body: {
              devices: [
                { id: "U1", lastUsedAt: 100, busy: true },
                { id: "emulator-5554", lastUsedAt: 500, busy: false },
                { id: "V1", lastUsedAt: 900, busy: false },
              ],
            },
          }
        : { status: 401 }
    );
    const b = await fakeServer(() => ({
      status: 200,
      body: {
        devices: [
          { id: "u1", lastUsedAt: 200, busy: false },
          { id: "emulator-5554", lastUsedAt: 50, busy: true },
          { id: "v1", lastUsedAt: 10, busy: false },
        ],
      },
    }));
    await record("/install-a/tool-server.cjs", a.port, { token: "token-a" });
    await record("/install-b/tool-server.cjs", b.port);

    const usage = await fetchDeviceUsage();

    expect(usage.sort((x, y) => x.id.localeCompare(y.id))).toEqual([
      { id: "emulator-5554", lastUsedAt: 500, busy: true },
      { id: "u1", lastUsedAt: 200, busy: true },
      { id: "V1", lastUsedAt: 900, busy: false },
    ]);
    expect([...a.paths, ...b.paths]).toEqual(["/device-usage", "/device-usage"]);
  });

  it("skips a dead tool-server's record and a live pid whose port nothing listens on", async () => {
    const dead = await fakeServer(() => ({ status: 200, body: { devices: [] } }));
    const gone = await fakeServer(() => ({ status: 200, body: { devices: [] } }));
    await new Promise((r) => servers.pop()!.close(r));
    await record("/dead/tool-server.cjs", dead.port, { pid: DEAD_PID });
    await record("/gone/tool-server.cjs", gone.port);

    expect(await fetchDeviceUsage()).toEqual([]);
    expect(dead.paths).toEqual([]);
  });

  it("rejects within 2 s, naming each live tool-server that does not list its devices", async () => {
    const ok = await fakeServer(() => ({ status: 200, body: { devices: [] } }));
    const old = await fakeServer(oldToolServer);
    const other = await fakeServer(() => ({ status: 200, body: { status: "ok" } }));
    const reset = await fakeServer(() => "reset");
    const hung = await fakeServer(() => null);
    await record("/ok/tool-server.cjs", ok.port);
    await record("/old/tool-server.cjs", old.port);
    await record("/other/tool-server.cjs", other.port);
    await record("/reset/tool-server.cjs", reset.port);
    await record("/hung/tool-server.cjs", hung.port);

    const startedAt = performance.now();
    const failure = await fetchDeviceUsage().then(
      () => "resolved",
      (error: Error) => error.message
    );

    expect(performance.now() - startedAt).toBeLessThan(3_500);
    expect(failure).toContain(
      `http://127.0.0.1:${old.port} (HTTP 404: the tool-server runs an Argent version without GET /device-usage)`
    );
    expect(failure).toContain(`http://127.0.0.1:${other.port} (no device list)`);
    expect(failure).toContain(`http://127.0.0.1:${reset.port} (other side closed)`);
    expect(failure).toContain(`http://127.0.0.1:${hung.port} (`);
    expect(failure).not.toContain(`:${ok.port}`);
  });

  it("reads the tool-servers of a home passed in, with the session that holds a device", async () => {
    const other = mkdtempSync(join(TEST_HOME, "other-home-"));
    const held = { id: "U1", lastUsedAt: 5, busy: false, heldBy: { session: "a", until: 9 } };
    const server = await fakeServer(() => ({ status: 200, body: { devices: [held] } }));
    await launcher.writeToolsServerState(
      {
        port: server.port,
        pid: process.pid,
        startedAt: "2026-12-09T00:00:00.000Z",
        bundlePath: "/other/tool-server.cjs",
        host: "127.0.0.1",
      },
      other
    );

    expect(await fetchDeviceUsage()).toEqual([]);
    expect(await fetchDeviceUsage(other)).toEqual([held]);
  });

  it("reads a tool-server that a stale record with an old token also names", async () => {
    const sent: Array<string | undefined> = [];
    const live = await fakeServer((req) => {
      sent.push(req.headers.authorization);
      return req.headers.authorization === "Bearer live"
        ? { status: 200, body: { devices: [{ id: "U1", lastUsedAt: 5, busy: true }] } }
        : { status: 401 };
    });
    await record("/live/tool-server.cjs", live.port, { token: "live" });
    await record("/stale/tool-server.cjs", live.port, { token: "stale" });

    expect(await fetchDeviceUsage()).toEqual([{ id: "U1", lastUsedAt: 5, busy: true }]);
    expect(sent.sort()).toEqual(["Bearer live", "Bearer stale"]);
  });

  it.skipIf(process.platform === "win32")("refuses a home that other users can write", async () => {
    mkdirSync(launcher.STATE_PATHS.STATE_DIR, { recursive: true });
    chmodSync(launcher.STATE_PATHS.STATE_DIR, 0o777);

    await expect(fetchDeviceUsage()).rejects.toThrow(/writable by other users/);
  });

  it("returns an empty list, and writes no home or record, when no tool-server runs", async () => {
    expect(await fetchDeviceUsage()).toEqual([]);
    expect(existsSync(launcher.STATE_PATHS.STATE_DIR)).toBe(false);
  });
});

describe("readDeviceUsageReport", () => {
  it("lists the devices it read next to each tool-server it could not read, without tokens", async () => {
    const ok = await fakeServer(() => ({
      status: 200,
      body: { devices: [{ id: "U1", lastUsedAt: 5, busy: false, platform: "ios" }] },
    }));
    const failing = await fakeServer(() => ({ status: 500, body: { error: "boom" } }));
    const old = await fakeServer(oldToolServer);
    const hung = await fakeServer(() => null);
    await record("/ok/tool-server.cjs", ok.port, { token: "secret-ok" });
    await record("/failing/tool-server.cjs", failing.port, { token: "secret-failing" });
    await record("/old/tool-server.cjs", old.port, { token: "secret-old" });
    await record("/hung/tool-server.cjs", hung.port, { token: "secret-hung" });

    const report = await readDeviceUsageReport();

    expect(report.devices).toEqual([{ id: "U1", lastUsedAt: 5, busy: false, platform: "ios" }]);
    expect(report.unread.sort((a, b) => a.url.localeCompare(b.url))).toEqual(
      [
        {
          url: `http://127.0.0.1:${failing.port}`,
          pid: process.pid,
          bundlePath: "/failing/tool-server.cjs",
          reason: "HTTP 500",
        },
        {
          url: `http://127.0.0.1:${old.port}`,
          pid: process.pid,
          bundlePath: "/old/tool-server.cjs",
          reason: "HTTP 404: the tool-server runs an Argent version without GET /device-usage",
        },
        {
          url: `http://127.0.0.1:${hung.port}`,
          pid: process.pid,
          bundlePath: "/hung/tool-server.cjs",
          reason: expect.stringMatching(/./),
        },
      ].sort((a, b) => a.url.localeCompare(b.url))
    );
    expect(JSON.stringify(report)).not.toContain("secret");
  });

  // Both ways round, as the records are read in the order of their file names.
  it.each([
    ["/a/tool-server.cjs", "/b/tool-server.cjs"],
    ["/b/tool-server.cjs", "/a/tool-server.cjs"],
  ])("names %s, not the stale record %s of the same address", async (live, stale) => {
    const old = await fakeServer((req) =>
      req.headers.authorization === "Bearer live" ? oldToolServer(req) : { status: 401 }
    );
    await record(live, old.port, { token: "live" });
    await record(stale, old.port, { token: "stale" });

    expect((await readDeviceUsageReport()).unread).toMatchObject([
      { bundlePath: live, reason: expect.stringMatching(/^HTTP 404: /) },
    ]);
  });

  it("tells an older tool-server by routes that reset no idle timer", async () => {
    const old = await fakeServer(oldToolServer);
    await record("/old/tool-server.cjs", old.port);

    expect((await readDeviceUsageReport()).unread).toHaveLength(1);
    // `/tools` would keep the tool-server running for as long as a program polls.
    expect(old.paths).toEqual(["/device-usage", "/registry/snapshot"]);
  });

  it("does not call another program on a stale record's port an older version", async () => {
    const other = await fakeServer(() => ({ status: 404, body: "<!DOCTYPE html>Not found" }));
    await record("/crashed/tool-server.cjs", other.port, { token: "crashed" });

    expect((await readDeviceUsageReport()).unread).toMatchObject([{ reason: "HTTP 404" }]);
  });

  it("does not call a tool-server that refuses the token an older version", async () => {
    const refusing = await fakeServer(() => ({ status: 401 }));
    await record("/refusing/tool-server.cjs", refusing.port, { token: "stale" });

    expect((await readDeviceUsageReport()).unread).toMatchObject([{ reason: "HTTP 401" }]);
  });

  it("keeps the platform of a device that one tool-server names and another does not", async () => {
    const a = await fakeServer(() => ({
      status: 200,
      body: { devices: [{ id: "U1", lastUsedAt: 9, busy: false }] },
    }));
    const b = await fakeServer(() => ({
      status: 200,
      body: { devices: [{ id: "u1", lastUsedAt: 1, busy: true, platform: "ios" }] },
    }));
    await record("/a/tool-server.cjs", a.port);
    await record("/b/tool-server.cjs", b.port);

    expect(await readDeviceUsageReport()).toEqual({
      devices: [{ id: "U1", lastUsedAt: 9, busy: true, platform: "ios" }],
      unread: [],
    });
  });

  it("keeps the key order of GET /device-usage", async () => {
    const device = {
      id: "U1",
      platform: "ios",
      lastUsedAt: 1,
      busy: false,
      heldBy: { session: "a", until: 2 },
    };
    const a = await fakeServer(() => ({ status: 200, body: { devices: [device] } }));
    await record("/a/tool-server.cjs", a.port);

    const { devices } = await readDeviceUsageReport();

    expect(JSON.stringify(devices)).toBe(JSON.stringify([device]));
  });

  it("reports nothing to read when no tool-server runs", async () => {
    expect(await readDeviceUsageReport()).toEqual({ devices: [], unread: [] });
    expect(existsSync(launcher.STATE_PATHS.STATE_DIR)).toBe(false);
  });
});
