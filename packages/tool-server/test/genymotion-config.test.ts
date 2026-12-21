import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { genymotion } from "../src/utils/remote-adb/genymotion";
import { startInstance } from "../src/utils/remote-adb/genymotion/api";
import { genymotionConfig } from "../src/utils/remote-adb/genymotion/config";

const ENV = ["GENYMOTION_API_TOKEN", "GM_PLATFORM_BASE_URL", "ARGENT_GENYMOTION_MAX_RUN_MINUTES"];
const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
let server: Server | undefined;

afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  server?.close();
  server = undefined;
});

describe("Genymotion SaaS run limit", () => {
  it.each(["abc", "1.5", "28801", "-5"])(
    "refuses to start a device with %s minutes",
    async (value) => {
      process.env.GENYMOTION_API_TOKEN = "token";
      process.env.GM_PLATFORM_BASE_URL = "http://127.0.0.1:1";
      process.env.ARGENT_GENYMOTION_MAX_RUN_MINUTES = value;
      genymotion.capture();
      await expect(genymotion.start("recipe", "name", AbortSignal.timeout(1_000))).rejects.toThrow(
        `ARGENT_GENYMOTION_MAX_RUN_MINUTES is '${value}'`
      );
    }
  );

  it("sends a 120-minute run limit when none is set, and reads the limit from the answer", async () => {
    let sent: unknown;
    let path: string | undefined;
    server = createServer((req, res) => {
      path = req.url;
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        sent = JSON.parse(body);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            uuid: "u-1",
            name: "n",
            state: "CREATING",
            timeouts: { global: 30, inactivity: 0 },
          })
        );
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    process.env.GENYMOTION_API_TOKEN = "token";
    process.env.GM_PLATFORM_BASE_URL = `http://127.0.0.1:${port}/`;
    delete process.env.ARGENT_GENYMOTION_MAX_RUN_MINUTES;
    genymotion.capture();
    const instance = await startInstance(genymotionConfig()!, "recipe", "n");
    expect(sent).toMatchObject({ timeouts: { inactivity: 0, global: 120 } });
    expect(instance.maxRunMinutes).toBe(30);
    expect(path).toBe("/v1/recipes/recipe/start-disposable");
  });
});
