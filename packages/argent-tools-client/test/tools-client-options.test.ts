import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createServer, type Server, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

// link-config.ts captures ~/.argent/link.json at module load; an isolated HOME
// keeps a developer's real link out of the "never spawns" case.
let createToolsClient: typeof import("../src/tools-client.js").createToolsClient;
let ToolInvocationError: typeof import("../src/errors.js").ToolInvocationError;
let TEST_HOME: string;
let restoreHome: () => void;

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-tools-client-options-test-"));
  restoreHome = redirectHomeTo(TEST_HOME);
  vi.resetModules();
  ({ createToolsClient } = await import("../src/tools-client.js"));
  ({ ToolInvocationError } = await import("../src/errors.js"));
});

afterAll(() => {
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

let server: Server;
let url: string;
let requests: Array<{ method: string; url: string; body: string }>;
let uploadStatus: number;
let runFlowData: unknown;
let runFlowFailure: string | undefined;
let runFlowStreams: boolean;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

beforeEach(async () => {
  requests = [];
  uploadStatus = 200;
  runFlowData = { ok: true };
  runFlowFailure = undefined;
  runFlowStreams = true;
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    requests.push({ method: req.method ?? "", url: req.url ?? "", body });
    const json = (payload: unknown, contentType = "application/json") => {
      res.writeHead(200, { "Content-Type": contentType });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "GET" && req.url === "/tools") {
      return json({
        tools: [
          {
            name: "slow",
            description: "",
            inputSchema: {},
            longRunning: true,
            outputHint: "image",
          },
          {
            name: "reinstall-app",
            description: "",
            inputSchema: {},
            fileInputs: [{ target: "appPath", path: "${appPath}", kind: "tar-upload" }],
          },
          {
            name: "record",
            description: "",
            inputSchema: {},
            fileInputs: [{ target: "project_root", path: "${project_root}", kind: "probe" }],
          },
          {
            name: "run-flow",
            description: "",
            inputSchema: {},
            fileInputs: [
              { target: "e2e_test_path", path: "${e2e_test_path}", kind: "file", collect: "flow" },
            ],
          },
          {
            // A tool-server older than the e2e_test_path rename.
            name: "flow-execute",
            description: "",
            inputSchema: {},
            fileInputs: [{ target: "flow_path", path: "${flow_path}", kind: "file" }],
          },
        ],
      });
    }
    if (req.method === "POST" && req.url === "/upload" && uploadStatus === 413) {
      // A proxy's own page: the tool-server never saw the body.
      res.writeHead(413, { "Content-Type": "text/html" });
      res.end("<html>413 Request Entity Too Large</html>");
      return;
    }
    if (req.method === "POST" && req.url === "/upload") return json({ uploadId: "u-1" });
    if (req.method === "POST" && req.url === "/tools/slow") {
      if (req.headers.accept?.includes("application/x-ndjson")) {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ event: "result", data: { ok: true } })}\n`);
        return;
      }
      return json({ data: { ok: true } });
    }
    if (req.method === "POST" && req.url === "/tools/reinstall-app") {
      return json({ data: { reinstalled: true } });
    }
    if (req.method === "POST" && req.url === "/tools/run-flow") {
      const body = { data: runFlowData, ...(runFlowFailure ? { failure: runFlowFailure } : {}) };
      if (runFlowStreams && req.headers.accept?.includes("application/x-ndjson")) {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(`${JSON.stringify({ event: "result", ...body })}\n`);
        return;
      }
      return json(body);
    }
    if (req.method === "POST" && req.url === "/tools/record")
      return json({ data: { recorded: true } });
    if (req.method === "POST" && req.url === "/tools/proxy-page") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html>Sign in</html>");
      return;
    }
    if (req.method === "POST" && req.url === "/tools/cut-answer") {
      // The headers promise more than arrives before the connection drops.
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "5000" });
      res.write('{"data":{"reinst');
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    if (req.method === "POST" && req.url === "/tools/gateway-page") {
      res.writeHead(502, { "Content-Type": "text/html" });
      res.end("<html>Bad gateway</html>");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("createToolsClient options", () => {
  it("uses the baseUrl override and never spawns", async () => {
    const withOverride = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });
    const tools = await withOverride.fetchTools();
    expect(tools.map((t) => t.name)).toEqual([
      "slow",
      "reinstall-app",
      "record",
      "run-flow",
      "flow-execute",
    ]);

    const withoutOverride = createToolsClient();
    await expect(withoutOverride.fetchTools()).rejects.toThrow(
      /cannot spawn tool-server without `paths`/
    );
  });

  it("lists the tools once per client only with cacheToolList", async () => {
    const listings = () => requests.filter((r) => r.method === "GET" && r.url === "/tools").length;
    const baseUrl = async () => ({ url, token: "t", remote: false });
    const cached = createToolsClient({ baseUrl, cacheToolList: true });
    await cached.fetchTools();
    await cached.fetchTool("slow");
    expect(listings()).toBe(1);

    const uncached = createToolsClient({ baseUrl });
    await uncached.fetchTools();
    await uncached.fetchTools();
    expect(listings()).toBe(3);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a link.json in a home that other users can write before sending anything",
    async () => {
      const home = join(TEST_HOME, ".argent");
      mkdirSync(home, { recursive: true });
      const link = { url, host: "127.0.0.1", port: 1, createdAt: "2026-12-01T00:00:00.000Z" };
      writeFileSync(join(home, "link.json"), JSON.stringify(link));
      chmodSync(home, 0o777);
      try {
        await expect(createToolsClient().fetchTools()).rejects.toThrow(/writable by other users/);
        expect(requests).toEqual([]);
      } finally {
        chmodSync(home, 0o700);
        rmSync(join(home, "link.json"));
      }
    }
  );

  it("routes GET /tools and POST /tools/:name through fetchImpl with the tool's longRunning flag", async () => {
    const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
      fetchImpl,
    });

    await callTool("slow", {});

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenNthCalledWith(1, `${url}/tools`, expect.any(Object), {
      longRunning: false,
      carriesUpload: false,
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      `${url}/tools/slow`,
      expect.objectContaining({ method: "POST" }),
      { longRunning: true, carriesUpload: false }
    );
  });

  it("does not route POST /upload through fetchImpl", async () => {
    const appPath = join(TEST_HOME, "MyApp.app");
    mkdirSync(appPath, { recursive: true });
    writeFileSync(join(appPath, "Info.plist"), "<plist/>");
    const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
      fetchImpl,
    });

    await callTool("reinstall-app", { appPath });

    expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
      `${url}/tools`,
      `${url}/tools/reinstall-app`,
    ]);
    expect(requests.filter((r) => r.url === "/upload")).toHaveLength(1);
    // The tool call names the upload, which the tool-server consumes once.
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      `${url}/tools/reinstall-app`,
      expect.objectContaining({ method: "POST" }),
      { longRunning: false, carriesUpload: true }
    );
  });

  it("takes the file-input mode from the baseUrl override, not from the link config", async () => {
    const appPath = join(TEST_HOME, "MyApp.app");
    mkdirSync(appPath, { recursive: true });
    writeFileSync(join(appPath, "Info.plist"), "<plist/>");

    vi.stubEnv("ARGENT_TOOLS_URL", url);
    const local = createToolsClient({ baseUrl: async () => ({ url, token: "t", remote: false }) });
    await local.callTool("reinstall-app", { appPath });
    expect(requests.filter((r) => r.url === "/upload")).toHaveLength(0);

    vi.stubEnv("ARGENT_TOOLS_URL", "");
    const routed = createToolsClient({ baseUrl: async () => ({ url, token: "t", remote: true }) });
    await routed.callTool("reinstall-app", { appPath });
    expect(requests.filter((r) => r.url === "/upload")).toHaveLength(1);
  });

  it("inlines a file input's content only when the override says remote", async () => {
    const flowPath = join(TEST_HOME, "login.yaml");
    writeFileSync(flowPath, "steps: []\n");

    for (const remote of [true, false]) {
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote }),
      });
      await callTool("run-flow", { e2e_test_path: flowPath });
    }

    const [routed, local] = requests
      .filter((r) => r.url === "/tools/run-flow")
      .map((r) => (JSON.parse(r.body) as { e2e_test_path: Record<string, unknown> }).e2e_test_path);
    expect(Buffer.from(routed!.content as string, "base64").toString("utf8")).toBe("steps: []\n");
    expect(local).toMatchObject({ __argentFileInput: true, path: flowPath });
    expect(local).not.toHaveProperty("content");
  });

  it("sends a linked flow run once and streamed, and says a dropped call may have run", async () => {
    // No run: step, so the closure is empty: the call still runs a flow over the link.
    const flowPath = join(TEST_HOME, "plain.yaml");
    writeFileSync(flowPath, "steps:\n  - echo: alone\n");
    const fetchImpl = vi.fn((u: string, init: RequestInit) =>
      u.endsWith("/tools/run-flow") ? Promise.reject(new TypeError("fetch failed")) : fetch(u, init)
    );
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
      fetchImpl,
    });

    await expect(
      callTool("run-flow", { e2e_test_path: flowPath, project_root: TEST_HOME })
    ).rejects.toThrow(
      "The connection to the tool-server closed before run-flow finished (fetch failed). " +
        "The tool may have run; check its effect before you run it again."
    );
    expect(fetchImpl).toHaveBeenLastCalledWith(
      `${url}/tools/run-flow`,
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/x-ndjson" }),
      }),
      { longRunning: false, carriesUpload: true }
    );
  });

  it("tells the server it writes recordings under .argent/e2e, linked or not", async () => {
    for (const remote of [true, false]) {
      const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote }),
        fetchImpl,
      });
      await callTool("reinstall-app", {});
      const init = fetchImpl.mock.calls.find(([u]) => u.endsWith("/tools/reinstall-app"))![1];
      const headers = init.headers as Record<string, string>;
      expect(headers["x-argent-e2e-dir"]).toBe("1");
      expect(headers["x-argent-linked"]).toBe(remote ? "1" : undefined);
    }
  });

  it("declares fetch's own 300 s on a buffered and a streamed call", async () => {
    const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
      fetchImpl,
    });

    await callTool("slow", {});
    await callTool("slow", {}, { onProgress: () => {} });

    const sent = fetchImpl.mock.calls
      .filter(([u]) => u.endsWith("/tools/slow"))
      .map(([, init]) => init.headers as Record<string, string>);
    expect(sent.map((headers) => headers.Accept)).toEqual([undefined, "application/x-ndjson"]);
    for (const headers of sent) expect(headers["x-argent-deadline-ms"]).toBe("300000");
  });

  it("declares the time left of a withDeadline signal", async () => {
    const { withDeadline } = await import("../src/auto-capture.js");
    const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
      fetchImpl,
    });

    await withDeadline(new AbortController().signal, 15_000, (signal) =>
      callTool("slow", {}, { signal })
    );

    const init = fetchImpl.mock.calls.find(([u]) => u.endsWith("/tools/slow"))![1];
    const declared = (init.headers as Record<string, string>)["x-argent-deadline-ms"];
    // The tool-server ignores a value that is not a positive integer.
    expect(declared).toMatch(/^[1-9]\d*$/);
    expect(Number(declared)).toBeGreaterThan(14_000);
    expect(Number(declared)).toBeLessThanOrEqual(15_000);
  });

  it("sends ARGENT_SESSION as the session header, and a session the caller sets wins", async () => {
    const sessionOf = async (headers?: () => Record<string, string>) => {
      const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote: false }),
        fetchImpl,
        ...(headers ? { headers } : {}),
      });
      await callTool("reinstall-app", {});
      const init = fetchImpl.mock.calls.find(([u]) => u.endsWith("/tools/reinstall-app"))![1];
      return (init.headers as Record<string, string>)["x-argent-session"];
    };
    vi.stubEnv("ARGENT_SESSION", "");
    try {
      expect(await sessionOf()).toBeUndefined();
      vi.stubEnv("ARGENT_SESSION", " ci-job-7 ");
      expect(await sessionOf()).toBe("ci-job-7");
      expect(await sessionOf(() => ({ "x-argent-session": "mcp-1" }))).toBe("mcp-1");
      expect(await sessionOf(() => ({ "X-Argent-Session": "mcp-2" }))).toBeUndefined();
      vi.stubEnv("ARGENT_SESSION", "my job");
      const baseUrl = vi.fn(async () => ({ url, token: "t", remote: true }));
      const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
      const { callTool } = createToolsClient({ baseUrl, fetchImpl });
      const sentBefore = requests.length;
      await expect(callTool("reinstall-app", { appPath: TEST_HOME })).rejects.toThrow(
        /ARGENT_SESSION must be/
      );
      expect(baseUrl).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(requests).toHaveLength(sentBefore);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never sends ARGENT_SESSION with ignoreEnvSession", async () => {
    const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
      fetchImpl,
      headers: () => ({}),
      ignoreEnvSession: true,
    });
    vi.stubEnv("ARGENT_SESSION", "my job");
    try {
      await callTool("reinstall-app", {});
    } finally {
      vi.unstubAllEnvs();
    }
    const init = fetchImpl.mock.calls.find(([u]) => u.endsWith("/tools/reinstall-app"))![1];
    expect((init.headers as Record<string, string>)["x-argent-session"]).toBeUndefined();
  });

  it("reads the caller's headers when it sends the call, not when the call starts", async () => {
    let ended = false;
    let route = (): void => {};
    const routed = new Promise<void>((resolve) => (route = resolve));
    const fetchImpl = vi.fn((u: string, init: RequestInit) => fetch(u, init));
    const { callTool } = createToolsClient({
      baseUrl: async () => {
        await routed;
        return { url, token: "t", remote: false };
      },
      fetchImpl,
      headers: (): Record<string, string> => (ended ? {} : { "x-argent-session": "mcp-1" }),
    });
    vi.stubEnv("ARGENT_SESSION", "ci-job-7");
    try {
      const call = callTool("reinstall-app", {});
      ended = true;
      route();
      await call;
    } finally {
      vi.unstubAllEnvs();
    }
    const init = fetchImpl.mock.calls.find(([u]) => u.endsWith("/tools/reinstall-app"))![1];
    expect((init.headers as Record<string, string>)["x-argent-session"]).toBeUndefined();
  });

  it("names the proxy body limit when POST /upload refuses a large run: fragment", async () => {
    // Past the inline budget, so the fragment goes through POST /upload.
    writeFileSync(join(TEST_HOME, "big.yaml"), `steps: []\n#${"x".repeat(300 * 1024)}\n`);
    const flowPath = join(TEST_HOME, "uses-big.yaml");
    writeFileSync(flowPath, "steps:\n  - run: big.yaml\n");
    uploadStatus = 413;
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
    });

    const err = await callTool("run-flow", {
      e2e_test_path: flowPath,
      project_root: TEST_HOME,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolInvocationError);
    expect(err).toMatchObject({
      message: expect.stringMatching(
        /^Upload to .+\/upload failed: 413 .+ The proxy must accept a body of at least 1 MB on POST \/upload, for example client_max_body_size 1m in nginx$/
      ),
      // The flow was never sent, so the refusal belongs to this call alone.
      errorCode: "FILE_INPUT_UPLOAD_FAILED",
      errorKind: "validation",
    });
    expect(requests.map((r) => r.url)).not.toContain("/tools/run-flow");
  });

  it("writes a baseline the run returns only into the run's baseline directory, and reports one it refused", async () => {
    const flowPath = join(TEST_HOME, "snap.yaml");
    writeFileSync(flowPath, "steps:\n  - snapshot: title\n");
    const dir = join(realpathSync(TEST_HOME), "__baselines__", "snap");
    const inside = join(dir, "title__ios-30x60.png");
    const outside = join(realpathSync(TEST_HOME), "title__ios-30x60.png");
    const directive = (path: string) => ({
      __argentClientFile: true,
      path,
      content: Buffer.from("png").toString("base64"),
      encoding: "base64",
    });
    runFlowData = { ok: true, baselineWrites: [directive(inside), directive(outside)] };
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
    });

    const { data, failure } = await callTool("run-flow", {
      e2e_test_path: flowPath,
      project_root: TEST_HOME,
      updateBaselines: true,
    });

    expect((data as { baselineWrites: unknown }).baselineWrites).toEqual([
      inside,
      { path: outside, error: `${outside} is not a baseline of this call (${dir}/<name>.png)` },
    ]);
    expect((data as { ok: unknown }).ok).toBe(false);
    expect(failure).toBe(`Baselines not written on this client: ${outside}`);
    expect(existsSync(outside)).toBe(false);
  });

  it("reports every refused baseline as the failure of a buffered answer too", async () => {
    runFlowStreams = false;
    const outside = join(realpathSync(TEST_HOME), "stray.png");
    const outside2 = join(realpathSync(TEST_HOME), "stray2.png");
    runFlowData = {
      ok: true,
      baselineWrites: [outside, outside2].map((path) => ({
        __argentClientFile: true,
        path,
        content: Buffer.from("png").toString("base64"),
        encoding: "base64",
      })),
    };
    const flowPath = join(TEST_HOME, "buffered.yaml");
    writeFileSync(flowPath, "steps:\n  - snapshot: title\n");
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
    });

    const { failure } = await callTool("run-flow", {
      e2e_test_path: flowPath,
      project_root: TEST_HOME,
      updateBaselines: true,
    });

    expect(failure).toBe(`Baselines not written on this client: ${outside}, ${outside2}`);
  });

  it("keeps the tool-server's failure over a refused baseline", async () => {
    runFlowFailure = 'e2e test "snap" failed: 0 passed, 1 failed, 0 errored';
    const outside = join(realpathSync(TEST_HOME), "stray.png");
    runFlowData = {
      ok: false,
      baselineWrites: [
        {
          __argentClientFile: true,
          path: outside,
          content: Buffer.from("png").toString("base64"),
          encoding: "base64",
        },
      ],
    };
    const flowPath = join(TEST_HOME, "both.yaml");
    writeFileSync(flowPath, "steps:\n  - snapshot: title\n");
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
    });

    for (const streams of [true, false]) {
      runFlowStreams = streams;
      const { failure } = await callTool("run-flow", {
        e2e_test_path: flowPath,
        project_root: TEST_HOME,
        updateBaselines: true,
      });
      expect(failure).toBe(runFlowFailure);
    }
  });

  it("fails the recorded run of an e2e-add-step result whose baseline it did not write", async () => {
    const flowPath = join(TEST_HOME, "step.yaml");
    writeFileSync(flowPath, "steps:\n  - snapshot: title\n");
    const outside = join(realpathSync(TEST_HOME), "step__ios-30x60.png");
    runFlowData = {
      message: "Step added",
      toolResult: { ok: true },
      baselineWrites: [
        {
          __argentClientFile: true,
          path: outside,
          content: Buffer.from("png").toString("base64"),
          encoding: "base64",
        },
      ],
    };
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
    });

    const { data } = await callTool("run-flow", {
      e2e_test_path: flowPath,
      project_root: TEST_HOME,
      updateBaselines: true,
    });

    expect(data).toMatchObject({ message: "Step added", toolResult: { ok: false } });
    expect(data).not.toHaveProperty("ok");
  });

  it("keeps ok: true when it writes every baseline the run returns", async () => {
    const flowPath = join(TEST_HOME, "allwritten.yaml");
    writeFileSync(flowPath, "steps:\n  - snapshot: title\n");
    const inside = join(realpathSync(TEST_HOME), "__baselines__", "allwritten", "t__ios-30x60.png");
    runFlowData = {
      ok: true,
      baselineWrites: [
        {
          __argentClientFile: true,
          path: inside,
          content: Buffer.from("png").toString("base64"),
          encoding: "base64",
        },
      ],
    };
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
    });

    const { data } = await callTool("run-flow", {
      e2e_test_path: flowPath,
      project_root: TEST_HOME,
      updateBaselines: true,
    });

    expect(data).toEqual({ ok: true, baselineWrites: [inside] });
  });

  it("logs each baseline it writes under the [e2e-files] tag", async () => {
    vi.stubEnv("ARGENT_E2E_FILES_LOG", "1");
    const flowPath = join(TEST_HOME, "logged.yaml");
    writeFileSync(flowPath, "steps:\n  - snapshot: title\n");
    const written = join(
      realpathSync(TEST_HOME),
      "__baselines__",
      "logged",
      "title__ios-30x60.png"
    );
    runFlowData = {
      ok: true,
      baselineWrites: [
        {
          __argentClientFile: true,
          path: written,
          content: Buffer.from("png").toString("base64"),
          encoding: "base64",
        },
      ],
    };
    const diagnostics: string[] = [];
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: true }),
      onDiagnostic: (line) => diagnostics.push(line),
    });

    const result = await callTool("run-flow", {
      e2e_test_path: flowPath,
      project_root: TEST_HOME,
      updateBaselines: true,
    });

    expect(diagnostics).toContain(`[e2e-files] baseline ${written}: written`);
    expect(result).not.toHaveProperty("failure");
  });

  it("rejects a 2xx answer whose body cannot be read", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });

    await expect(callTool("proxy-page", {})).rejects.toThrow(
      /^The tool-server answered 200 OK to proxy-page, but the answer could not be read \(.+\)\. The tool may have run;/
    );
    await expect(callTool("cut-answer", {})).rejects.toThrow(
      /^The tool-server answered 200 OK to cut-answer, but the answer could not be read/
    );
  });

  it("names the status of an error answer whose body is not JSON", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });

    await expect(callTool("gateway-page", {})).rejects.toThrow(/^502 Bad Gateway$/);
  });

  it("returns outputHint from the listing on the buffered and the streamed path", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });

    const buffered = await callTool("slow", {});
    const streamed = await callTool("slow", {}, { onProgress: () => {} });

    expect(buffered.outputHint).toBe("image");
    expect(streamed).toEqual({ data: { ok: true }, outputHint: "image" });
  });

  // JSON.stringify would send each of these as null, which a coerced number reads as 0 (#2074).
  it("refuses a number that JSON cannot write, before anything is sent", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });

    // What JSON.parse makes of `{"x":1e999,"points":[1,-1e999],"opts":{"scale":1e999}}`.
    const call = callTool("slow", { x: Infinity, points: [1, -Infinity], opts: { scale: NaN } });

    await expect(call).rejects.toThrow(
      "`x`: expected a number, got Infinity; `points.1`: expected a number, got -Infinity; " +
        "`opts.scale`: expected a number, got NaN. You sent: `x`, `points`, `opts`."
    );
    const err = await call.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolInvocationError);
    expect(err).toMatchObject({
      errorKind: "validation",
      issues: [
        { code: "invalid_type", path: ["x"], message: "expected a number, got Infinity" },
        { code: "invalid_type", path: ["points", 1], message: "expected a number, got -Infinity" },
        { code: "invalid_type", path: ["opts", "scale"], message: "expected a number, got NaN" },
      ],
    });
    expect(requests).toEqual([]);
  });

  it("names a bounded number of them, and leaves a cyclic value to JSON.stringify", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });

    const flood = await callTool("slow", { nums: new Array(1000).fill(Infinity) }).catch(
      (e: unknown) => e
    );
    expect((flood as { issues: unknown[] }).issues).toHaveLength(12);

    const cyclic: Record<string, unknown> = { x: 1 };
    cyclic.self = cyclic;
    await expect(callTool("slow", cyclic)).rejects.toThrow(/circular structure/);
  });

  it("sends the largest finite number, null, and text that only names Infinity", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });
    const args = { x: 1.7976931348623157e308, y: null, text: "Infinity", list: [0, -1e308, null] };

    await callTool("slow", args);

    expect(JSON.parse(requests.at(-1)!.body)).toEqual(args);
  });
});

describe("refuseRelativeProjectPaths", () => {
  const recordBodies = () =>
    requests
      .filter((r) => r.url === "/tools/record")
      .map((r) => JSON.parse(r.body) as Record<string, unknown>);

  it.each([".", "myapp"])(
    "refuses a relative project_root %s without calling the tool",
    async (root) => {
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote: false }),
        refuseRelativeProjectPaths: true,
      });

      await expect(callTool("record", { project_root: root })).rejects.toThrow(
        `project_root must be an absolute path (got "${root}")`
      );
      expect(recordBodies()).toEqual([]);
    }
  );

  it.each([".argent/e2e/t.yaml", "tests/t.yaml"])(
    "refuses a relative e2e_test_path %s without calling the tool",
    async (file) => {
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote: false }),
        refuseRelativeProjectPaths: true,
      });

      await expect(
        callTool("run-flow", { e2e_test_path: file, project_root: TEST_HOME })
      ).rejects.toThrow(
        `e2e_test_path must be an absolute path (got "${file}"). Pass the absolute path to the e2e test file.`
      );
      expect(requests.map((r) => r.url)).not.toContain("/tools/run-flow");
    }
  );

  it.each(["e2e_test_path", "flow_path"])(
    "refuses a relative %s for a tool-server that names it flow_path",
    async (param) => {
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote: false }),
        refuseRelativeProjectPaths: true,
      });

      await expect(callTool("e2e-execute", { [param]: ".argent/flows/t.yaml" })).rejects.toThrow(
        'e2e_test_path must be an absolute path (got ".argent/flows/t.yaml")'
      );
      expect(requests.map((r) => r.url)).not.toContain("/tools/flow-execute");
    }
  );

  it("sends an absolute project_root", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
      refuseRelativeProjectPaths: true,
    });

    await callTool("record", { project_root: TEST_HOME });

    expect(recordBodies()).toEqual([
      { project_root: { __argentFileInput: true, path: TEST_HOME } },
    ]);
  });

  it.each(["~/app", "$HOME/app", "C:\\work\\app"])(
    "sends %s as written, for the tool-server to refuse",
    async (root) => {
      const { callTool } = createToolsClient({
        baseUrl: async () => ({ url, token: "t", remote: false }),
        refuseRelativeProjectPaths: true,
      });

      await callTool("record", { project_root: root });

      expect(recordBodies()).toEqual([{ project_root: { __argentFileInput: true, path: root } }]);
    }
  );

  it.each(["\\team\\app", "\\team\\$archive"])(
    "refuses Windows project_root %s on the current drive",
    async (root) => {
      vi.resetModules();
      vi.doMock("node:path", () => ({ ...win32, default: win32 }));
      vi.spyOn(process, "cwd").mockReturnValue("D:\\work");
      try {
        const { createToolsClient: createOnWindows } = await import("../src/tools-client.js");
        const { callTool } = createOnWindows({
          baseUrl: async () => ({ url, token: "t", remote: false }),
          refuseRelativeProjectPaths: true,
        });

        await expect(callTool("record", { project_root: root })).rejects.toThrow(
          `project_root must be an absolute path (got "${root}")`
        );
        expect(recordBodies()).toEqual([]);
      } finally {
        vi.doUnmock("node:path");
        vi.restoreAllMocks();
        vi.resetModules();
      }
    }
  );

  it("leaves project_root alone for a tool whose file inputs do not name it", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
      refuseRelativeProjectPaths: true,
    });

    await expect(callTool("slow", { project_root: "." })).resolves.toMatchObject({
      data: { ok: true },
    });
  });

  it("resolves a relative project_root against the cwd without the option", async () => {
    const { callTool } = createToolsClient({
      baseUrl: async () => ({ url, token: "t", remote: false }),
    });

    await callTool("record", { project_root: "." });

    expect(recordBodies()).toEqual([
      { project_root: { __argentFileInput: true, path: process.cwd() } },
    ]);
  });
});
