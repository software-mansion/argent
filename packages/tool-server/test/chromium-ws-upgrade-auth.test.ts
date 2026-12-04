import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import type { Registry } from "@argent/registry";
import {
  checkChromiumWebsocketAccess,
  checkTokenExemptAccess,
  createHttpApp,
  type HttpAppHandle,
} from "../src/http";
import { attachChromiumServerWebsocket } from "../src/chromium-server/http-api";
import { CHROMIUM_CDP_NAMESPACE } from "../src/blueprints/chromium-cdp";
import type { ChromiumServer } from "../src/chromium-server/types";

// http.ts pulls in the update-checker at import time; stub it so importing the
// module under test never reaches the network / filesystem.
vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    latestVersion: null,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => true),
  suppressUpdateNote: vi.fn(),
}));

// checkTokenExemptAccess counts a client whose address this machine owns as
// local. Pin this machine's addresses, so the network client below
// (192.168.1.50) is remote whatever machine runs the tests.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  networkInterfaces: () => ({
    lo: [
      { address: "127.0.0.1", family: "IPv4" },
      { address: "::1", family: "IPv6", scopeid: 0 },
    ],
    en0: [{ address: "192.168.1.10", family: "IPv4" }],
  }),
}));

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

describe("checkChromiumWebsocketAccess", () => {
  const policy = { allowedHostnames: LOOPBACK, expectedToken: "tok" };

  it("allows a client with the Bearer token (with or without a same-origin Origin)", () => {
    expect(
      checkChromiumWebsocketAccess({ host: "127.0.0.1:3001", authorization: "Bearer tok" }, policy)
    ).toBeNull();
    expect(
      checkChromiumWebsocketAccess(
        {
          host: "127.0.0.1:3001",
          origin: "http://127.0.0.1:3001",
          authorization: "Bearer tok",
        },
        policy
      )
    ).toBeNull();
    expect(
      checkChromiumWebsocketAccess(
        {
          host: "localhost:9000",
          origin: "http://localhost:9000",
          authorization: "Bearer tok",
        },
        policy
      )
    ).toBeNull(); // SSH tunnel on another local port
    expect(
      checkChromiumWebsocketAccess(
        {
          host: "[::1]:3001",
          origin: "http://[::1]:3001",
          authorization: "Bearer tok",
        },
        policy
      )
    ).toBeNull();
  });

  it("rejects a local client without a Bearer token with 401 (issue #2317)", () => {
    expect(checkChromiumWebsocketAccess({ host: "127.0.0.1:3001" }, policy)?.status).toBe(401);
    expect(
      checkChromiumWebsocketAccess(
        { host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001" },
        policy
      )?.status
    ).toBe(401);
  });

  it("rejects an invalid or non-Bearer Authorization header with 401", () => {
    expect(
      checkChromiumWebsocketAccess(
        { host: "127.0.0.1:3001", authorization: "Bearer wrong" },
        policy
      )?.status
    ).toBe(401);
    expect(
      checkChromiumWebsocketAccess({ host: "127.0.0.1:3001", authorization: "Bearer xxx" }, policy)
        ?.status
    ).toBe(401);
    expect(
      checkChromiumWebsocketAccess({ host: "127.0.0.1:3001", authorization: "Basic tok" }, policy)
        ?.status
    ).toBe(401);
  });

  it("rejects a cross-origin browser page with 403 even with a valid token (CSWSH)", () => {
    expect(
      checkChromiumWebsocketAccess(
        { host: "127.0.0.1:3001", origin: "https://evil.com", authorization: "Bearer tok" },
        policy
      )?.status
    ).toBe(403);
    expect(
      checkChromiumWebsocketAccess(
        {
          host: "127.0.0.1:3001",
          origin: "http://attacker.example:8080",
          authorization: "Bearer tok",
        },
        policy
      )?.status
    ).toBe(403);
  });

  it("rejects a page from another local server on a different port", () => {
    expect(
      checkChromiumWebsocketAccess(
        { host: "localhost:3001", origin: "http://localhost:5173", authorization: "Bearer tok" },
        policy
      )?.status
    ).toBe(403);
    expect(
      checkChromiumWebsocketAccess(
        { host: "127.0.0.1:3001", origin: "http://localhost:3001", authorization: "Bearer tok" },
        policy
      )?.status
    ).toBe(403);
  });

  it("rejects an opaque / 'null' Origin (sandboxed iframe, file://)", () => {
    expect(
      checkChromiumWebsocketAccess(
        { host: "127.0.0.1:3001", origin: "null", authorization: "Bearer tok" },
        policy
      )?.status
    ).toBe(403);
  });

  it("rejects a DNS-rebinding Host with 403 even with a valid token", () => {
    expect(
      checkChromiumWebsocketAccess({ host: "evil.com:3001", authorization: "Bearer tok" }, policy)
        ?.status
    ).toBe(403);
    expect(
      checkChromiumWebsocketAccess(
        { host: "evil.com:3001", origin: "http://127.0.0.1:3001", authorization: "Bearer tok" },
        policy
      )?.status
    ).toBe(403);
  });

  it("rejects a missing Host header on a non-wildcard bind", () => {
    expect(checkChromiumWebsocketAccess({ authorization: "Bearer tok" }, policy)?.status).toBe(403);
    expect(
      checkChromiumWebsocketAccess(
        { origin: "http://127.0.0.1:3001", authorization: "Bearer tok" },
        policy
      )?.status
    ).toBe(403);
  });

  it("honors an explicit non-loopback bind host", () => {
    const bound = {
      allowedHostnames: new Set([...LOOPBACK, "192.168.92.208"]),
      expectedToken: "tok",
    };
    expect(
      checkChromiumWebsocketAccess(
        {
          host: "192.168.92.208:3001",
          origin: "http://192.168.92.208:3001",
          authorization: "Bearer tok",
        },
        bound
      )
    ).toBeNull();
    expect(checkChromiumWebsocketAccess({ host: "192.168.92.208:3001" }, bound)?.status).toBe(401);
    expect(
      checkChromiumWebsocketAccess(
        { host: "192.168.92.208:3001", origin: "https://evil.com", authorization: "Bearer tok" },
        bound
      )?.status
    ).toBe(403);
  });

  it("allows an arbitrary Host under a wildcard bind only with a valid token and no foreign Origin", () => {
    const wildcard = {
      allowedHostnames: LOOPBACK,
      hostGuardDisabled: true,
      expectedToken: "tok",
    };
    expect(
      checkChromiumWebsocketAccess(
        { host: "mac.tailnet:3001", authorization: "Bearer tok" },
        wildcard
      )
    ).toBeNull();
    expect(checkChromiumWebsocketAccess({ host: "mac.tailnet:3001" }, wildcard)?.status).toBe(401);
    expect(
      checkChromiumWebsocketAccess(
        { host: "127.0.0.1:3001", origin: "https://evil.com", authorization: "Bearer tok" },
        wildcard
      )?.status
    ).toBe(403);
  });

  it("permits tokenless upgrades under --no-auth while keeping Host and Origin checks", () => {
    const noAuth = { allowedHostnames: LOOPBACK, expectedToken: "" };
    expect(checkChromiumWebsocketAccess({ host: "127.0.0.1:3001" }, noAuth)).toBeNull();
    expect(checkChromiumWebsocketAccess({ host: "evil.com:3001" }, noAuth)?.status).toBe(403);
    expect(
      checkChromiumWebsocketAccess({ host: "127.0.0.1:3001", origin: "https://evil.com" }, noAuth)
        ?.status
    ).toBe(403);
    // Even with a wildcard bind, --no-auth keeps the Host check against the
    // machine's allow-list to block DNS rebinding.
    const wildcardNoAuth = {
      allowedHostnames: LOOPBACK,
      hostGuardDisabled: true,
      expectedToken: "",
    };
    expect(checkChromiumWebsocketAccess({ host: "evil.com:3001" }, wildcardNoAuth)?.status).toBe(
      403
    );
  });
});

describe("checkTokenExemptAccess", () => {
  const policy = { allowedHostnames: LOOPBACK, expectedToken: "tok" };
  const local = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" };
  const lan = { remoteAddress: "192.168.1.50", localAddress: "192.168.1.10" };

  it("lets a local client in without a token", () => {
    expect(
      checkTokenExemptAccess({ headers: { host: "127.0.0.1:3001" }, socket: local }, policy)
    ).toBeNull();
  });

  it("refuses a network client without a token (wildcard-bind issue #2196)", () => {
    const denial = checkTokenExemptAccess(
      { headers: { host: "192.168.1.10:3001" }, socket: lan },
      policy
    );
    expect(denial?.status).toBe(401);
  });

  it("lets a network client in with the token", () => {
    expect(
      checkTokenExemptAccess(
        { headers: { host: "mac.tailnet:3001", authorization: "Bearer tok" }, socket: lan },
        policy
      )
    ).toBeNull();
  });

  it("treats a forwarded request as remote even on a loopback socket", () => {
    const denial = checkTokenExemptAccess(
      { headers: { "host": "127.0.0.1:3001", "x-forwarded-for": "203.0.113.9" }, socket: local },
      policy
    );
    expect(denial?.status).toBe(401);
  });

  it("keeps the Host check when auth is off (--no-auth)", () => {
    const noAuth = { allowedHostnames: LOOPBACK, expectedToken: "" };
    expect(
      checkTokenExemptAccess({ headers: { host: "evil.com:3001" }, socket: local }, noAuth)?.status
    ).toBe(403);
    expect(
      checkTokenExemptAccess({ headers: { host: "127.0.0.1:3001" }, socket: lan }, noAuth)
    ).toBeNull();
  });

  it("refuses a cross-origin page even with the token", () => {
    const denial = checkTokenExemptAccess(
      {
        headers: {
          host: "127.0.0.1:3001",
          origin: "https://evil.com",
          authorization: "Bearer tok",
        },
        socket: local,
      },
      policy
    );
    expect(denial?.status).toBe(403);
  });
});

describe("attachChromiumServerWebsocket — upgrade authorization wiring", () => {
  function setup(authorize: (req: IncomingMessage) => { status: number; error: string } | null) {
    const httpServer = new EventEmitter() as unknown as Server;
    const resolveServer = vi.fn((): ChromiumServer | null => null);
    attachChromiumServerWebsocket(httpServer, "/chromium-server/", resolveServer, authorize);
    const emitUpgrade = (
      headers: Record<string, string>,
      url = "/chromium-server/chromium-cdp-9222/ws"
    ) => {
      const socket = { destroy: vi.fn(), end: vi.fn() };
      (httpServer as unknown as EventEmitter).emit(
        "upgrade",
        { url, headers } as unknown as IncomingMessage,
        socket,
        Buffer.alloc(0)
      );
      return socket;
    };
    return { resolveServer, emitUpgrade };
  }

  const realAuthorize = (req: IncomingMessage) =>
    checkChromiumWebsocketAccess(req.headers, {
      allowedHostnames: LOOPBACK,
      expectedToken: "tok",
    });

  it("answers 401 and never resolves the device when the Bearer token is missing", () => {
    const { resolveServer, emitUpgrade } = setup(realAuthorize);
    const socket = emitUpgrade({ host: "127.0.0.1:3001" });
    expect(socket.end).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1\.1 401 Unauthorized/));
    expect(resolveServer).not.toHaveBeenCalled();
  });

  it("answers 403 and never resolves the device for a cross-origin upgrade", () => {
    const { resolveServer, emitUpgrade } = setup(realAuthorize);
    const socket = emitUpgrade({
      host: "127.0.0.1:3001",
      origin: "https://evil.com",
      authorization: "Bearer tok",
    });
    expect(socket.end).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1\.1 403 Forbidden/));
    expect(resolveServer).not.toHaveBeenCalled();
  });

  it("lets an authenticated upgrade reach resolveServer", () => {
    const { resolveServer, emitUpgrade } = setup(realAuthorize);
    // resolveServer returns null in this stub, so the socket is still destroyed
    // afterwards — but reaching resolveServer proves the auth gate passed.
    emitUpgrade({
      host: "127.0.0.1:3001",
      origin: "http://127.0.0.1:3001",
      authorization: "Bearer tok",
    });
    expect(resolveServer).toHaveBeenCalledTimes(1);
  });

  it("ignores upgrades for unrelated URLs without touching the socket", () => {
    const { resolveServer, emitUpgrade } = setup(() => null);
    const socket = emitUpgrade({ host: "127.0.0.1:3001" }, "/some/other/path");
    expect(socket.destroy).not.toHaveBeenCalled();
    expect(resolveServer).not.toHaveBeenCalled();
  });
});

// End-to-end over a REAL http.Server + REAL `ws` handshake, wired through
// `createHttpApp(...).attachChromiumWebsockets(server)` so the production auth
// callback is exercised verbatim.
describe("createHttpApp.attachChromiumWebsockets — real handshake (http.Server + ws client)", () => {
  const TOKEN = "testtoken";
  const DEVICE_ID = "chromium-cdp-9222";
  const originalToken = process.env.ARGENT_AUTH_TOKEN;
  let server: Server | undefined;
  let handle: HttpAppHandle | undefined;

  afterEach(async () => {
    handle?.dispose();
    handle = undefined;
    if (server) {
      const s = server;
      server = undefined;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    if (originalToken === undefined) delete process.env.ARGENT_AUTH_TOKEN;
    else process.env.ARGENT_AUTH_TOKEN = originalToken;
  });

  function makeRegistry(withSession: boolean): Registry {
    const urn = `${CHROMIUM_CDP_NAMESPACE}:${DEVICE_ID}`;
    const device = { events: new EventEmitter() } as unknown as ChromiumServer;
    const services = new Map<string, { instance: { api: { server: ChromiumServer } } | null }>();
    if (withSession) {
      services.set(urn, { instance: { api: { server: device } } });
    }
    return {
      services,
      getSnapshot: () => ({
        services: withSession
          ? new Map([[urn, { state: "running", dependents: new Set<string>() }]])
          : new Map(),
        namespaces: [],
        tools: [],
      }),
      getTool: () => undefined,
      invokeTool: async () => ({ ok: true }),
    } as unknown as Registry;
  }

  async function startServer(opts: {
    token?: string;
    bindHost?: string;
    withSession?: boolean;
  }): Promise<number> {
    if (opts.token === undefined) delete process.env.ARGENT_AUTH_TOKEN;
    else process.env.ARGENT_AUTH_TOKEN = opts.token;
    handle = createHttpApp(makeRegistry(opts.withSession ?? true), {
      bindHost: opts.bindHost,
    });
    server = createServer(handle.app);
    handle.attachChromiumWebsockets(server);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    return (server.address() as AddressInfo).port;
  }

  type HandshakeOutcome = "open" | number | "closed";

  function handshake(port: number, headers: Record<string, string>): Promise<HandshakeOutcome> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/chromium-server/${DEVICE_ID}/ws`, {
        headers,
      });
      let settled = false;
      const done = (r: HandshakeOutcome) => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* already torn down */
        }
        resolve(r);
      };
      ws.on("open", () => done("open"));
      ws.on("unexpected-response", (_req, res) => done(res.statusCode ?? "closed"));
      ws.on("error", () => done("closed"));
    });
  }

  it("rejects a local client without Authorization with 401 when ARGENT_AUTH_TOKEN is set", async () => {
    const port = await startServer({ token: TOKEN });
    expect(await handshake(port, {})).toBe(401);
    expect(await handshake(port, { Origin: `http://127.0.0.1:${port}` })).toBe(401);
    expect(await handshake(port, { Authorization: "Bearer wrong" })).toBe(401);
  });

  it("completes the 101 handshake when the valid Bearer token is sent", async () => {
    const port = await startServer({ token: TOKEN });
    expect(await handshake(port, { Authorization: `Bearer ${TOKEN}` })).toBe("open");
    expect(
      await handshake(port, {
        Origin: `http://127.0.0.1:${port}`,
        Authorization: `Bearer ${TOKEN}`,
      })
    ).toBe("open");
  });

  it("rejects a cross-origin handshake or DNS-rebinding Host with 403 even with the token", async () => {
    const port = await startServer({ token: TOKEN });
    expect(
      await handshake(port, { Origin: "https://evil.com", Authorization: `Bearer ${TOKEN}` })
    ).toBe(403);
    expect(
      await handshake(port, { Host: `evil.com:${port}`, Authorization: `Bearer ${TOKEN}` })
    ).toBe(403);
  });

  it("tears down an authenticated upgrade when no CDP session is resolved (no 101)", async () => {
    const port = await startServer({ token: TOKEN, withSession: false });
    expect(await handshake(port, { Authorization: `Bearer ${TOKEN}` })).toBe("closed");
  });

  it("enforces Bearer auth locally under a wildcard bind while allowing a remote Host with token", async () => {
    const port = await startServer({ token: TOKEN, bindHost: "0.0.0.0" });
    expect(await handshake(port, {})).toBe(401);
    expect(
      await handshake(port, {
        Host: `mac.tailnet:${port}`,
        Authorization: `Bearer ${TOKEN}`,
      })
    ).toBe("open");
    expect(
      await handshake(port, {
        Origin: "https://evil.com",
        Authorization: `Bearer ${TOKEN}`,
      })
    ).toBe(403);
  });

  it("allows tokenless upgrades under --no-auth while still refusing bad Origin/Host with 403", async () => {
    const port = await startServer({ token: "" });
    expect(await handshake(port, {})).toBe("open");
    expect(await handshake(port, { Origin: "https://evil.com" })).toBe(403);
    expect(await handshake(port, { Host: `evil.com:${port}` })).toBe(403);
  });
});

// Keep a targeted check on attachChromiumServerWebsocket itself (independent of
// createHttpApp) so direct callers of the helper stay covered.
describe("attachChromiumServerWebsocket — direct helper smoke check", () => {
  let server: Server;
  let port: number;
  const device = { events: new EventEmitter() } as unknown as ChromiumServer;

  beforeAll(async () => {
    server = createServer();
    attachChromiumServerWebsocket(
      server,
      "/chromium-server/",
      () => device,
      (req) =>
        checkChromiumWebsocketAccess(req.headers, {
          allowedHostnames: LOOPBACK,
          expectedToken: "tok",
        })
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("returns 401 without a token and 101 with the token", async () => {
    const attempt = (headers: Record<string, string>) =>
      new Promise<"open" | number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/chromium-server/dev/ws`, { headers });
        ws.on("open", () => {
          ws.close();
          resolve("open");
        });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.on("error", () => resolve(0));
      });
    expect(await attempt({})).toBe(401);
    expect(await attempt({ Authorization: "Bearer tok" })).toBe("open");
  });
});
