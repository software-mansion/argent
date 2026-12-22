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

/** The error of a command that the hub refuses with `message`. */
async function refusedWith(message: string): Promise<Error> {
  server = createServer((_request, response) => {
    response.writeHead(500).end(JSON.stringify({ value: { error: "unknown error", message } }));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const hub = { url: `http://127.0.0.1:${port}`, headers: {} };
  return wireCommand(hub, "GET", "/source", undefined, 5_000).then(
    () => expect.unreachable("the hub refused the command"),
    (err) => err
  );
}

describe("WebDriver error text", () => {
  it("leaves out the typed text of an adb command that Appium quotes", async () => {
    const error = await refusedWith(
      "Error executing adbExec. Original error: 'Command 'adb -P 5037 shell input text " +
        "p&-ss%sword1' exited with code 1'; Command output: bad argument p&-ss%sword1"
    );

    expect(error.message).toContain("Error executing adbExec");
    expect(error.message).not.toContain("word1");
  });
});

describe("WebDriver session that takes no more commands", () => {
  it("counts a session as gone after UiAutomator2's helper on the phone died", async () => {
    const message =
      "'GET /source' cannot be proxied to UiAutomator2 server because the instrumentation " +
      "process is not running (probably crashed)";

    expect(isSessionGone(await refusedWith(message))).toBe(true);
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

  it("follows the redirects a hub answers until the session is ready", async () => {
    const requests: string[] = [];
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      if (requests.length < 3) {
        res.writeHead(303, { Location: `/wd/hub/starting/${requests.length}` }).end();
        return;
      }
      res.end(JSON.stringify({ value: { sessionId: "s1", capabilities: {} } }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const hub = { url: `http://127.0.0.1:${port}/wd/hub`, headers: { Authorization: "key" } };

    await expect(newSession(hub, {}, 5_000)).resolves.toMatchObject({ sessionId: "s1" });
    expect(requests).toEqual([
      "POST /wd/hub/session key",
      "GET /wd/hub/starting/1 key",
      "GET /wd/hub/starting/2 key",
    ]);
  });
});
