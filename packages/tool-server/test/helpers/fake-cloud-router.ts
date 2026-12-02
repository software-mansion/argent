import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for the Argent Cloud router's Android routes at
 * `0.0.24-android-pilot.5` (`sim-router/src/android/http.rs` and
 * `adapters/http/auth_handlers.rs` in the cloud repository), served over plain
 * HTTP on loopback.
 *
 * plus the read-only `GET /android/access` the router gains after it.
 *
 * Each API key stands for one kind of account the router knows:
 *
 * - `invited-android-only`: an invited organization without a runner
 *   subscription. Its login answers `android_only: true`.
 * - `paid-invited`: a key valid for iOS runners whose organization is also
 *   invited. Its login looks like any runner key's; only `/android/access`
 *   tells it apart.
 * - `paid`: a runner key without an Android invitation.
 * - anything else: refused with 401.
 *
 * Errors carry the router's codes (`4f236cf`): a refused key answers
 * `401 authentication_failed`, a bad bearer `401 invalid_token`, a missing plan
 * `403 android_access_not_enabled`.
 *
 * `behavior.access` replaces every `/android/access` answer, so a test can
 * play an outage, a revocation or a router that predates the route (`404`).
 *
 * `/android/adb` upgrades to a TCP connection to `adbTarget`.
 */
export interface FakeCloudRouter {
  url: string;
  requests: Array<{
    method: string;
    path: string;
    headers: http.IncomingHttpHeaders;
    body: unknown;
    at: number;
  }>;
  /** Answers per route, for a test to change. */
  behavior: {
    loginStatus: number | null;
    /** How long the login takes to answer. */
    loginDelayMs: number;
    /** Refuse every key, as the router does once the dashboard revoked it. */
    loginRefusesEveryKey: boolean;
    /**
     * Answers to the next acquires, in order, each after `delayMs`; then a
     * grant. `bodyDelayMs` sends the headers at once and the body that much later.
     */
    acquire: Array<{ status: number; body: unknown; delayMs?: number; bodyDelayMs?: number }>;
    /** Every release's answer, instead of `204`. */
    release: { status: number; body: unknown; delayMs?: number } | null;
    /** Drop every `/android/adb` connection without an answer, as an outage does. */
    adbReset: boolean;
    /** Every acquire's answer once `acquire` is used up, instead of a grant. */
    acquireDefault: { status: number; body: unknown } | null;
    /** A JSON refusal of `/android/adb` instead of the upgrade; `times` limits how often. */
    adbRefusal: { status: number; body: unknown; times?: number } | null;
    heartbeat: { status: number; body: unknown };
    access: { status: number; body: unknown } | null;
  };
  adbTarget: { port: number } | null;
  /** Acquires whose client went away before they were answered: the router drops them. */
  abandonedAsks: number;
  close(): Promise<void>;
}

export const LEASE = { lease_id: "lease-1", instance_id: "host1/emu-1", moq_token: "moq" };

export async function startFakeCloudRouter(): Promise<FakeCloudRouter> {
  const state: FakeCloudRouter = {
    url: "",
    requests: [],
    behavior: {
      loginStatus: null,
      loginDelayMs: 0,
      loginRefusesEveryKey: false,
      acquire: [],
      heartbeat: { status: 204, body: null },
      access: null,
      acquireDefault: null,
      adbRefusal: null,
      release: null,
      adbReset: false,
    },
    adbTarget: null,
    abandonedAsks: 0,
    close: async () => {},
  };
  const sockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: unknown;
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      } catch {
        body = null;
      }
      state.requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        at: Date.now(),
        body,
      });
      const reply = (status: number, payload: unknown) => {
        if (payload === null) {
          res.writeHead(status).end();
          return;
        }
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
      };
      const token = req.headers.authorization?.replace(/^Bearer /, "");

      const answerLogin = (): void => {
        if (state.behavior.loginRefusesEveryKey) {
          return reply(401, { error: "invalid API key", code: "authentication_failed" });
        }
        if (state.behavior.loginStatus !== null) {
          return reply(state.behavior.loginStatus, { error: "unavailable", code: "unavailable" });
        }
        const key = (body as { api_key?: string } | null)?.api_key;
        const allowAndroidOnly = (body as { allow_android_only?: boolean } | null)
          ?.allow_android_only;
        if (key === "paid" || key === "paid-invited") {
          return reply(200, { token: `token-${key}`, protocol_version: 9 });
        }
        if (key === "invited-android-only" && allowAndroidOnly === true) {
          return reply(200, { android_only: true, token: "token-android", protocol_version: 9 });
        }
        return reply(401, { error: "invalid API key", code: "authentication_failed" });
      };
      if (req.url === "/auth/login" && req.method === "POST") {
        if (state.behavior.loginDelayMs > 0) {
          setTimeout(answerLogin, state.behavior.loginDelayMs);
          return;
        }
        return answerLogin();
      }
      if (!token) return reply(401, { error: "missing token", code: "invalid_token" });
      if (req.url === "/android/access" && req.method === "GET") {
        if (state.behavior.access) {
          return reply(state.behavior.access.status, state.behavior.access.body);
        }
        if (token === "token-paid") {
          return reply(403, {
            error: "Android access is not enabled",
            code: "android_access_not_enabled",
          });
        }
        return reply(200, { enabled: true });
      }
      if (req.url === "/android/acquire" && req.method === "POST") {
        const next = state.behavior.acquire.shift() ??
          state.behavior.acquireDefault ?? { status: 200, body: LEASE };
        const delayMs = (next as { delayMs?: number }).delayMs ?? 0;
        const bodyDelayMs = (next as { bodyDelayMs?: number }).bodyDelayMs ?? 0;
        if (bodyDelayMs > 0) {
          const payload = JSON.stringify(next.body);
          res.writeHead(next.status, {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
          });
          res.flushHeaders();
          setTimeout(() => {
            if (!res.destroyed) res.end(payload);
          }, bodyDelayMs);
          return;
        }
        if (delayMs > 0) {
          // As the router does: an ask whose client is gone is dropped, not granted.
          let gone = false;
          res.on("close", () => {
            if (!res.writableEnded) {
              gone = true;
              state.abandonedAsks++;
            }
          });
          setTimeout(() => {
            if (!gone) reply(next.status, next.body);
          }, delayMs);
          return;
        }
        return reply(next.status, next.body);
      }
      if (req.url === "/android/heartbeat" && req.method === "POST") {
        return reply(state.behavior.heartbeat.status, state.behavior.heartbeat.body);
      }
      if (req.url === "/android/release" && req.method === "POST") {
        const answer = state.behavior.release;
        if (!answer) return reply(204, null);
        if (answer.delayMs) {
          setTimeout(() => reply(answer.status, answer.body), answer.delayMs);
          return;
        }
        return reply(answer.status, answer.body);
      }
      return reply(404, { error: "not found", code: "not_found" });
    });
  });

  server.on("upgrade", (req, socket, head) => {
    state.requests.push({
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      at: Date.now(),
      body: null,
    });
    sockets.add(socket as net.Socket);
    socket.on("close", () => sockets.delete(socket as net.Socket));
    if (state.behavior.adbReset) {
      socket.destroy();
      return;
    }
    const refusal = state.behavior.adbRefusal;
    if (refusal && refusal.times !== undefined && --refusal.times <= 0) {
      state.behavior.adbRefusal = null;
    }
    if (refusal) {
      const payload = JSON.stringify(refusal.body);
      socket.end(
        `HTTP/1.1 ${refusal.status} Refused\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`
      );
      return;
    }
    if (req.url !== "/android/adb" || req.headers.upgrade !== "radon-adb" || !state.adbTarget) {
      socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const target = net.connect(state.adbTarget.port, "127.0.0.1", () => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: radon-adb\r\n\r\n"
      );
      if (head.length) target.write(head);
      socket.pipe(target);
      target.pipe(socket);
    });
    sockets.add(target);
    target.on("close", () => {
      sockets.delete(target);
      socket.destroy();
    });
    target.on("error", () => socket.destroy());
    socket.on("error", () => target.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
