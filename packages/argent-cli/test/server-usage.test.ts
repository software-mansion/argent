import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// `argent server usage` against real fake tool-servers recorded in a scratch
// Argent home. The launcher reads the home at import, so it is set first.
let server: typeof import("../src/server.js").server;
let writeToolsServerState: typeof import("@argent/tools-client").writeToolsServerState;
let root: string;
let home: string;
const savedHome = process.env.ARGENT_HOME_DIR;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "argent-server-usage-"));
  home = path.join(root, "home");
  process.env.ARGENT_HOME_DIR = home;
  vi.resetModules();
  ({ server } = await import("../src/server.js"));
  ({ writeToolsServerState } = await import("@argent/tools-client"));
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.ARGENT_HOME_DIR;
  else process.env.ARGENT_HOME_DIR = savedHome;
  fs.rmSync(root, { recursive: true, force: true });
});

const servers: Server[] = [];
let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await Promise.all(
    servers.splice(0).map((s) => {
      s.closeAllConnections();
      return new Promise((r) => s.close(r));
    })
  );
});

const OLD_REASON = "HTTP 404: the tool-server runs an Argent version without GET /device-usage";

const output = () => (logSpy.mock.calls as unknown[][]).map((c) => c.join(" ")).join("\n");
const errors = () => (errSpy.mock.calls as unknown[][]).map((c) => c.join(" ")).join("\n");

/** A recorded tool-server answering `GET /device-usage` with `status` and `body`, and the headers it got. */
async function recordedServer(
  status: number,
  body: unknown
): Promise<{ url: string; bundlePath: string; headers: Array<Record<string, unknown>> }> {
  const headers: Array<Record<string, unknown>> = [];
  const s = createServer((req, res) => {
    headers.push(req.headers);
    // Every tool-server has this route, however old it is.
    res.writeHead(req.url === "/registry/snapshot" ? 200 : status, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify(body));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  const bundlePath = `/install-${port}/tool-server.cjs`;
  await writeToolsServerState({
    port,
    pid: process.pid,
    startedAt: "2026-12-18T00:00:00.000Z",
    bundlePath,
    host: "127.0.0.1",
    token: `token-${port}`,
  });
  return { url: `http://127.0.0.1:${port}`, bundlePath, headers };
}

describe("argent server usage", () => {
  it("prints an empty list and exits 0 without creating the home when none runs", async () => {
    await server(["usage", "--json"]);

    expect(JSON.parse(output())).toEqual({ devices: [], unread: [] });
    expect(process.exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(fs.existsSync(home)).toBe(false);
  });

  it("lists every running tool-server's devices, most recent first, and exits 0", async () => {
    const a = await recordedServer(200, {
      devices: [{ id: "U1", lastUsedAt: 1_000, busy: false, platform: "ios" }],
    });
    await recordedServer(200, {
      devices: [{ id: "emulator-5554", lastUsedAt: 2_000, busy: true }],
    });

    await server(["usage", "--json"]);

    expect(JSON.parse(output())).toEqual({
      devices: [
        { id: "emulator-5554", lastUsedAt: 2_000, busy: true },
        { id: "U1", lastUsedAt: 1_000, busy: false, platform: "ios" },
      ],
      unread: [],
    });
    expect(process.exit).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(a.headers[0]).toMatchObject({ authorization: `Bearer token-${a.url.split(":")[2]}` });
    expect(Object.keys(a.headers[0]!).filter((name) => name.startsWith("x-argent"))).toEqual([]);
  });

  it("prints a table without --json", async () => {
    await recordedServer(200, {
      devices: [{ id: "U1", lastUsedAt: 0, busy: true, heldBy: { session: "s1", until: 60_000 } }],
    });

    await server(["usage"]);

    expect(output()).toMatch(/^DEVICE\s+PLATFORM\s+LAST USED\s+BUSY\s+HELD BY$/m);
    expect(output()).toContain(
      "U1      -         1970-01-01T00:00:00.000Z  yes   s1 until 1970-01-01T00:01:00.000Z"
    );
  });

  it("lists a tool-server too old for the route under unread and exits 1", async () => {
    await recordedServer(200, { devices: [{ id: "U1", lastUsedAt: 1, busy: false }] });
    const old = await recordedServer(404, {});

    await server(["usage", "--json"]);

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output())).toEqual({
      devices: [{ id: "U1", lastUsedAt: 1, busy: false }],
      unread: [{ url: old.url, pid: process.pid, bundlePath: old.bundlePath, reason: OLD_REASON }],
    });
    expect(errors()).toContain(
      `${old.url}, pid ${process.pid} (${old.bundlePath}): ${OLD_REASON}.`
    );
    expect(output()).not.toContain("token-");
  });

  it("prints no empty-list line in the table when a tool-server was not read", async () => {
    const old = await recordedServer(404, {});

    await server(["usage"]);

    expect(process.exitCode).toBe(1);
    expect(output()).toBe("");
    expect(errors()).toContain(
      `${old.url}, pid ${process.pid} (${old.bundlePath}): ${OLD_REASON}.`
    );
  });

  it("prints the empty-list line in the table when every tool-server was read", async () => {
    await recordedServer(200, { devices: [] });

    await server(["usage"]);

    expect(process.exitCode).toBeUndefined();
    expect(output()).toBe("No devices used by a running tool-server.");
  });

  it("ignores ARGENT_TOOLS_URL and an `argent link`", async () => {
    const elsewhere: string[] = [];
    const listen = async (): Promise<string> => {
      const s = createServer((req, res) => {
        elsewhere.push(req.url ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ devices: [{ id: "REMOTE", lastUsedAt: 9, busy: true }] }));
      });
      servers.push(s);
      await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    };
    const linked = await listen();
    const fromEnv = await listen();
    await recordedServer(200, { devices: [{ id: "U1", lastUsedAt: 1, busy: false }] });
    fs.writeFileSync(
      path.join(home, "link.json"),
      JSON.stringify({
        url: linked,
        host: "127.0.0.1",
        port: Number(linked.split(":")[2]),
        createdAt: "2026-12-18T00:00:00.000Z",
      })
    );
    vi.stubEnv("ARGENT_TOOLS_URL", fromEnv);
    vi.stubEnv("ARGENT_AUTH_TOKEN", "env-token");

    try {
      // Other commands would reach these.
      const { getResolvedToolsUrl, readLinkConfig } = await import("@argent/tools-client");
      expect(await readLinkConfig()).toMatchObject({ url: linked });
      expect(await getResolvedToolsUrl()).toMatchObject({ url: fromEnv, source: "env" });

      await server(["usage", "--json"]);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(JSON.parse(output())).toEqual({
      devices: [{ id: "U1", lastUsedAt: 1, busy: false }],
      unread: [],
    });
    expect(elsewhere).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a home that other users can write, for the dispatcher to report",
    async () => {
      fs.mkdirSync(home, { recursive: true });
      fs.chmodSync(home, 0o777);

      await expect(server(["usage", "--json"])).rejects.toMatchObject({
        name: "UnsafeArgentHomeError",
        message: expect.stringMatching(/writable by other users/),
      });

      expect(output()).toBe("");
    }
  );

  it.each([[["usage", "--bogus"]], [["usage", "now"]]])("rejects %j with exit 2", async (argv) => {
    await expect(server(argv)).rejects.toThrow("process.exit:2");

    expect(output()).toContain("Usage: argent server usage [--json]");
  });
});
