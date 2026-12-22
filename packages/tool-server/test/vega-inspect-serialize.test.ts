/**
 * On a VVD, overlapping toolkit `getPageSource` requests fail with "socket hang
 * up". A wait tool that hits its deadline leaves its read running, so the
 * describe that follows must queue behind it rather than overlap it.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";

// The forward "returns" the fake toolkit's port.
let toolkitPort = 0;
const vegaForward = vi.fn(async (..._a: unknown[]) => toolkitPort);
vi.mock("../src/utils/vega-bridge", () => ({
  vegaForward: (...a: unknown[]) => vegaForward(...a),
}));
vi.mock("../src/utils/vega-target", () => ({
  resolveVegaTarget: async () => ({ kind: "vvd", serial: "emulator-5554", consolePort: 5554 }),
}));

import { __resetVegaForwardsForTests, fetchVegaPageSource } from "../src/utils/vega-inspect";

const PAGE = '<root><window width="1920" height="1080"></window></root>';

let server: Server | undefined;

afterEach(async () => {
  vegaForward.mockClear();
  __resetVegaForwardsForTests();
  if (server) {
    server.close();
    await once(server, "close").catch(() => {});
    server = undefined;
  }
});

/** Fake toolkit that, like the real one, fails every request that overlaps another. */
async function singleFlightToolkit(): Promise<{ maxInFlight: () => number }> {
  let inFlight = 0;
  let max = 0;
  server = createServer((req, res) => {
    inFlight += 1;
    max = Math.max(max, inFlight);
    req.resume();
    setTimeout(() => {
      const overlapped = max > 1;
      inFlight -= 1;
      if (overlapped) {
        res.destroy();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: PAGE }));
    }, 30);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  toolkitPort = (server.address() as AddressInfo).port;
  return { maxInFlight: () => max };
}

describe("fetchVegaPageSource serializes reads of one VVD", () => {
  it("never sends a second getPageSource while one is in flight", async () => {
    const toolkit = await singleFlightToolkit();

    const results = await Promise.allSettled([
      fetchVegaPageSource("amazon-test", 2000),
      fetchVegaPageSource("amazon-test", 2000),
      fetchVegaPageSource("amazon-test", 2000),
    ]);

    expect(toolkit.maxInFlight()).toBe(1);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
  });

  it("fails a response cut off mid-body and lets the next read through", async () => {
    let requests = 0;
    server = createServer((req, res) => {
      requests += 1;
      req.resume();
      res.setHeader("content-type", "application/json");
      if (requests === 1) {
        res.write('{"jsonrpc":"2.0","id":1,"result":"<root');
        setTimeout(() => res.destroy(), 20);
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: PAGE }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    toolkitPort = (server.address() as AddressInfo).port;
    const hung = new Promise<string>((r) => setTimeout(() => r("hung"), 1000));

    const [cut, next] = await Promise.all([
      Promise.race([
        fetchVegaPageSource("amazon-test", 2000).then(
          () => "ok",
          () => "rejected"
        ),
        hung,
      ]),
      Promise.race([fetchVegaPageSource("amazon-test", 2000), hung]),
    ]);

    expect(cut).toBe("rejected");
    expect(next).toBe(PAGE);
    expect(requests).toBe(2);
  });

  it("forwards once per device and reuses the port across reads", async () => {
    await singleFlightToolkit();

    await fetchVegaPageSource("amazon-test", 2000);
    await fetchVegaPageSource("amazon-test", 2000);

    expect(vegaForward).toHaveBeenCalledTimes(1);
  });

  it("forwards again when the cached port refuses the connection", async () => {
    await singleFlightToolkit();
    const livePort = toolkitPort;
    vegaForward.mockReset();
    // A port nothing listens on: the cached forward of a reconnected device.
    const dead = createServer();
    dead.listen(0, "127.0.0.1");
    await once(dead, "listening");
    const deadPort = (dead.address() as AddressInfo).port;
    dead.close();
    await once(dead, "close");
    vegaForward.mockResolvedValueOnce(deadPort).mockResolvedValueOnce(livePort);

    await expect(fetchVegaPageSource("amazon-test", 2000)).resolves.toBe(PAGE);
    expect(vegaForward).toHaveBeenCalledTimes(2);
  });
});
