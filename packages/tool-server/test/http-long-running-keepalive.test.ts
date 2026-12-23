import { describe, it, expect, vi, afterEach } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { Agent } from "undici";
import { z } from "zod";
import { Registry, type ToolDefinition } from "@argent/registry";
import { createHttpApp, type HttpAppHandle } from "../src/http";

vi.mock("../src/utils/update-checker", () => ({
  getUpdateState: vi.fn(() => ({
    updateAvailable: false,
    updateInstallable: false,
    installableVersion: null,
    latestVersion: null,
    latestPublishedAt: null,
    minReleaseAgeMs: 0,
    currentVersion: "1.0.0",
  })),
  isUpdateNoteSuppressed: vi.fn(() => false),
  suppressUpdateNote: vi.fn(),
}));

// Stand in for the 300 s that Node's fetch waits for the head and for each
// chunk of the body, and for the 60 s a default nginx waits for each read.
const FETCH_IDLE_TIMEOUT_MS = 500;
const PROXY_READ_TIMEOUT_MS = 500;
const TOOL_RUN_MS = 1_500;
const RESULT = { traceFile: "/tmp/run.trace" };
const LATE_STREAM = { "x-argent-late-stream": "1" };

function afterToolRun<T>(outcome: () => T): Promise<T> {
  return new Promise((resolve) => setTimeout(resolve, TOOL_RUN_MS)).then(outcome);
}

function ndjsonLines(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/**
 * Reads a reply the way a reverse proxy does: every byte, and failing once the
 * upstream sends nothing for its read timeout.
 */
function readAsProxy(url: string, headers: Record<string, string>): Promise<string> {
  const { hostname, port, pathname } = new URL(url);
  const head = [
    `POST ${pathname} HTTP/1.1`,
    `Host: ${hostname}:${port}`,
    "Content-Type: application/json",
    "Content-Length: 2",
    "Connection: close",
    ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
  ];
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect(Number(port), hostname, () =>
      socket.write(`${head.join("\r\n")}\r\n\r\n{}`)
    );
    socket.setTimeout(PROXY_READ_TIMEOUT_MS, () => {
      socket.destroy();
      reject(new Error(`the upstream sent nothing for ${PROXY_READ_TIMEOUT_MS} ms`));
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString()));
    socket.on("error", reject);
  });
}

describe("a long-running tool that outlasts fetch's idle timeout", () => {
  let handle: HttpAppHandle;
  let server: http.Server;
  const dispatcher = new Agent({
    headersTimeout: FETCH_IDLE_TIMEOUT_MS,
    bodyTimeout: FETCH_IDLE_TIMEOUT_MS,
  });

  afterEach(async () => {
    handle?.dispose();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  async function serveSlowTool(execute = () => afterToolRun(() => RESULT)): Promise<string> {
    const registry = new Registry();
    registry.registerTool({
      id: "slow-stop",
      description: "stub",
      zodSchema: z.object({}),
      longRunning: true,
      services: () => ({}),
      execute,
    } as ToolDefinition<Record<string, never>>);
    handle = createHttpApp(registry, { replyKeepAliveMs: 100 });
    server = http.createServer(handle.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/tools/slow-stop`;
  }

  function post(url: string, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
      dispatcher,
    } as RequestInit);
  }

  it("turns a buffered call that is still running into a stream that ends with the result", async () => {
    const res = await post(await serveSlowTool(), LATE_STREAM);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(ndjsonLines(await res.text())).toEqual([{ event: "result", data: RESULT }]);
  }, 10_000);

  it("ends with the error line when the tool fails after the reply turned into a stream", async () => {
    const failing = () =>
      afterToolRun(() => {
        throw new Error("xctrace exited with code 2");
      });
    const res = await post(await serveSlowTool(failing), LATE_STREAM);
    const lines = ndjsonLines(await res.text());

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: "error",
      error: expect.stringContaining("xctrace exited with code 2"),
    });
  }, 10_000);

  it("ends a streamed call with its result line", async () => {
    const res = await post(await serveSlowTool(), { Accept: "application/x-ndjson" });

    expect(ndjsonLines(await res.text())).toEqual([{ event: "result", data: RESULT }]);
  }, 10_000);

  // nginx takes the first status line it reads as the final response, a 1xx
  // included, and then holds every later byte as that response's body.
  it("gives a proxy its final 200 head and a byte within each read timeout", async () => {
    const reply = await readAsProxy(await serveSlowTool(), LATE_STREAM);

    expect(reply.split("\r\n")[0]).toBe("HTTP/1.1 200 OK");
    expect(reply).toContain(JSON.stringify({ event: "result", data: RESULT }));
  }, 10_000);
});
