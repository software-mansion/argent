import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createToolsClient } from "../src/tools-client.js";
import { ToolInvocationError } from "../src/errors.js";

let server: Server | undefined;

/**
 * A stub tool-server whose long-running "profiler-stop" is still running past
 * the keep-alive interval: a call that allows it gets a stream with a
 * keep-alive line, then `lastLine`.
 */
async function startServer(lastLine: object): Promise<void> {
  server = createServer((req, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/tools") {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          tools: [{ name: "profiler-stop", description: "", inputSchema: {}, longRunning: true }],
        })
      );
      return;
    }
    if (req.headers["x-argent-late-stream"] !== "1") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "This call does not read a reply that turned into a stream" })
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write("\n");
    setTimeout(() => res.end(`${JSON.stringify(lastLine)}\n`), 20);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server!.address() as AddressInfo;
  vi.stubEnv("ARGENT_TOOLS_URL", `http://127.0.0.1:${port}`);
}

afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

describe("a buffered long-running call the tool-server turned into a stream", () => {
  it("resolves with the result line", async () => {
    await startServer({ event: "result", data: { traceFile: "/tmp/run.trace" } });

    const { callTool } = createToolsClient();

    await expect(callTool("profiler-stop", {})).resolves.toMatchObject({
      data: { traceFile: "/tmp/run.trace" },
    });
  });

  it("throws the error line", async () => {
    await startServer({
      event: "error",
      error: "xctrace exited with code 2",
      error_code: "TOOL_EXECUTION_FAILED",
    });

    const { callTool } = createToolsClient();
    const call = callTool("profiler-stop", {});

    await expect(call).rejects.toBeInstanceOf(ToolInvocationError);
    await expect(call).rejects.toMatchObject({
      message: "xctrace exited with code 2",
      errorCode: "TOOL_EXECUTION_FAILED",
    });
  });
});
