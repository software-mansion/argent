import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { isSessionGone, newSession, wireCommand } from "../src/utils/webdriver/wire";

let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

describe("WebDriver hub that is down", () => {
  it("names the reason for a host name with several addresses, such as localhost", async () => {
    const hub = { url: "http://localhost:59999", headers: {} };

    await expect(wireCommand(hub, "GET", "/status", undefined, 5_000)).rejects.toThrow(
      /Cannot reach the WebDriver hub at localhost:59999: .*ECONNREFUSED/
    );
  });
});

describe("WebDriver session that takes no more commands", () => {
  it("counts a session as gone after UiAutomator2's helper on the phone died", async () => {
    const message =
      "'GET /source' cannot be proxied to UiAutomator2 server because the instrumentation " +
      "process is not running (probably crashed)";
    server = createServer((_request, response) => {
      response.writeHead(500).end(JSON.stringify({ value: { error: "unknown error", message } }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const hub = { url: `http://127.0.0.1:${port}`, headers: {} };

    const error = await wireCommand(hub, "GET", "/source", undefined, 5_000).catch((err) => err);

    expect(isSessionGone(error)).toBe(true);
  });
});

describe("WebDriver new session", () => {
  it("says the hub did not start a session in time, as a cloud queueing it", async () => {
    server = createServer(() => {});
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    await expect(
      newSession({ url: `http://127.0.0.1:${port}/wd/hub`, headers: {} }, {}, 200)
    ).rejects.toThrow(/did not start a session within .*queues new sessions/);
  });
});
