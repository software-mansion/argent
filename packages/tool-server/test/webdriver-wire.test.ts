import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { newSession } from "../src/utils/webdriver/wire";

let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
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
