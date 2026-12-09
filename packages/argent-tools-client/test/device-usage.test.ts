import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

// The launcher reads its state dir from HOME at import, so redirect HOME first.
let launcher: typeof import("../src/launcher.js");
let fetchDeviceUsage: typeof import("../src/device-usage.js").fetchDeviceUsage;
let TEST_HOME: string;
let restoreHome: () => void;

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-device-usage-test-"));
  restoreHome = redirectHomeTo(TEST_HOME);
  vi.resetModules();
  launcher = await import("../src/launcher.js");
  ({ fetchDeviceUsage } = await import("../src/device-usage.js"));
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
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A fake tool-server answering every request with `handler`, plus the paths it was asked for. */
async function fakeServer(
  handler: (req: IncomingMessage) => { status: number; body?: unknown }
): Promise<{ port: number; paths: string[] }> {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    const { status, body } = handler(req);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? "" : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, paths };
}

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

  it("skips a dead tool-server's record and one that predates the route", async () => {
    const dead = await fakeServer(() => ({ status: 200, body: { devices: [] } }));
    const old = await fakeServer(() => ({ status: 404, body: { error: "Not found" } }));
    await record("/dead/tool-server.cjs", dead.port, { pid: DEAD_PID });
    await record("/old/tool-server.cjs", old.port);

    expect(await fetchDeviceUsage()).toEqual([]);
    expect(dead.paths).toEqual([]);
    expect(old.paths).toEqual(["/device-usage"]);
  });

  it("returns an empty list and records no tool-server when none runs", async () => {
    expect(await fetchDeviceUsage()).toEqual([]);
    expect(await launcher.readAllToolsServerStates()).toEqual([]);
  });
});
