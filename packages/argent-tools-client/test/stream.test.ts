import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createToolsClient, errorBodyMessage } from "../src/tools-client.js";
import { ToolInvocationError } from "../src/errors.js";

let server: Server | undefined;

/**
 * Stand up a stub tool-server: GET /tools advertises one tool ("streamy",
 * no fileInputs so the file boundary stays out of the way); POST behavior is
 * supplied per test. ARGENT_TOOLS_URL routes the client at it.
 */
async function startServer(
  onInvoke: (req: IncomingMessage, res: ServerResponse) => void,
  tool = "streamy"
): Promise<void> {
  server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/tools") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ tools: [{ name: tool, description: "", inputSchema: {} }] }));
      return;
    }
    if (req.method === "POST" && req.url === `/tools/${tool}`) {
      onInvoke(req, res);
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server!.address() as AddressInfo;
  vi.stubEnv("ARGENT_TOOLS_URL", `http://127.0.0.1:${port}`);
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

describe("callTool progress streaming", () => {
  it("fires onProgress per NDJSON line and resolves with the terminal result", async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ event: "progress", data: { index: 0 } })}\n`);
      res.write(`${JSON.stringify({ event: "progress", data: { index: 1 } })}\n`);
      res.end(`${JSON.stringify({ event: "result", data: { ok: true }, note: "hi" })}\n`);
    });

    const events: unknown[] = [];
    const { callTool } = createToolsClient();
    const result = await callTool("streamy", {}, { onProgress: (e) => events.push(e) });

    expect(events).toEqual([{ index: 0 }, { index: 1 }]);
    expect(result.data).toEqual({ ok: true });
    expect(result.note).toBe("hi");
  });

  it("sends the Accept header for a plain tool only when a progress consumer is attached", async () => {
    const accepts: Array<string | undefined> = [];
    await startServer((req, res) => {
      accepts.push(req.headers.accept);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { ok: true } }));
    });

    const { callTool } = createToolsClient();
    await callTool("streamy", {});
    await callTool("streamy", {}, { onProgress: () => {} });

    expect(accepts[0] ?? "").not.toContain("application/x-ndjson");
    expect(accepts[1]).toContain("application/x-ndjson");
  });

  it("streams an e2e run without a progress consumer", async () => {
    // A buffered reply sends nothing until the test ends, and fetch gives up
    // after 300 s of silence: every caller of e2e-execute needs the stream.
    let accept: string | undefined;
    await startServer((req, res) => {
      accept = req.headers.accept;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ event: "progress", data: { index: 0 } })}\n`);
      res.end(`${JSON.stringify({ event: "result", data: { ok: true } })}\n`);
    }, "e2e-execute");

    const { callTool } = createToolsClient();
    const result = await callTool("e2e-execute", {});

    expect(accept).toContain("application/x-ndjson");
    expect(result.data).toEqual({ ok: true });
  });

  it("streams a boot-device on a WebDriver hub, which waits while the hub queues the session", async () => {
    const accepts: Array<string | undefined> = [];
    await startServer((req, res) => {
      accepts.push(req.headers.accept);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { ok: true } }));
    }, "boot-device");

    const { callTool } = createToolsClient();
    await callTool("boot-device", { udid: "webdriver:appium" });
    await callTool("boot-device", { udid: "0E3C1B0A-0000-0000-0000-000000000000" });

    expect(accepts[0]).toContain("application/x-ndjson");
    expect(accepts[1] ?? "").not.toContain("application/x-ndjson");
  });

  it("falls back to the buffered path against a pre-streaming server", async () => {
    // An old server ignores the Accept header and replies plain JSON.
    await startServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { ok: true } }));
    });

    const events: unknown[] = [];
    const { callTool } = createToolsClient();
    const result = await callTool("streamy", {}, { onProgress: (e) => events.push(e) });

    expect(events).toEqual([]);
    expect(result.data).toEqual({ ok: true });
  });

  it("rejects with the in-band terminal error", async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ event: "progress", data: { index: 0 } })}\n`);
      res.end(`${JSON.stringify({ event: "error", error: "kaput" })}\n`);
    });

    const events: unknown[] = [];
    const { callTool } = createToolsClient();
    await expect(callTool("streamy", {}, { onProgress: (e) => events.push(e) })).rejects.toThrow(
      "kaput"
    );
    expect(events).toEqual([{ index: 0 }]);
  });

  it("surfaces the terminal error line's failure signal as a ToolInvocationError", async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(
        `${JSON.stringify({
          event: "error",
          error: "flow file is not valid YAML",
          error_code: "FLOW_FILE_INVALID",
          error_kind: "validation",
        })}\n`
      );
    });

    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}, { onProgress: () => {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInvocationError);
    expect((err as ToolInvocationError).message).toBe("flow file is not valid YAML");
    expect((err as ToolInvocationError).errorCode).toBe("FLOW_FILE_INVALID");
    expect((err as ToolInvocationError).errorKind).toBe("validation");
  });

  it("surfaces a buffered JSON error response's failure signal the same way", async () => {
    await startServer((_req, res) => {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({ error: "boom", error_code: "FLOW_FILE_INVALID", error_kind: "validation" })
      );
    });

    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInvocationError);
    expect((err as ToolInvocationError).message).toBe("boom");
    expect((err as ToolInvocationError).errorKind).toBe("validation");
  });

  it("carries a 400's schema issue list beside its prose message", async () => {
    const issues = [{ code: "too_big", path: ["x"], message: "Too big: expected <=1" }];
    await startServer((_req, res) => {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "`x`: Too big: expected <=1. You sent: `x`.", issues }));
    });

    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}).catch((e: unknown) => e);
    expect((err as ToolInvocationError).issues).toEqual(issues);
  });

  it("reads the prose from `message`, leaving `error` to an older CLI", async () => {
    const issues = [{ code: "too_big", path: ["x"], message: "Too big: expected <=1" }];
    await startServer((_req, res) => {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          error: JSON.stringify(issues),
          message: "`x`: Too big: expected <=1. You sent: `x`.",
          issues,
        })
      );
    });

    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}).catch((e: unknown) => e);
    expect((err as ToolInvocationError).message).toBe("`x`: Too big: expected <=1. You sent: `x`.");
    expect((err as ToolInvocationError).issues).toEqual(issues);
  });

  it("keeps `error` as the message when the body carries no `issues`", async () => {
    await startServer((_req, res) => {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "boom", message: "something else entirely" }));
    });

    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}).catch((e: unknown) => e);
    expect((err as ToolInvocationError).message).toBe("boom");
  });

  it("leaves `issues` undefined when the body carries none, or a non-list", async () => {
    await startServer((_req, res) => {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "boom", issues: "not a list" }));
    });

    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}).catch((e: unknown) => e);
    expect((err as ToolInvocationError).issues).toBeUndefined();
  });

  it("rejects when the stream ends without a terminal line (connection lost)", async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ event: "progress", data: { index: 0 } })}\n`);
      res.end();
    });

    const { callTool } = createToolsClient();
    await expect(callTool("streamy", {}, { onProgress: () => {} })).rejects.toThrow(
      /without a result/
    );
  });
});

describe("callTool abort", () => {
  it("rejects with an AbortError and sends no request when already aborted", async () => {
    let invoked = false;
    await startServer((_req, res) => {
      invoked = true;
      res.end("{}");
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { callTool } = createToolsClient();
    const err = await callTool("streamy", {}, { signal: AbortSignal.abort() }).catch(
      (e: unknown) => e
    );
    expect((err as Error).name).toBe("AbortError");
    expect(invoked).toBe(false);
    // It stops before any request, also the /tools lookup.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects with the signal's reason while waiting for a buffered reply", async () => {
    let received!: () => void;
    const invoked = new Promise<void>((resolve) => (received = resolve));
    let disconnected!: () => void;
    const closed = new Promise<void>((resolve) => (disconnected = resolve));
    // Never answer: the call waits until the client aborts.
    // The response never ends, so its close means the client dropped the connection.
    await startServer((_req, res) => {
      res.on("close", disconnected);
      received();
    });

    const controller = new AbortController();
    const { callTool } = createToolsClient();
    const pending = callTool("streamy", {}, { signal: controller.signal });
    await invoked;
    controller.abort(new Error("gave up"));

    const err = await pending.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ToolInvocationError);
    expect((err as Error).message).toBe("gave up");
    // The tool-server sees the disconnect.
    await closed;
  });

  it("rejects, not resolves empty, when aborted mid-body", async () => {
    // Half a JSON body, then stall: the call waits in the body read.
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"data":');
    });

    // Abort only once the POST's headers are in, so the abort hits the body read.
    const controller = new AbortController();
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const res = await realFetch(input, init);
      if (init?.method === "POST") setImmediate(() => controller.abort());
      return res;
    });
    const { callTool } = createToolsClient();
    await expect(callTool("streamy", {}, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("stops reading the stream and fires no more progress events", async () => {
    let res!: ServerResponse;
    await startServer((_req, r) => {
      res = r;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      // One chunk, two lines: the abort must land between them.
      res.write(
        `${JSON.stringify({ event: "progress", data: { index: 0 } })}\n` +
          `${JSON.stringify({ event: "progress", data: { index: 1 } })}\n`
      );
    });

    const controller = new AbortController();
    const events: unknown[] = [];
    const { callTool } = createToolsClient();
    const err = await callTool(
      "streamy",
      {},
      {
        signal: controller.signal,
        onProgress: (e) => {
          events.push(e);
          controller.abort();
          res.write(`${JSON.stringify({ event: "progress", data: { index: 2 } })}\n`);
          res.end(`${JSON.stringify({ event: "result", data: { ok: true } })}\n`);
        },
      }
    ).catch((e: unknown) => e);

    expect((err as Error).name).toBe("AbortError");
    expect(events).toEqual([{ index: 0 }]);
  });
});

describe("errorBodyMessage", () => {
  it("takes the prose only when the body is the validation pair", () => {
    const issues = [{ code: "too_big", path: ["x"], message: "Too big" }];
    expect(errorBodyMessage({ error: "[...]", message: "prose", issues })).toBe("prose");
    expect(errorBodyMessage({ error: "boom", message: "prose" })).toBe("boom");
    expect(errorBodyMessage({ error: "boom" })).toBe("boom");
    expect(errorBodyMessage({ message: "prose" })).toBe("prose");
    expect(errorBodyMessage({})).toBeUndefined();
  });
});

describe("callTool failure reported in the result", () => {
  it("carries the result line's failure on the NDJSON path", async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(
        `${JSON.stringify({ event: "result", data: { ok: false }, failure: "e2e test failed" })}\n`
      );
    });

    const { callTool } = createToolsClient();
    const result = await callTool("streamy", {}, { onProgress: () => {} });
    expect(result.data).toEqual({ ok: false });
    expect(result.failure).toBe("e2e test failed");
  });

  it("leaves failure unset when the result line's failure is not a string", async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.end(`${JSON.stringify({ event: "result", data: { ok: false }, failure: true })}\n`);
    });

    const { callTool } = createToolsClient();
    const result = await callTool("streamy", {}, { onProgress: () => {} });
    expect(result).not.toHaveProperty("failure");
  });

  it("carries the body's failure on the buffered JSON path", async () => {
    await startServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: { ok: false }, failure: "e2e test failed" }));
    });

    const { callTool } = createToolsClient();
    const result = await callTool("streamy", {});
    expect(result.failure).toBe("e2e test failed");
  });

  it("leaves failure unset when the server sends none or a non-string", async () => {
    let body: unknown = { data: { ok: true } };
    await startServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    });

    const { callTool } = createToolsClient();
    expect(await callTool("streamy", {})).not.toHaveProperty("failure");
    body = { data: { ok: true }, failure: true };
    expect(await callTool("streamy", {})).not.toHaveProperty("failure");
  });
});
