import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import {
  checkChromiumWebsocketAccess,
  checkTokenExemptAccess,
  isWebsocketUpgradeAllowed,
} from "../src/http";
import { attachChromiumServerWebsocket } from "../src/chromium-server/http-api";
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
const guard = { allowedHostnames: LOOPBACK };

describe("isWebsocketUpgradeAllowed", () => {
  it("allows the in-process preview UI (loopback Host + same-origin Origin)", () => {
    expect(
      isWebsocketUpgradeAllowed({ host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001" }, guard)
    ).toBe(true);
    expect(
      isWebsocketUpgradeAllowed({ host: "localhost:9000", origin: "http://localhost:9000" }, guard)
    ).toBe(true); // SSH tunnel on another local port
    expect(
      isWebsocketUpgradeAllowed({ host: "[::1]:3001", origin: "http://[::1]:3001" }, guard)
    ).toBe(true);
  });

  it("allows a non-browser client on loopback (no Origin header)", () => {
    expect(isWebsocketUpgradeAllowed({ host: "127.0.0.1:3001" }, guard)).toBe(true);
  });

  it("rejects a cross-origin browser page (CSWSH — the reported issue)", () => {
    expect(
      isWebsocketUpgradeAllowed({ host: "127.0.0.1:3001", origin: "https://evil.com" }, guard)
    ).toBe(false);
    expect(
      isWebsocketUpgradeAllowed(
        { host: "127.0.0.1:3001", origin: "http://attacker.example:8080" },
        guard
      )
    ).toBe(false);
  });

  it("rejects a page from another local server on a different port", () => {
    expect(
      isWebsocketUpgradeAllowed({ host: "localhost:3001", origin: "http://localhost:5173" }, guard)
    ).toBe(false);
    expect(
      isWebsocketUpgradeAllowed({ host: "127.0.0.1:3001", origin: "http://localhost:3001" }, guard)
    ).toBe(false);
  });

  it("rejects an opaque / 'null' Origin (sandboxed iframe, file://)", () => {
    expect(isWebsocketUpgradeAllowed({ host: "127.0.0.1:3001", origin: "null" }, guard)).toBe(
      false
    );
  });

  it("rejects a DNS-rebinding Host (public hostname resolving to 127.0.0.1)", () => {
    expect(isWebsocketUpgradeAllowed({ host: "evil.com:3001" }, guard)).toBe(false);
    expect(
      isWebsocketUpgradeAllowed({ host: "evil.com:3001", origin: "http://127.0.0.1:3001" }, guard)
    ).toBe(false);
  });

  it("rejects a missing Host header", () => {
    expect(isWebsocketUpgradeAllowed({}, guard)).toBe(false);
    expect(isWebsocketUpgradeAllowed({ origin: "http://127.0.0.1:3001" }, guard)).toBe(false);
  });

  it("honors an explicit non-loopback bind host", () => {
    const bound = {
      allowedHostnames: new Set([...LOOPBACK, "192.168.92.208"]),
    };
    expect(
      isWebsocketUpgradeAllowed(
        { host: "192.168.92.208:3001", origin: "http://192.168.92.208:3001" },
        bound
      )
    ).toBe(true);
    expect(
      isWebsocketUpgradeAllowed({ host: "192.168.92.208:3001", origin: "https://evil.com" }, bound)
    ).toBe(false);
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

describe("checkChromiumWebsocketAccess", () => {
  const policy = { allowedHostnames: LOOPBACK, expectedToken: "tok" };
  const local = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" };

  it("refuses a local client without the token (issue #2317)", () => {
    const denial = checkChromiumWebsocketAccess(
      { headers: { host: "127.0.0.1:3001" }, socket: local },
      policy
    );
    expect(denial?.status).toBe(401);
  });

  it("refuses a wrong token", () => {
    const denial = checkChromiumWebsocketAccess(
      { headers: { host: "127.0.0.1:3001", authorization: "Bearer nope" }, socket: local },
      policy
    );
    expect(denial?.status).toBe(401);
  });

  it("lets a client with the token in", () => {
    expect(
      checkChromiumWebsocketAccess(
        { headers: { host: "127.0.0.1:3001", authorization: "Bearer tok" }, socket: local },
        policy
      )
    ).toBeNull();
  });

  it("keeps the Host check and needs no token when auth is off (--no-auth)", () => {
    const noAuth = { allowedHostnames: LOOPBACK, expectedToken: "" };
    expect(
      checkChromiumWebsocketAccess({ headers: { host: "127.0.0.1:3001" }, socket: local }, noAuth)
    ).toBeNull();
    expect(
      checkChromiumWebsocketAccess({ headers: { host: "evil.com:3001" }, socket: local }, noAuth)
        ?.status
    ).toBe(403);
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

  const local = { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" };
  const realAuthorize = (req: IncomingMessage) =>
    checkChromiumWebsocketAccess(
      { headers: req.headers, socket: local },
      { allowedHostnames: LOOPBACK, expectedToken: "tok" }
    );

  it("answers 403 and never resolves the device for a cross-origin upgrade", () => {
    const { resolveServer, emitUpgrade } = setup(realAuthorize);
    const socket = emitUpgrade({ host: "127.0.0.1:3001", origin: "https://evil.com" });
    expect(socket.end).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1\.1 403 /));
    expect(resolveServer).not.toHaveBeenCalled();
  });

  it("lets an allowed upgrade reach resolveServer", () => {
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

// End-to-end over a REAL http.Server + REAL `ws` handshake (not the synthetic
// EventEmitter above). Proves two things the unit/wiring tests structurally
// cannot: (1) an AUTHORIZED upgrade actually completes to a 101 and yields an
// open socket via wss.handleUpgrade → bindWsToServer; (2) a denied upgrade (or
// one with no device) is torn down at the wire with no 101 — observed by the
// client, not just an internal stub.
describe("attachChromiumServerWebsocket — real handshake (http.Server + ws client)", () => {
  let server: Server;
  let port: number;
  // When true, resolve to a minimal real ChromiumServer so an allowed upgrade
  // reaches 101 — bindWsToServer only touches `.events`, so an EventEmitter is
  // sufficient. When false, the device is "absent" (resolveServer → null).
  let resolvable = true;
  const device = { events: new EventEmitter() } as unknown as ChromiumServer;

  beforeAll(async () => {
    server = createServer();
    attachChromiumServerWebsocket(
      server,
      "/chromium-server/",
      () => (resolvable ? device : null),
      (req) =>
        checkChromiumWebsocketAccess(req, { allowedHostnames: LOOPBACK, expectedToken: "tok" })
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Connect with crafted headers; settle to "open" (101) or "rejected" (no 101)
  // — never hang. A ws client sends no Origin unless one is supplied here, and
  // honors an explicit Host override (used for the DNS-rebind case).
  function handshake(headers: Record<string, string>): Promise<"open" | "rejected"> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/chromium-server/dev/ws`, { headers });
      let settled = false;
      const done = (r: "open" | "rejected") => {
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
      ws.on("error", () => done("rejected"));
      ws.on("unexpected-response", () => done("rejected"));
    });
  }

  const auth = { Authorization: "Bearer tok" };

  it("completes the 101 handshake for a same-origin loopback client with the token", async () => {
    resolvable = true;
    expect(await handshake({ ...auth, Origin: `http://127.0.0.1:${port}` })).toBe("open");
  });

  it("completes for a non-browser client that sends the token and no Origin", async () => {
    resolvable = true;
    expect(await handshake(auth)).toBe("open");
  });

  it("rejects a local client without the token at the wire (issue #2317)", async () => {
    resolvable = true;
    expect(await handshake({})).toBe("rejected");
    expect(await handshake({ Origin: `http://127.0.0.1:${port}` })).toBe("rejected");
  });

  it("rejects a wrong token at the wire", async () => {
    resolvable = true;
    expect(await handshake({ Authorization: "Bearer nope" })).toBe("rejected");
  });

  it("rejects a cross-origin browser handshake at the wire (CSWSH, no 101)", async () => {
    resolvable = true;
    expect(await handshake({ ...auth, Origin: "https://evil.com" })).toBe("rejected");
  });

  it("rejects a DNS-rebinding Host at the wire", async () => {
    resolvable = true;
    expect(await handshake({ Host: `evil.com:${port}` })).toBe("rejected");
  });

  it("tears down an authorized upgrade when no device is resolved (no 101)", async () => {
    resolvable = false; // auth passes; resolveServer returns null
    expect(await handshake(auth)).toBe("rejected");
  });
});
