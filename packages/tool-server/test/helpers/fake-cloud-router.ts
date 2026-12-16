import * as http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for the two Argent Cloud router routes Argent reads itself
 * (`adapters/http/auth_handlers.rs` and `adapters/http/leases_handlers.rs` in
 * the cloud repository), served over plain HTTP on loopback: `POST
 * /auth/login` and `GET /leases`.
 *
 * Each API key stands for one kind of account the router knows:
 *
 * - `invited-android-only`: an invited organization without a runner
 *   subscription. Its login answers `android_only: true`.
 * - `paid-invited`: a key valid for iOS runners whose organization is also
 *   invited. Its login looks like any runner key's; only `GET /leases`
 *   (`platforms: ["ios", "android"]`) tells it apart.
 * - `paid`: a runner key without an Android invitation (`platforms: ["ios"]`).
 * - anything else: refused with 401.
 *
 * `behavior.access` replaces every `GET /leases` answer, so a test can play an
 * outage, a revocation or a router that predates the `platforms` field.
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
    /** Issue a distinct token on each login call (e.g. to test 401 refresh). */
    rotateLoginTokens: boolean;
    access: { status: number; body: unknown } | null;
    configs:
      | { status: number; body: unknown; delayMs?: number }
      | ((token: string) => { status: number; body: unknown; delayMs?: number })
      | null;
  };
  close(): Promise<void>;
}

export async function startFakeCloudRouter(): Promise<FakeCloudRouter> {
  const state: FakeCloudRouter = {
    url: "",
    requests: [],
    behavior: {
      loginStatus: null,
      loginDelayMs: 0,
      loginRefusesEveryKey: false,
      rotateLoginTokens: false,
      access: null,
      configs: null,
    },
    close: async () => {},
  };

  let loginSeq = 0;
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
        const suffix = state.behavior.rotateLoginTokens ? `-${++loginSeq}` : "";
        if (key === "paid" || key === "paid-invited") {
          return reply(200, { token: `token-${key}${suffix}`, protocol_version: 9 });
        }
        if (key === "invited-android-only" && allowAndroidOnly === true) {
          return reply(200, {
            android_only: true,
            token: `token-android${suffix}`,
            protocol_version: 9,
          });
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
      if (req.url === "/leases" && req.method === "GET") {
        if (state.behavior.access) {
          return reply(state.behavior.access.status, state.behavior.access.body);
        }
        const platforms =
          token.startsWith("token-paid-") || token === "token-paid"
            ? token.startsWith("token-paid-invited")
              ? ["ios", "android"]
              : ["ios"]
            : token.startsWith("token-android")
              ? ["android"]
              : ["ios", "android"];
        return reply(200, { leases: [], platforms });
      }
      if (req.url === "/android/configs" && req.method === "GET") {
        if (state.behavior.configs) {
          const answer =
            typeof state.behavior.configs === "function"
              ? state.behavior.configs(token)
              : state.behavior.configs;
          const { status, body: payload, delayMs } = answer;
          if (delayMs && delayMs > 0) {
            setTimeout(() => reply(status, payload), delayMs);
            return;
          }
          return reply(status, payload);
        }
        return reply(404, { error: "not found", code: "not_found" });
      }
      return reply(404, { error: "not found", code: "not_found" });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
