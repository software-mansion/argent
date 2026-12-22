import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ToolsServerPaths } from "@argent/tools-client";
import { AUTO_DESCRIBE_HEADER, getAutoScreenshotDelayMs } from "@argent/tools-client";
import { treeDiffHeader, unchangedTreeNote } from "../src/unchanged-tree.js";
import { screenshotIdLine, unchangedScreenshotNote } from "../src/unchanged-screenshot.js";
import {
  getWhatsNewSeenVersion,
  setFlag,
  setWhatsNewSeenVersion,
  unsetFlag,
} from "@argent/configuration-core";
import { getInstalledVersion } from "../src/installed-version.js";

// Drives the real adapter (`startMcpServer`) over the SDK's in-memory transport
// against a stub tool-server, so the adapter's own call handling is exercised:
// the listing, a tool call that must upload, an error answer, the note and
// the auto-describe block.
//
// HOME is redirected before the import: the tools client builds its state and
// link paths from homedir() at module load, and the local cases write their
// state file there. The telemetry notice and the flags read HOME on each call,
// so the redirect covers them as well.
let startMcpServer: typeof import("../src/mcp-server.js").startMcpServer;
let toolsClient: typeof import("@argent/tools-client");
let TEST_HOME: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-mcp-server-calls-test-"));
  process.env.HOME = TEST_HOME;
  process.env.USERPROFILE = TEST_HOME;
  vi.resetModules();
  ({ startMcpServer } = await import("../src/mcp-server.js"));
  toolsClient = await import("@argent/tools-client");
  setWhatsNewSeenVersion(getInstalledVersion());
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(TEST_HOME, { recursive: true, force: true });
});

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Stub {
  url: string;
  port: number;
  requests: Recorded[];
  /** Routes that hold their answer for 3 s. */
  hanging: Set<string>;
  /** The routes whose caller closed the connection before the answer. */
  hungUp: string[];
  close: () => Promise<void>;
}

const LISTING = {
  tools: [
    {
      name: "reinstall-app",
      description: "Reinstall",
      inputSchema: { type: "object", properties: {} },
      fileInputs: [{ target: "appPath", path: "${appPath}", kind: "tar-upload" }],
    },
    { name: "reject", description: "Reject", inputSchema: { type: "object", properties: {} } },
    { name: "noted", description: "Noted", inputSchema: { type: "object", properties: {} } },
    {
      name: "hang",
      description: "Hang",
      inputSchema: { type: "object", properties: {} },
      longRunning: true,
    },
    { name: "e2e-execute", description: "Run", inputSchema: { type: "object", properties: {} } },
    // A former id, as the tool-server lists it.
    {
      name: "flow-execute",
      description: "Run",
      inputSchema: { type: "object", properties: {} },
      hideFromMcp: true,
      aliasOf: "e2e-execute",
    },
    { name: "gesture-tap", description: "Tap", inputSchema: { type: "object", properties: {} } },
  ],
};

const RUN_REPORT = {
  ok: true,
  flow: "demo",
  device: "",
  passed: 1,
  failed: 0,
  skipped: 0,
  errored: 0,
  steps: [{ index: 0, kind: "echo", status: "pass", message: "hi" }],
  startedAt: 0,
  durationMs: 1,
};

/** What the stub answers `e2e-execute` with: RUN_REPORT unless a test swaps it. */
let runReport: Record<string, unknown> = RUN_REPORT;

const DEVICES = {
  devices: [
    { platform: "ios", udid: "BOOTED", name: "iPhone 17", state: "Booted", runtimeKind: "mobile" },
    {
      platform: "ios",
      udid: "STOPPED",
      name: "iPad",
      state: "Shutdown",
      runtime: "com.apple.CoreSimulator.SimRuntime.iOS-27-0",
    },
  ],
  avds: [],
};

type Route = (res: http.ServerResponse) => void | Promise<void>;

/**
 * A stub tool-server. With `token`, a request without that bearer token gets
 * 401. `routes` answers extra paths and `listing` replaces the tool list.
 */
async function startStub({
  token,
  routes = {},
  listing = LISTING,
}: { token?: string; routes?: Record<string, Route>; listing?: unknown } = {}): Promise<Stub> {
  const requests: Recorded[] = [];
  const hanging = new Set(["/tools/hang"]);
  const hungUp: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const reqUrl = req.url ?? "";
      requests.push({ method: req.method ?? "", url: reqUrl, headers: req.headers, body });
      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (token !== undefined && req.headers.authorization !== `Bearer ${token}`) {
        return json(401, { error: "unauthorized" });
      }
      if (hanging.has(reqUrl)) {
        const timer = setTimeout(() => json(200, { data: {} }), 3_000);
        res.on("close", () => {
          clearTimeout(timer);
          if (!res.writableFinished) hungUp.push(reqUrl);
        });
        return;
      }
      const route = routes[reqUrl];
      if (route) return void route(res);
      if (req.method === "GET" && reqUrl === "/tools") return json(200, listing);
      if (req.method === "POST" && reqUrl === "/upload") return json(200, { uploadId: "u-1" });
      if (req.method === "POST" && reqUrl === "/tools/reinstall-app") {
        return json(200, { data: { reinstalled: true, bundleId: "x" } });
      }
      if (req.method === "POST" && reqUrl === "/tools/reject") return json(422, { error: "nope" });
      if (
        req.method === "POST" &&
        (reqUrl === "/tools/e2e-execute" || reqUrl === "/tools/flow-execute")
      ) {
        return json(200, { data: runReport });
      }
      if (req.method === "POST" && reqUrl === "/tools/noted") {
        return json(200, { data: { ok: true }, note: "a note" });
      }
      if (req.method === "POST" && reqUrl === "/tools/list-devices") {
        return json(200, { data: DEVICES });
      }
      if (req.method === "POST" && reqUrl === "/tools/native-network-logs") {
        return json(200, {
          data: {
            status: "ok",
            header: "ios-native: armed, 1 request (pid 42)",
            armed: true,
            count: 1,
            total: 1,
            requests: [
              {
                id: "ios-1",
                method: "GET",
                url: "https://api.example.com/health",
                state: "complete",
                status: 200,
                mimeType: "application/json",
                durationMs: 12,
              },
            ],
          },
        });
      }
      if (req.method === "POST" && reqUrl === "/tools/debugger-log-registry") {
        return json(200, {
          data: {
            status: "connected",
            file: "/tmp/argent-logs.log",
            totalEntries: 1,
            byLevel: { error: 1 },
            fileSizeBytes: 128,
            appName: "Demo",
            deviceName: "iPhone 17",
            clusters: [
              {
                message: "Boom",
                count: 1,
                level: "error",
                firstId: 1,
                lastId: 1,
                sourceFile: "App.tsx",
                sourceLine: 9,
              },
            ],
            entries: [
              {
                id: 1,
                timestamp: "2026-11-25T08:00:00.000Z",
                level: "error",
                message: "\u001b[31mBoom\u001b[0m",
              },
            ],
          },
        });
      }
      if (req.method === "POST" && reqUrl === "/tools/get-skill") {
        return json(200, {
          data: {
            name: "argent-profiler",
            references: ["references/native-profiler.md"],
            content: "# Profiler\n\nMeasure first.\n",
          },
        });
      }
      // Both made while a profiler records on the device.
      if (req.method === "POST" && reqUrl === "/tools/gesture-tap") {
        return json(200, { data: { done: true }, profiling: true });
      }
      if (req.method === "POST" && reqUrl === "/tools/describe") {
        return json(200, { data: { description: "Button 'OK'" }, profiling: true });
      }
      if (req.method === "POST" && reqUrl === "/tools/await-screen-idle") {
        return json(200, { data: { settled: true, waitedMs: 450, polls: 3 }, profiling: true });
      }
      json(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    hanging,
    hungUp,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function connect(
  paths: ToolsServerPaths,
  { clientName = "probe", ...options }: { clientName?: string; captureTimeoutMs?: number } = {}
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await startMcpServer({ paths, transport: serverTransport, ...options });
  const client = new Client({ name: clientName, version: "1" });
  await client.connect(clientTransport);
  return client;
}

function makeApp(): string {
  const appPath = join(TEST_HOME, `MyApp-${randomUUID()}.app`);
  mkdirSync(appPath);
  writeFileSync(join(appPath, "Info.plist"), "<plist/>");
  return appPath;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

describe("startMcpServer tool calls", () => {
  let stub: Stub;
  let requests: Recorded[];
  let client: Client;
  let appPath: string;

  beforeEach(async () => {
    stub = await startStub();
    requests = stub.requests;
    // Remote-routed, so the adapter neither spawns a tool-server nor starts the
    // local health check, and the tools client uploads file inputs.
    vi.stubEnv("ARGENT_TOOLS_URL", stub.url);
    vi.stubEnv("ARGENT_MCP_LOG", join(TEST_HOME, "mcp-calls.log"));
    appPath = makeApp();
    // A bundle that does not exist: a local spawn fails at once instead of
    // starting a real tool-server.
    client = await connect({
      bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
      simulatorServerDir: "",
      nativeDevtoolsDir: "",
    });
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    await stub.close();
  });

  it("lists the tools of the tool-server", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "reinstall-app",
      "reject",
      "noted",
      "hang",
      "e2e-execute",
      "gesture-tap",
    ]);
  });

  it("sends instructions that point to no file only Claude Code has", () => {
    // Every client's model reads the instructions; only Claude Code loads .claude/rules.
    expect(client.getInstructions()).toMatch(/^Argent/);
    expect(client.getInstructions()).not.toContain(".claude/");
  });

  it("fits the sent instructions inside client truncation limits with core rules front-loaded", () => {
    const instructions = client.getInstructions() ?? "";
    // Claude Code drops server instructions past 4,096 chars without warning.
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions.length).toBeLessThanOrEqual(4096);

    // Clients with tighter caps (2,000 chars) must still receive the cross-tool
    // safety rules and every skill trigger named in the instructions.
    const head = instructions.slice(0, 2000);
    for (const marker of ["stop-all-simulator-servers", "Metro", "{{secret:NAME}}"]) {
      expect(
        head,
        `expected ${marker} within the first 2,000 chars of server instructions`
      ).toContain(marker);
    }
    const skills = [...new Set(instructions.match(/\bargent-[a-z0-9-]+\b/g) ?? [])];
    expect(skills.length).toBeGreaterThan(0);
    for (const skill of skills) {
      expect(
        head,
        `expected skill ${skill} within the first 2,000 chars of server instructions`
      ).toContain(skill);
    }
  });

  it("ends the tool-server request of a listing the client cancels", async () => {
    stub.hanging.add("/tools");
    const controller = new AbortController();

    const pending = client.listTools(undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(requests.filter((r) => r.url === "/tools")).toHaveLength(1));
    controller.abort("stopped in the editor");

    await expect(pending).rejects.toThrow("stopped in the editor");
    await vi.waitFor(() => expect(stub.hungUp).toEqual(["/tools"]));
  });

  it("renders a run report the same whether called as flow-execute or e2e-execute", async () => {
    const byAlias = await client.callTool({ name: "flow-execute", arguments: {} });
    const byId = await client.callTool({ name: "e2e-execute", arguments: {} });

    expect(byAlias.isError).toBeFalsy();
    expect(textOf(byAlias)).toContain('Running e2e test "demo"');
    expect(textOf(byAlias)).not.toContain('"steps"');
    expect(byAlias.content).toEqual(byId.content);
  });

  it("renders a run report that names its e2e test in e2eTest only, or in flow only", async () => {
    const unnamed: Record<string, unknown> = { ...RUN_REPORT };
    delete unnamed.flow;
    try {
      runReport = { ...unnamed, e2eTest: "fresh" };
      const fresh = await client.callTool({ name: "e2e-execute", arguments: {} });
      expect(textOf(fresh)).toContain('Running e2e test "fresh"');
      expect(textOf(fresh)).not.toContain('"steps"');

      runReport = { ...unnamed, flow: "older" };
      const older = await client.callTool({ name: "e2e-execute", arguments: {} });
      expect(textOf(older)).toContain('Running e2e test "older"');
      expect(textOf(older)).not.toContain('"steps"');
    } finally {
      runReport = RUN_REPORT;
    }
  });

  it("skips the post-action capture while a profiler records, with a note except on describe", async () => {
    const tap = await client.callTool({
      name: "gesture-tap",
      arguments: { udid: "emulator-5554", x: 0.5, y: 0.5 },
    });
    // The tap still waits for the screen to settle before it returns, so a
    // describe sent next does not read the screen from before the tap.
    const toolCalls = () => requests.filter((r) => r.url.startsWith("/tools/"));
    expect(toolCalls().map((r) => r.url)).toEqual([
      "/tools/gesture-tap",
      "/tools/await-screen-idle",
    ]);
    expect(JSON.parse(toolCalls()[1]!.body)).toEqual({
      udid: "emulator-5554",
      timeoutMs: getAutoScreenshotDelayMs("gesture-tap"),
    });
    expect(toolCalls()[1]!.headers["x-argent-after-action"]).toBe("1");

    const described = await client.callTool({
      name: "describe",
      arguments: { udid: "emulator-5554" },
    });
    expect(toolCalls().map((r) => r.url)).toEqual([
      "/tools/gesture-tap",
      "/tools/await-screen-idle",
      "/tools/describe",
    ]);
    expect(textOf(tap)).toContain("skipped while a profiler is recording");
    expect(textOf(described)).toContain("Button 'OK'");
    expect(textOf(described)).not.toContain("profiler");
  });

  it("ends the settle wait of a call the client cancels while a profiler records", async () => {
    stub.hanging.add("/tools/await-screen-idle");
    const controller = new AbortController();

    const pending = client.callTool(
      { name: "gesture-tap", arguments: { udid: "emulator-5554", x: 0.5, y: 0.5 } },
      undefined,
      { signal: controller.signal }
    );
    await vi.waitFor(() =>
      expect(requests.filter((r) => r.url === "/tools/await-screen-idle")).toHaveLength(1)
    );
    controller.abort("stopped in the editor");

    await expect(pending).rejects.toThrow("stopped in the editor");
    await vi.waitFor(() => expect(stub.hungUp).toEqual(["/tools/await-screen-idle"]));
  });

  it("renders list-devices in the short form", async () => {
    const result = await client.callTool({ name: "list-devices", arguments: {} });

    expect(result.isError).toBeFalsy();
    // One block: the short text replaces the JSON, it does not go out beside it.
    expect(result.content).toHaveLength(1);
    expect(textOf(result)).toBe(
      [
        '{"devices":[',
        '{"platform":"ios","udid":"BOOTED","name":"iPhone 17","state":"Booted"}',
        "],",
        '"avds":[]}',
        "iOS simulators that are shut down, one per line (platform, udid, name, runtime, state, tags); start one with boot-device:",
        'ios STOPPED "iPad" iOS 27.0 Shutdown',
      ].join("\n")
    );
  });

  it("renders native-network-logs and debugger-log-registry in their short text forms, with control characters escaped", async () => {
    const net = await client.callTool({ name: "native-network-logs", arguments: {} });
    expect(net.isError).toBeFalsy();
    expect(net.content).toHaveLength(1);
    expect(textOf(net)).toBe(
      [
        "ios-native: armed, 1 request (pid 42)",
        '{id: ios-1} "GET https://api.example.com/health" 200 application/json 12ms',
      ].join("\n")
    );

    const logs = await client.callTool({ name: "debugger-log-registry", arguments: {} });
    expect(logs.isError).toBeFalsy();
    expect(logs.content).toHaveLength(1);
    expect(textOf(logs)).toBe(
      [
        'JS console logs (connected): 1 entry (error=1) | app=Demo device="iPhone 17"',
        "File: /tmp/argent-logs.log (128 B)",
        "",
        "Clusters (1):",
        "[x1] error #1 App.tsx:9 | Boom",
        "",
        "Recent entries (1, oldest first):",
        "[L:1] 2026-11-25T08:00:00.000Z error | \\u001b[31mBoom\\u001b[0m",
      ].join("\n")
    );

    const skill = await client.callTool({
      name: "get-skill",
      arguments: { name: "argent-profiler" },
    });
    expect(skill.isError).toBeFalsy();
    expect(skill.content).toHaveLength(1);
    expect(textOf(skill)).toBe(
      [
        "# Profiler",
        "",
        "Measure first.",
        "",
        "---",
        'References for `argent-profiler` (read with `get-skill({ name: "argent-profiler", reference: "<path>" })`): `references/native-profiler.md`',
      ].join("\n")
    );
  });

  it("uploads a tar-upload input and returns the tool result", async () => {
    const result = await client.callTool({
      name: "reinstall-app",
      arguments: { udid: "u", bundleId: "x", appPath },
    });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('"reinstalled":true');
    expect(requests.filter((r) => r.url === "/upload")).toHaveLength(1);
    const posts = requests.filter((r) => r.url === "/tools/reinstall-app");
    expect(posts).toHaveLength(1);
    const sent = JSON.parse(posts[0]!.body) as { appPath: Record<string, unknown> };
    expect(sent.appPath.__argentFileInput).toBe(true);
    expect(sent.appPath.uploadId).toBe("u-1");
    expect(posts[0]!.headers["x-argent-ai-client"]).toBe("other");
  });

  it("sends one session id per connection and releases its devices when the connection closes", async () => {
    await client.callTool({ name: "gesture-tap", arguments: { udid: "u", x: 0.5, y: 0.5 } });
    const session = requests.find((r) => r.url === "/tools/gesture-tap")?.headers[
      "x-argent-session"
    ];
    expect(session).toMatch(/^[0-9a-f-]{36}$/);

    await client.close();
    await vi.waitFor(() => {
      const release = requests.find((r) => r.url === "/tools/release-device");
      expect(release?.headers["x-argent-session"]).toBe(session);
    });
  });

  it("sends this caller's preferences with the release", async () => {
    vi.stubEnv("DO_NOT_TRACK", "1");
    await client.callTool({ name: "gesture-tap", arguments: { udid: "u", x: 0.5, y: 0.5 } });

    await client.close();
    await vi.waitFor(() => {
      const release = requests.find((r) => r.url === "/tools/release-device");
      expect(release?.headers["x-argent-client-telemetry"]).toBe("off");
      expect(release?.headers["x-argent-client-flags"]).toMatch(/^video-watermark=[01]$/);
    });
  });

  it("leaves the host process's ARGENT_SESSION in place", async () => {
    vi.stubEnv("ARGENT_SESSION", "host-job");
    const second = await connect({
      bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
      simulatorServerDir: "",
      nativeDevtoolsDir: "",
    });
    expect(process.env.ARGENT_SESSION).toBe("host-job");
    await second.close();
  });

  it("sends no release for a connection that made no tool call", async () => {
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests.some((r) => r.url === "/tools/release-device")).toBe(false);
  });

  it("keeps uploading after the link is removed mid-session", async () => {
    vi.stubEnv("ARGENT_TOOLS_URL", "");

    const result = await client.callTool({
      name: "reinstall-app",
      arguments: { udid: "u", bundleId: "x", appPath },
    });

    expect(result.isError).toBeFalsy();
    expect(requests.filter((r) => r.url === "/upload")).toHaveLength(1);
  });

  it("does not start a local tool-server when the link is removed and its tool-server stops", async () => {
    vi.stubEnv("ARGENT_TOOLS_URL", "");
    await stub.close();

    const result = await client.callTool({ name: "noted", arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("fetch failed");
    expect(textOf(result)).not.toContain("gone from disk");
  });

  it("returns the tool-server's error text as an error result", async () => {
    const result = await client.callTool({ name: "reject", arguments: {} });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe("nope");
    expect(requests.filter((r) => r.url === "/tools/reject")).toHaveLength(1);
    const logged = readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"event":"tool_result"') && l.includes('"name":"reject"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ isError: true });
    expect(logged[0]).not.toHaveProperty("cancelled");
  });

  it("ends the tool-server request of a call the client cancels, and answers the next call", async () => {
    const controller = new AbortController();

    const pending = client.callTool({ name: "hang", arguments: {} }, undefined, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(requests.filter((r) => r.url === "/tools/hang")).toHaveLength(1));
    controller.abort("stopped in the editor");

    await expect(pending).rejects.toThrow("stopped in the editor");
    await vi.waitFor(() => expect(stub.hungUp).toEqual(["/tools/hang"]));
    await vi.waitFor(() =>
      expect(readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")).toContain(
        '"name":"hang","durationMs"'
      )
    );
    const logged = readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes('"event":"tool_result"') && l.includes('"name":"hang"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toMatchObject([{ isError: true, cancelled: true }]);
    const next = await client.callTool({ name: "noted", arguments: {} });
    expect(next.isError).toBeFalsy();
  });

  it("puts the tool-server's note before the result", async () => {
    const result = await client.callTool({ name: "noted", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: 'a note\n{"ok":true}' }]);
  });

  it("tells the agent what is new on the first call after an update, and only then", async () => {
    const version = getInstalledVersion();
    setWhatsNewSeenVersion("0.0.1");
    try {
      const first = await client.callTool({ name: "noted", arguments: {} });
      const second = await client.callTool({ name: "noted", arguments: {} });

      expect(first.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining(
            `a note\n{"ok":true}\nArgent was updated to v${version} before this session.`
          ),
        },
      ]);
      expect(second.content).toEqual([{ type: "text", text: 'a note\n{"ok":true}' }]);
      expect(getWhatsNewSeenVersion()).toBe(version);
    } finally {
      setWhatsNewSeenVersion(version);
    }
  });

  it("leaves a newer installed version's highlights for the adapter that ships them", async () => {
    const previous = "0.33.0";
    vi.stubGlobal("ARGENT_CLI_VERSION", previous);
    setWhatsNewSeenVersion(previous);
    try {
      const old = await connect({
        bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
        simulatorServerDir: "",
        nativeDevtoolsDir: "",
      });
      try {
        expect(old.getServerVersion()?.version).toBe(getInstalledVersion());
        expect(textOf(await old.callTool({ name: "noted", arguments: {} }))).not.toContain(
          "Argent was updated"
        );
        expect(getWhatsNewSeenVersion()).toBe(previous);
      } finally {
        await old.close();
      }
    } finally {
      vi.unstubAllGlobals();
      setWhatsNewSeenVersion(getInstalledVersion());
    }
  });

  it("sends no what's new note when the whats-new flag is off", async () => {
    const version = getInstalledVersion();
    setWhatsNewSeenVersion("0.0.1");
    setFlag("whats-new", false, "global", { homeDir: TEST_HOME });
    try {
      const other = await connect({
        bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
        simulatorServerDir: "",
        nativeDevtoolsDir: "",
      });
      const result = await other.callTool({ name: "noted", arguments: {} });
      await other.close();

      expect(textOf(result)).not.toContain("Argent was updated");
      expect(getWhatsNewSeenVersion()).toBe("0.0.1");
    } finally {
      unsetFlag("whats-new", "global", { homeDir: TEST_HOME });
      setWhatsNewSeenVersion(version);
    }
  });
});

describe.skipIf(process.platform === "win32")("startMcpServer in a shared Argent home", () => {
  it("refuses before it follows a link.json", async () => {
    const stub = await startStub();
    const home = join(TEST_HOME, ".argent");
    mkdirSync(home, { recursive: true });
    const link = { url: stub.url, host: "127.0.0.1", port: stub.port, createdAt: "2026-12-01" };
    writeFileSync(join(home, "link.json"), JSON.stringify(link));
    chmodSync(home, 0o777);
    try {
      await expect(
        connect({
          bundlePath: join(TEST_HOME, "missing.cjs"),
          simulatorServerDir: "",
          nativeDevtoolsDir: "",
        })
      ).rejects.toThrow(/writable by other users/);
      expect(stub.requests).toEqual([]);
    } finally {
      chmodSync(home, 0o700);
      rmSync(join(home, "link.json"));
      await stub.close();
    }
  });
});

describe("startMcpServer with a failure the tool returned", () => {
  // The tool-server answers 200 and names the failure beside the result, as it
  // does for a failed e2e test or an unmet wait.
  const listing = {
    tools: [
      { name: "e2e-execute", description: "Run", inputSchema: { type: "object", properties: {} } },
    ],
  };
  let stub: Stub;
  let client: Client;

  beforeEach(async () => {
    stub = await startStub({
      listing,
      routes: {
        "/tools/e2e-execute": (res) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ data: { passed: false }, failure: "step 2 failed" }));
        },
      },
    });
    vi.stubEnv("ARGENT_TOOLS_URL", stub.url);
    vi.stubEnv("ARGENT_MCP_LOG", join(TEST_HOME, "mcp-calls.log"));
    client = await connect({
      bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
      simulatorServerDir: "",
      nativeDevtoolsDir: "",
    });
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    await stub.close();
  });

  it("marks the result as an error, led by the reason, and keeps the result", async () => {
    const result = await client.callTool({ name: "e2e-execute", arguments: {} });

    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text.startsWith("Failed: step 2 failed")).toBe(true);
    expect(text).toContain('"passed":false');
  });
});

describe("startMcpServer with ARGENT_TOOL_SERVER_SHUTDOWN_ON_MCP_EXIT", () => {
  let stub: Stub;
  let client: Client;

  beforeEach(async () => {
    stub = await startStub();
    vi.stubEnv("ARGENT_TOOLS_URL", stub.url);
    vi.stubEnv("ARGENT_MCP_LOG", join(TEST_HOME, "mcp-calls.log"));
    vi.stubEnv("ARGENT_TOOL_SERVER_SHUTDOWN_ON_MCP_EXIT", "1");
    client = await connect({
      bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
      simulatorServerDir: "",
      nativeDevtoolsDir: "",
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await client.close();
    vi.unstubAllEnvs();
    await stub.close();
  });

  it("leaves a linked tool-server running but still exits when the editor closes the MCP server", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      process.stdin.emit("close");
      vi.advanceTimersByTime(5_000);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(exit).toHaveBeenCalledWith(0);
    expect(stub.requests.some((r) => r.url === "/shutdown")).toBe(false);
  });
});

describe("startMcpServer tool listing per client", () => {
  const listing = {
    tools: [
      {
        name: "rows",
        description: "Rows",
        inputSchema: {
          type: "object",
          properties: { top_n: { type: "integer", default: 20, description: "Rows to show." } },
        },
      },
    ],
  };
  let stub: Stub;
  let client: Client;

  beforeEach(async () => {
    stub = await startStub({ listing });
    vi.stubEnv("ARGENT_TOOLS_URL", stub.url);
    vi.stubEnv("ARGENT_MCP_LOG", join(TEST_HOME, "mcp-calls.log"));
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    await stub.close();
  });

  const topN = async (clientName: string) => {
    client = await connect(
      {
        bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
        simulatorServerDir: "",
        nativeDevtoolsDir: "",
      },
      { clientName }
    );
    const { tools } = await client.listTools();
    return (tools[0]!.inputSchema.properties as Record<string, unknown>).top_n;
  };

  it("states keyword-only facts for a client that drops the keywords", async () => {
    expect(await topN("codex-mcp-client")).toEqual({
      type: "integer",
      default: 20,
      description: "Rows to show. Default: 20.",
    });
  });

  it("states keyword-only facts for an unknown client", async () => {
    expect(await topN("some-new-client")).toEqual({
      type: "integer",
      default: 20,
      description: "Rows to show. Default: 20.",
    });
  });

  it("leaves the schema as it is for a client that shows the keywords", async () => {
    expect(await topN("claude-code")).toEqual({
      type: "integer",
      default: 20,
      description: "Rows to show.",
    });
  });
});

describe("startMcpServer screen capture after an interaction", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const PNG_CHANGED = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
  const CAPTURE_LISTING = {
    tools: [
      "gesture-tap",
      "gesture-pinch",
      "tv-remote",
      "await-ui-element",
      "await-screen-idle",
      "screenshot",
      "describe",
    ].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      ...(name === "screenshot" ? { outputHint: "image" } : {}),
    })),
  };
  // Short, so a capture call that never answers ends the test in about a second.
  const CAPTURE_MS = 1_000;
  let stub: Stub;
  let client: Client;
  let events: string[];
  let settled: boolean;
  let idleStatus: number;
  let screenshotStatus: number;
  let describeHint: string | undefined;
  let describeText: string;
  let describeCompact: string | undefined;
  let steady: boolean | undefined;
  let unchangedMs: number | undefined;
  let waitResult: Record<string, unknown>;
  let waitFailure: string | undefined;
  // A hanging route never answers, as a read of a frozen device's tree.
  let idleHangs: boolean;
  let describeHangs: boolean;
  // The screenshot answers with an artifact handle, which the adapter downloads.
  let shotAsArtifact: boolean;
  let screenshotPng: Buffer;

  const send = (res: http.ServerResponse, status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };
  const slow =
    (name: string, answer: (res: http.ServerResponse) => void): Route =>
    async (res) => {
      events.push(`${name} start`);
      await new Promise((r) => setTimeout(r, 100));
      events.push(`${name} end`);
      answer(res);
    };

  beforeEach(async () => {
    events = [];
    settled = true;
    idleStatus = 200;
    screenshotStatus = 200;
    describeHint = undefined;
    describeText = "button Done (0.1,0.2,0.3,0.1)";
    describeCompact = undefined;
    steady = undefined;
    unchangedMs = undefined;
    waitResult = { success: true, elapsed: 120 };
    waitFailure = undefined;
    idleHangs = false;
    describeHangs = false;
    shotAsArtifact = false;
    screenshotPng = PNG;
    const describeRoute = slow("describe", (res) =>
      send(res, 200, {
        data: {
          description: describeText,
          compact: describeCompact,
          hint: describeHint,
          steady,
        },
      })
    );
    stub = await startStub({
      routes: {
        "/tools/gesture-tap": (res) => send(res, 200, { data: { tapped: true } }),
        "/tools/gesture-pinch": (res) => send(res, 200, { data: { pinched: true } }),
        "/tools/tv-remote": (res) => send(res, 200, { data: { pressed: ["down"], count: 1 } }),
        "/tools/await-ui-element": (res) =>
          send(res, 200, { data: waitResult, ...(waitFailure ? { failure: waitFailure } : {}) }),
        "/tools/await-screen-idle": (res) => {
          if (idleHangs) return;
          if (idleStatus === 200)
            send(res, 200, { data: { settled, unchangedMs, waitedMs: 1, polls: 1 } });
          else send(res, idleStatus, { error: "await-screen-idle is not supported" });
        },
        "/tools/screenshot": slow("screenshot", (res) =>
          screenshotStatus !== 200
            ? send(res, screenshotStatus, { error: "screenshot failed" })
            : shotAsArtifact
              ? send(res, 200, {
                  data: {
                    __argentArtifact: true,
                    id: "shot-1",
                    filename: "shot.png",
                    mimeType: "image/png",
                    size: PNG.length,
                  },
                })
              : send(res, 200, { data: { url: `${stub.url}/shot.png`, path: "/tmp/shot.png" } })
        ),
        "/tools/describe": (res) => (describeHangs ? undefined : describeRoute(res)),
        "/shot.png": (res) => {
          res.writeHead(200, { "Content-Type": "image/png" });
          res.end(screenshotPng);
        },
        ...Object.fromEntries(
          ["screen-recording-stop", "native-profiler-stop"].map((name): [string, Route] => [
            `/tools/${name}`,
            slow(name, (res) =>
              send(res, 200, {
                data: {
                  __argentArtifact: true,
                  id: "kept-1",
                  filename: "kept.bin",
                  mimeType: "application/octet-stream",
                  size: PNG.length,
                },
              })
            ),
          ])
        ),
        "/artifacts/kept-1": (res) => {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(PNG);
        },
      },
      listing: CAPTURE_LISTING,
    });
    vi.stubEnv("ARGENT_TOOLS_URL", stub.url);
    vi.stubEnv("ARGENT_MCP_LOG", join(TEST_HOME, "mcp-calls.log"));
    client = await connect(
      {
        bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
        simulatorServerDir: "",
        nativeDevtoolsDir: "",
      },
      { captureTimeoutMs: CAPTURE_MS }
    );
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    await stub.close();
  });

  type Result = Awaited<ReturnType<Client["callTool"]>>;
  const tap = (udid = "u") =>
    client.callTool({ name: "gesture-tap", arguments: { udid, x: 0.5, y: 0.5 } });
  const wait = (udid = "u") =>
    client.callTool({
      name: "await-ui-element",
      arguments: { udid, condition: "visible", selector: { text: "Settings" } },
    });
  const describeScreen = (udid = "u") => client.callTool({ name: "describe", arguments: { udid } });
  /** The end of the text, from its header on: the element tree after an action, or the note. */
  const lastText = (result: Result) => {
    const text = textOf(result);
    const header = text.lastIndexOf(AUTO_DESCRIBE_HEADER);
    expect(header).toBeGreaterThanOrEqual(0);
    return text.slice(header);
  };
  /** The id the result gives its full tree, as the agent reads it. */
  const treeId = (result: Result) => {
    const id = /^Tree id: (\S+)$/m.exec(textOf(result))?.[1];
    expect(id).toMatch(/^[0-9a-z]{3}-\d+$/);
    return id!;
  };
  /** The id the result gives its full screenshot, as the agent reads it. */
  const screenshotId = (result: Result) => {
    const id = /^Screenshot id: (\S+)$/m.exec(textOf(result))?.[1];
    expect(id).toMatch(/^[0-9a-z]{3}-\d+$/);
    return id!;
  };
  const fullTree = (result: Result, tree: string) =>
    `${AUTO_DESCRIBE_HEADER}\nTree id: ${treeId(result)}\n${tree}`;
  const note = (id: string, tool: string) =>
    `${AUTO_DESCRIBE_HEADER}\n${unchangedTreeNote(id, tool)}`;
  /** What the adapter logged for each tree it read after an action, oldest first. */
  const loggedTrees = () =>
    readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "auto_describe");
  const toolCalls = () =>
    stub.requests.filter((r) => r.url.startsWith("/tools/")).map((r) => r.url);

  it("gives the caller's `out` to the screenshot renderer", async () => {
    const out = join(TEST_HOME, "kept.png");

    const result = await client.callTool({ name: "screenshot", arguments: { udid: "u", out } });

    const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    expect(text).toContain(`Could not save to ${out}:`);
  });

  it("appends the screenshot, then the element tree, after the tool result", async () => {
    const result = await tap();

    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text?: string }>;
    expect(content.map((c) => (c.type === "image" ? "image" : c.text!.split("\n")[0]))).toEqual([
      "ok",
      "--- Screen after action ---",
      "image",
      "Saved: /tmp/shot.png",
      "--- Elements after action (describe) ---",
    ]);
    expect(content.at(-1)!.text).toContain("button Done");
  });

  it("appends the screenshot and the focus view after a TV remote press", async () => {
    vi.stubEnv("ARGENT_AUTO_SCREENSHOT_DELAY_MS", "");
    const result = await client.callTool({
      name: "tv-remote",
      arguments: { udid: "u", button: "down" },
    });

    expect(result.isError).toBeFalsy();
    const idle = stub.requests.find((r) => r.url === "/tools/await-screen-idle");
    expect(JSON.parse(idle!.body)).toEqual({ udid: "u", timeoutMs: 1500 });
    const text = textOf(result);
    expect(text).toContain('"pressed"');
    expect(text).toContain("--- Screen after action ---");
    expect(text).toContain(AUTO_DESCRIBE_HEADER);
  });

  it("escapes control characters in the element tree", async () => {
    describeText = 'button "Pay\u001b[8mnow\u009b" (0.1,0.2,0.3,0.1)';

    const result = await tap();

    expect(lastText(result)).toBe(
      fullTree(result, 'button "Pay\\u001b[8mnow\\u009b" (0.1,0.2,0.3,0.1)')
    );
  });

  it("keeps describe's hint with the element tree", async () => {
    describeHint = "1 element(s) lie outside the app window and were omitted.";

    const result = await tap();

    expect(lastText(result)).toBe(
      "--- Elements after action (describe) ---\n" +
        `Tree id: ${treeId(result)}\n` +
        "Hint: 1 element(s) lie outside the app window and were omitted.\n" +
        "button Done (0.1,0.2,0.3,0.1)"
    );
  });

  it("shows a hint once when the tree already contains it", async () => {
    describeHint = "No focusable elements. Wait and call describe again.";
    describeText = `Focused: (none)\nFocusable: (none reported)\n\nNote: ${describeHint}`;

    const result = await tap();

    expect(lastText(result)).toBe(fullTree(result, describeText));
  });

  it("sends a note in place of an identical tree and an identical screenshot", async () => {
    const first = await tap();

    const second = await wait();

    expect(lastText(second)).toBe(note(treeId(first), "gesture-tap"));
    expect(textOf(second)).not.toContain("button Done");
    const content = second.content as Array<{ type: string; text?: string }>;
    expect(content.some((c) => c.type === "image")).toBe(false);
    expect(textOf(second)).toContain(unchangedScreenshotNote(screenshotId(first), "gesture-tap"));
  });

  it("sends a result without an image as one text block, one part per line", async () => {
    const tapped = await tap();
    const shotNote = unchangedScreenshotNote(screenshotId(tapped), "gesture-tap");

    const described = await describeScreen();
    const waited = await wait();

    // Claude Code shows the blocks of such a result with nothing between them.
    expect(described.content).toEqual([
      {
        type: "text",
        text: [
          '{"description":"button Done (0.1,0.2,0.3,0.1)"}',
          `Tree id: ${treeId(described)}`,
        ].join("\n"),
      },
    ]);
    expect(waited.content).toEqual([
      {
        type: "text",
        text: [
          '{"success":true,"elapsed":120}',
          "--- Screen after action ---",
          shotNote,
          note(treeId(described), "describe"),
        ].join("\n"),
      },
    ]);
  });

  it("skips tree memory on describe({ raw: true }) so later pruned auto-describes keep the last pruned base", async () => {
    const pruned = await describeScreen();
    const prunedId = treeId(pruned);

    describeText = "ROOT AXGroup (0,0,1,1)\n  button Done (0.1,0.2,0.3,0.1)";
    const raw = await client.callTool({ name: "describe", arguments: { udid: "u", raw: true } });
    expect(textOf(raw)).not.toContain("Tree id:");

    describeText = "button Done (0.1,0.2,0.3,0.1)";
    const followUp = await wait();
    expect(lastText(followUp)).toBe(note(prunedId, "describe"));
  });

  it("still sends a changed screenshot when the tree is identical", async () => {
    const first = await tap();
    screenshotPng = PNG_CHANGED;

    const second = await wait();

    expect(lastText(second)).toBe(note(treeId(first), "gesture-tap"));
    const content = second.content as Array<{ type: string; text?: string }>;
    expect(content.some((c) => c.type === "image")).toBe(true);
    expect(screenshotId(second)).not.toBe(screenshotId(first));
  });

  it("gives an explicit screenshot call an id and compares later auto-screenshots with it, unless includeImageInContext is false", async () => {
    const hidden = await client.callTool({
      name: "screenshot",
      arguments: { udid: "u", includeImageInContext: false },
    });
    expect(textOf(hidden)).not.toContain("Screenshot id:");
    // Agent never saw the hidden screenshot, so the next tap still sends the image.
    const afterHidden = await tap();
    expect((afterHidden.content as Array<{ type: string }>).some((c) => c.type === "image")).toBe(
      true
    );

    screenshotPng = PNG_CHANGED;
    const explicit = await client.callTool({ name: "screenshot", arguments: { udid: "u" } });
    const id = screenshotId(explicit);
    expect(textOf(explicit)).toContain(screenshotIdLine(id));

    const followUp = await wait();
    expect((followUp.content as Array<{ type: string }>).some((c) => c.type === "image")).toBe(
      false
    );
    expect(textOf(followUp)).toContain(unchangedScreenshotNote(id, "screenshot"));
  });

  it("sends a changed tree in full, under a new id, when the diff is not short enough", async () => {
    const first = await tap();
    describeText = "button Save (0.1,0.2,0.3,0.1)";

    const second = await tap();

    expect(lastText(second)).toBe(fullTree(second, describeText));
    expect(treeId(second)).not.toBe(treeId(first));
  });

  it("sends a cumulative diff against the last full tree when only a few lines change", async () => {
    const list = Array.from(
      { length: 20 },
      (_, i) => `  AXButton "Row ${i}" (0.000,${(i * 0.04).toFixed(3)},1.000,0.040)`
    ).join("\n");
    describeText = list;
    const first = await tap();
    const id = treeId(first);

    describeText = list.replace('"Row 2"', '"Row 2" value="on"');
    const second = await tap();

    expect(lastText(second)).toBe(
      [
        AUTO_DESCRIBE_HEADER,
        treeDiffHeader(id, "gesture-tap"),
        '    AXButton "Row 1" (0.000,0.040,1.000,0.040)',
        '-   AXButton "Row 2" (0.000,0.080,1.000,0.040)',
        '+   AXButton "Row 2" value="on" (0.000,0.080,1.000,0.040)',
        '    AXButton "Row 3" (0.000,0.120,1.000,0.040)',
      ].join("\n")
    );
    expect(loggedTrees().at(-1)).toMatchObject({ mode: "diff", identical: false, note: false });
  });

  it("gives the tree of the agent's describe call an id, and names it in the next note", async () => {
    // The memory already holds the same tree from the tap: the describe call
    // replaces that record, so the note names the tree the agent read last.
    const tapped = await tap();

    const described = await describeScreen();

    // `describe` returns only the tree and its id (no auto-screenshot or idle wait).
    expect(textOf(described).split("\n")).toEqual([
      '{"description":"button Done (0.1,0.2,0.3,0.1)"}',
      `Tree id: ${treeId(described)}`,
    ]);
    expect(textOf(described)).toContain("button Done");
    expect(treeId(described)).not.toBe(treeId(tapped));
    expect(lastText(await wait())).toBe(note(treeId(described), "describe"));
  });

  it("sends the tree in full when it lacks the hint of the agent's describe call", async () => {
    describeHint = "The display is suspended.";
    await describeScreen();
    describeHint = undefined;

    const result = await tap();

    expect(lastText(result)).toBe(fullTree(result, describeText));
  });

  it("sends the tree in full when only describe's hint is new", async () => {
    await tap();
    describeHint = "The display is suspended.";

    const result = await tap();

    expect(lastText(result)).toBe(
      fullTree(result, `Hint: The display is suspended.\n${describeText}`)
    );
  });

  it("keeps the trees of two devices apart", async () => {
    const first = await tap("u");

    const other = await tap("v");

    expect(lastText(other)).toBe(fullTree(other, describeText));
    expect(lastText(await wait("u"))).toBe(note(treeId(first), "gesture-tap"));
    expect(lastText(await wait("v"))).toBe(note(treeId(other), "gesture-tap"));
  });

  // The SDK drops the response of a call the client cancelled, while the
  // handler runs to its end.
  it.each([
    ["an action", () => ({ name: "gesture-tap", arguments: { udid: "u", x: 0.5, y: 0.5 } })],
    ["a describe call", () => ({ name: "describe", arguments: { udid: "u" } })],
  ])("sends the tree in full after %s the client gave up on", async (_label, call) => {
    // The stub answers describe after 100 ms.
    await expect(client.callTool(call(), undefined, { timeout: 30 })).rejects.toThrow(/timed out/i);
    await vi.waitFor(() => expect(events).toContain("describe end"));
    await new Promise((r) => setTimeout(r, 50));

    const result = await wait();

    expect(lastText(result)).toBe(fullTree(result, describeText));
  });

  it("sends the tree in full after an action the client gave up on once its tree was read", async () => {
    // The tree is recorded while the screenshot is still in flight; the cancel ends the screenshot.
    stub.hanging.add("/tools/screenshot");
    const before = loggedTrees().length;
    const controller = new AbortController();

    const pending = client.callTool(
      { name: "gesture-tap", arguments: { udid: "u", x: 0.5, y: 0.5 } },
      undefined,
      { signal: controller.signal }
    );
    await vi.waitFor(() => expect(loggedTrees()).toHaveLength(before + 1));
    controller.abort("stopped in the editor");
    await expect(pending).rejects.toThrow("stopped in the editor");
    await vi.waitFor(() => expect(stub.hungUp).toEqual(["/tools/screenshot"]));
    stub.hanging.delete("/tools/screenshot");

    const result = await wait();

    expect(lastText(result)).toBe(fullTree(result, describeText));
  });

  it("logs whether each tree repeated the last full one, and whether a note replaced it", async () => {
    const before = loggedTrees().length;
    await tap();
    for (let i = 0; i < 4; i++) await wait();
    describeText = "button Save (0.1,0.2,0.3,0.1)";
    await wait();

    expect(
      loggedTrees()
        .slice(before)
        .map(({ name, identical, note: noted }) => ({ name, identical, noted }))
    ).toEqual([
      { name: "gesture-tap", identical: false, noted: false },
      { name: "await-ui-element", identical: true, noted: true },
      { name: "await-ui-element", identical: true, noted: true },
      { name: "await-ui-element", identical: true, noted: true },
      // Sent in full again after three notes: still a repeat.
      { name: "await-ui-element", identical: true, noted: false },
      { name: "await-ui-element", identical: false, noted: false },
    ]);
  });

  it("gives describe no tree id when the element tree after an action is turned off", async () => {
    setFlag("disable-auto-describe", true, "global", { homeDir: TEST_HOME });
    try {
      const other = await connect(
        {
          bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
          simulatorServerDir: "",
          nativeDevtoolsDir: "",
        },
        { captureTimeoutMs: CAPTURE_MS }
      );
      const described = await other.callTool({ name: "describe", arguments: { udid: "u" } });
      await other.close();

      expect(textOf(described)).toContain("button Done");
      expect(textOf(described)).not.toContain("Tree id");
    } finally {
      setFlag("disable-auto-describe", false, "global", { homeDir: TEST_HOME });
    }
  });

  it("declares the capture budget as the deadline of each capture call", async () => {
    await tap();

    const deadline = (url: string) =>
      Number(stub.requests.find((r) => r.url === url)!.headers["x-argent-deadline-ms"]);
    expect(deadline("/tools/gesture-tap")).toBe(30_000);
    const idleBudget = getAutoScreenshotDelayMs("gesture-tap") + CAPTURE_MS;
    expect(deadline("/tools/await-screen-idle")).toBeGreaterThan(idleBudget - 500);
    expect(deadline("/tools/await-screen-idle")).toBeLessThanOrEqual(idleBudget);
    for (const url of ["/tools/screenshot", "/tools/describe"]) {
      expect(deadline(url)).toBeGreaterThan(0);
      expect(deadline(url)).toBeLessThanOrEqual(CAPTURE_MS);
    }
  });

  it("reads the tree first in adaptive mode once settled, then takes a screenshot only when needed", async () => {
    // Default stub tree has 1 line (sparse), so adaptive mode reads describe first, then captures screenshot.
    await tap();
    expect(events).toEqual([
      "describe start",
      "describe end",
      "screenshot start",
      "screenshot end",
    ]);
  });

  it("skips the screenshot on a rich settled tree and triggers one when a follow-up tap leaves the tree unchanged", async () => {
    const logPath = join(TEST_HOME, "mcp-calls.log");
    const logStart = readFileSync(logPath, "utf8").length;
    const richTree = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      ...Array.from(
        { length: 12 },
        (_, i) => `  AXButton "Row ${i}" @(0.5,${(0.1 + i * 0.05).toFixed(2)})`
      ),
    ].join("\n");
    describeText = richTree;

    // First tap onto a rich settled tree: no screenshot needed.
    const first = await tap();
    expect(textOf(first)).not.toContain("--- Screen after action ---");
    expect(textOf(first)).toContain(AUTO_DESCRIBE_HEADER);
    expect(toolCalls().filter((u) => u === "/tools/screenshot")).toHaveLength(0);

    // Second tap changes one row (diff): still rich & changed, so no screenshot needed.
    describeText = richTree.replace('"Row 2"', '"Row 2" value="1"');
    const second = await tap();
    expect(textOf(second)).not.toContain("--- Screen after action ---");
    expect(toolCalls().filter((u) => u === "/tools/screenshot")).toHaveLength(0);

    // Third tap leaves the post-diff tree identical (e.g. visual-only / occluded / missed tap):
    // adaptive mode must immediately capture a screenshot.
    const third = await tap();
    expect(textOf(third)).toContain("--- Screen after action ---");
    expect(toolCalls().filter((u) => u === "/tools/screenshot")).toHaveLength(1);

    const logEntries = readFileSync(logPath, "utf8")
      .slice(logStart)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logEntries.filter((e) => e.event === "auto_screenshot_skipped")).toHaveLength(2);
    expect(logEntries.find((e) => e.event === "auto_screenshot")?.reason).toBe("tree-unchanged");
  });

  it("triggers a screenshot when a tap leaves the tree unchanged but drops describe's hint", async () => {
    describeText = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      ...Array.from(
        { length: 12 },
        (_, i) => `  AXButton "Row ${i}" @(0.5,${(0.1 + i * 0.05).toFixed(2)})`
      ),
    ].join("\n");
    describeHint = "Argent could not verify all pre-boot accessibility settings.";
    await tap();

    // The read recovered and the tap changed nothing: only the hint line is gone.
    describeHint = undefined;
    const second = await tap();
    expect(textOf(second)).toContain("--- Screen after action ---");

    const reasons = readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "auto_screenshot")
      .map((entry) => entry.reason);
    expect(reasons.slice(-2)).toEqual(["degraded-tree", "tree-unchanged"]);
  });

  it("still captures a screenshot for visual-spatial gestures even on a rich settled tree", async () => {
    describeText = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Photos" @(0.5,0.08)',
      '  AXButton "Back" @(0.1,0.08)',
      '  AXButton "Share" @(0.9,0.08)',
      '  AXButton "Delete" @(0.9,0.92)',
    ].join("\n");

    const result = await client.callTool({
      name: "gesture-pinch",
      arguments: { udid: "u", x: 0.5, y: 0.5, scale: 2 },
    });

    expect(textOf(result)).toContain("--- Screen after action ---");
    expect(events.slice(0, 2).sort()).toEqual(["describe start", "screenshot start"]);
  });

  it("captures the screenshot and the tree in parallel when always-auto-screenshot is enabled", async () => {
    describeText = [
      "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
      '  AXHeading "Settings" @(0.2,0.12)',
      '  AXButton "General" @(0.5,0.36)',
      '  AXButton "Accessibility" @(0.5,0.42)',
      '  AXButton "Camera" @(0.5,0.5)',
    ].join("\n");
    setFlag("always-auto-screenshot", true, "global");
    const alwaysClient = await connect(
      {
        bundlePath: join(TEST_HOME, "missing", "tool-server.cjs"),
        simulatorServerDir: "",
        nativeDevtoolsDir: "",
      },
      { captureTimeoutMs: CAPTURE_MS }
    );
    try {
      const result = await alwaysClient.callTool({
        name: "gesture-tap",
        arguments: { udid: "u", x: 0.5, y: 0.5 },
      });
      expect(textOf(result)).toContain("--- Screen after action ---");
      expect(events.slice(0, 2).sort()).toEqual(["describe start", "screenshot start"]);
    } finally {
      await alwaysClient.close();
      unsetFlag("always-auto-screenshot", "global");
    }
  });

  const RICH_TREE = [
    "Source: ax-service | Mode: flat | Coords: @(x,y) tap, (x,y,w,h) bounds [0,1]",
    ...Array.from(
      { length: 12 },
      (_, i) => `  AXButton "Row ${i}" @(0.5,${(0.1 + i * 0.05).toFixed(2)})`
    ),
  ].join("\n");

  it("captures the tree after the screenshot when the screen did not settle", async () => {
    settled = false;

    await tap();

    expect(events).toEqual([
      "screenshot start",
      "screenshot end",
      "describe start",
      "describe end",
    ]);
  });

  it("captures the tree after the screenshot when the settle wait fails", async () => {
    idleStatus = 400;

    await tap();

    expect(events).toEqual([
      "screenshot start",
      "screenshot end",
      "describe start",
      "describe end",
    ]);
  });

  it("sends no screenshot of an unsettled screen that held a rich tree and still shows it", async () => {
    settled = false;
    unchangedMs = 500;
    steady = true;
    describeText = RICH_TREE;

    const result = await tap();

    expect(textOf(result)).toContain("Row 2");
    expect(toolCalls()).not.toContain("/tools/screenshot");
  });

  it("reads the tree of an unsettled screen only after it held longer than a transition can stand still", async () => {
    settled = false;
    unchangedMs = 300;
    steady = true;
    describeText = RICH_TREE;

    const started = performance.now();
    await tap();

    expect(performance.now() - started).toBeGreaterThanOrEqual(195);
    expect(toolCalls()).not.toContain("/tools/screenshot");
  });

  it.each([
    ["has just changed", 249, true, RICH_TREE],
    ["changed after the wait", 500, undefined, RICH_TREE],
    ["has a sparse tree", 500, true, "button Done (0.1,0.2,0.3,0.1)"],
  ])("sends the screenshot of an unsettled screen that %s", async (_label, held, same, tree) => {
    settled = false;
    unchangedMs = held;
    steady = same;
    describeText = tree;

    expect(textOf(await tap())).toContain("--- Screen after action ---");
  });

  it("shows the compact tree but judges the full one when it decides on the screenshot", async () => {
    describeText = RICH_TREE;
    describeCompact = 'button "Row 0" @(0.5,0.10)';

    const result = await tap();

    expect(lastText(result)).toBe(fullTree(result, describeCompact));
    expect(toolCalls()).not.toContain("/tools/screenshot");
    expect((await describeScreen()).content).toEqual([
      { type: "text", text: expect.stringMatching(/^button "Row 0" @\(0\.5,0\.10\)\nTree id: /) },
    ]);
  });

  it("keeps the tool result and the tree when the screenshot fails", async () => {
    screenshotStatus = 500;

    const result = await tap();

    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    expect(text).toMatch(/^ok$/m);
    expect(text).not.toContain("--- Screen after action ---");
    expect(text).toContain("--- Elements after action (describe) ---");
  });

  // `unreadable` as well: the wait also reports it when its reads were only
  // slow, or on an Apple TV, where `describe` still reads the tree.
  it.each(["unmet", "unreadable"])(
    "settles and appends the screen and the tree after a wait that ends %s",
    async (cause) => {
      waitResult = { success: false, elapsed: 5002, cause };

      const result = await wait();

      const calls = toolCalls();
      expect(calls.slice(0, 2)).toEqual(["/tools/await-ui-element", "/tools/await-screen-idle"]);
      // Sent together, in either order, once the screen settled.
      expect(calls.slice(2).sort()).toEqual(["/tools/describe", "/tools/screenshot"]);
      const text = textOf(result);
      expect(text).toContain("--- Screen after action ---");
      expect(text).toContain(AUTO_DESCRIBE_HEADER);
    }
  );

  // Claude Code passes only the text of an error result to the model, so a
  // failure that carries the screen is not marked an error.
  it("keeps the screenshot of a failed wait, led by the reason, without marking an error", async () => {
    waitResult = { success: false, elapsed: 5002, cause: "unmet" };
    waitFailure = "the element never appeared";

    const result = await wait();

    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text?: string }>;
    expect(content[0]!.text!.startsWith("Failed: the element never appeared")).toBe(true);
    expect(content.some((c) => c.type === "image")).toBe(true);
  });

  it("drops a tree read that outlasts the capture budget, and sends it once", async () => {
    describeHangs = true;

    const started = Date.now();
    const result = await tap();

    expect(Date.now() - started).toBeLessThan(CAPTURE_MS + 2_000);
    expect(result.isError).toBeFalsy();
    expect(toolCalls().filter((url) => url === "/tools/describe")).toHaveLength(1);
    const text = textOf(result);
    expect(text).toMatch(/^ok$/m);
    expect(text).toContain("--- Screen after action ---");
    expect(text).not.toContain(AUTO_DESCRIBE_HEADER);
  });

  it("captures the screen after a settle wait that never answers", async () => {
    // The settle call is capped at the tap's settle budget plus CAPTURE_MS.
    idleHangs = true;

    const result = await tap();

    expect(toolCalls().filter((url) => url === "/tools/await-screen-idle")).toHaveLength(1);
    const text = textOf(result);
    expect(text).toContain("--- Screen after action ---");
    expect(text).toContain(AUTO_DESCRIBE_HEADER);
  });

  it("keeps the settle and capture budgets through a garbage collection", async () => {
    vi.stubEnv("ARGENT_AUTO_SCREENSHOT_DELAY_MS", "300");
    idleHangs = true;
    describeHangs = true;
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const collect = setInterval(gc, 20);
    const started = Date.now();
    try {
      const result = await tap();

      // 300 + CAPTURE_MS for the settle wait, CAPTURE_MS for the captures.
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(textOf(result)).toContain("--- Screen after action ---");
      expect(textOf(result)).not.toContain(AUTO_DESCRIBE_HEADER);
    } finally {
      clearInterval(collect);
    }
  });

  const cancellableTap = (signal: AbortSignal) =>
    client.callTool({ name: "gesture-tap", arguments: { udid: "u", x: 0.5, y: 0.5 } }, undefined, {
      signal,
    });

  it.each(["/artifacts/shot-1", "/shot.png"])(
    "drops a screenshot download %s that outlasts the capture budget",
    async (route) => {
      shotAsArtifact = route !== "/shot.png";
      stub.hanging.add(route);
      const started = Date.now();

      const result = await tap();

      // The stalled download answers after 3 s; CAPTURE_MS ends it first.
      expect(Date.now() - started).toBeLessThan(2_500);
      await vi.waitFor(() => expect(stub.hungUp).toEqual([route]));
      const text = textOf(result);
      expect(text).not.toContain("--- Screen after action ---");
      expect(text).toContain(AUTO_DESCRIBE_HEADER);
    }
  );

  it.each([
    "/tools/await-screen-idle",
    "/tools/screenshot",
    "/artifacts/shot-1",
    "/shot.png",
    "/tools/describe",
  ])("ends the capture request %s of an interaction the client cancels", async (route) => {
    shotAsArtifact = route !== "/shot.png";
    stub.hanging.add(route);
    const controller = new AbortController();

    const pending = cancellableTap(controller.signal);
    await vi.waitFor(() => expect(stub.requests.filter((r) => r.url === route)).toHaveLength(1));
    controller.abort("stopped in the editor");

    await expect(pending).rejects.toThrow("stopped in the editor");
    // Well inside CAPTURE_MS, whose timeout also ends a capture request.
    await vi.waitFor(() => expect(stub.hungUp).toEqual([route]), { timeout: 300 });
  });

  it.each(["screen-recording-stop", "native-profiler-stop"])(
    "saves the file of a %s the client cancels, since a retry finds no session",
    async (name) => {
      const artifactsDir = join(TEST_HOME, `artifacts-${name}`);
      vi.stubEnv("ARGENT_ARTIFACTS_DIR", artifactsDir);
      const controller = new AbortController();

      const pending = client.callTool({ name, arguments: { udid: "u" } }, undefined, {
        signal: controller.signal,
      });
      await vi.waitFor(() =>
        expect(stub.requests.filter((r) => r.url === `/tools/${name}`)).toHaveLength(1)
      );
      controller.abort("stopped in the editor");

      await expect(pending).rejects.toThrow("stopped in the editor");
      await vi.waitFor(() =>
        expect(
          readdirSync(artifactsDir, { recursive: true }).map((f) => basename(String(f)))
        ).toContain("kept.bin")
      );
      expect(stub.hungUp).toEqual([]);
    }
  );

  it("ends the artifact download of a screenshot the client cancels", async () => {
    const route = "/artifacts/shot-1";
    shotAsArtifact = true;
    stub.hanging.add(route);
    const controller = new AbortController();

    const pending = client.callTool({ name: "screenshot", arguments: { udid: "u" } }, undefined, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(stub.requests.filter((r) => r.url === route)).toHaveLength(1));
    controller.abort("stopped in the editor");

    await expect(pending).rejects.toThrow("stopped in the editor");
    await vi.waitFor(() => expect(stub.hungUp).toEqual([route]), { timeout: 300 });
  });

  it("skips the fallback wait for the screen once the client cancels", async () => {
    vi.stubEnv("ARGENT_AUTO_SCREENSHOT_DELAY_MS", "60000");
    stub.hanging.add("/tools/await-screen-idle");
    const controller = new AbortController();

    const pending = cancellableTap(controller.signal);
    await vi.waitFor(() =>
      expect(toolCalls().filter((url) => url === "/tools/await-screen-idle")).toHaveLength(1)
    );
    controller.abort("cancelled during the wait");

    await expect(pending).rejects.toThrow("cancelled during the wait");
    // The handler's last step logs the describe it skipped.
    await vi.waitFor(() =>
      expect(readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")).toContain(
        '"error":"cancelled during the wait"'
      )
    );
    expect(toolCalls()).not.toContain("/tools/screenshot");
  });

  it("sleeps out the settle budget when the settle wait fails", async () => {
    vi.stubEnv("ARGENT_AUTO_SCREENSHOT_DELAY_MS", "600");
    idleStatus = 400;
    const started = Date.now();

    await tap();

    expect(Date.now() - started).toBeGreaterThanOrEqual(550);
  });

  it("ends the fallback sleep at a cancel", async () => {
    vi.stubEnv("ARGENT_AUTO_SCREENSHOT_DELAY_MS", "60000");
    idleStatus = 400;
    const controller = new AbortController();

    const pending = cancellableTap(controller.signal);
    await vi.waitFor(() =>
      expect(toolCalls().filter((url) => url === "/tools/await-screen-idle")).toHaveLength(1)
    );
    // Into the sleep that follows the failed settle wait.
    await new Promise((r) => setTimeout(r, 100));
    controller.abort("cancelled during the sleep");

    await expect(pending).rejects.toThrow("cancelled during the sleep");
    // The handler's last step logs the describe it skipped.
    await vi.waitFor(() =>
      expect(readFileSync(join(TEST_HOME, "mcp-calls.log"), "utf8")).toContain(
        '"error":"cancelled during the sleep"'
      )
    );
  });
});

describe("startMcpServer with a local tool-server", () => {
  // No link and no ARGENT_TOOLS_URL: the adapter finds its tool-server through
  // the state file of its bundle, as an editor session does. The record names
  // this process's pid with `managed: "cli"`, so the launcher reuses it and
  // never signals it. The bundle does not exist, so the launcher cannot spawn.
  const paths: ToolsServerPaths = {
    bundlePath: "",
    simulatorServerDir: "",
    nativeDevtoolsDir: "",
  };
  let stubs: Stub[];
  let client: Client;

  async function startRecordedStub(token: string): Promise<Stub> {
    const stub = await startStub({ token });
    stubs.push(stub);
    await toolsClient.writeToolsServerState({
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      bundlePath: paths.bundlePath,
      host: "127.0.0.1",
      token,
      managed: "cli",
    });
    return stub;
  }

  const postsTo = (stub: Stub, path: string) =>
    stub.requests.filter((r) => r.method === "POST" && r.url === path);

  beforeEach(async () => {
    stubs = [];
    paths.bundlePath = join(TEST_HOME, `missing-${randomUUID()}`, "tool-server.cjs");
    vi.stubEnv("ARGENT_TOOLS_URL", "");
    vi.stubEnv("ARGENT_MCP_LOG", join(TEST_HOME, "mcp-calls.log"));
  });

  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    await toolsClient.clearToolsServerState(paths.bundlePath);
    for (const stub of stubs) await stub.close();
  });

  it("sends the token of the local tool-server", async () => {
    const first = await startRecordedStub("tok-1");
    client = await connect(paths);

    const result = await client.callTool({ name: "noted", arguments: {} });

    expect(result.isError).toBeFalsy();
    const calls = postsTo(first, "/tools/noted");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.authorization).toBe("Bearer tok-1");
  });

  it("keeps reading file inputs in place after a link is added mid-session", async () => {
    const first = await startRecordedStub("tok-1");
    client = await connect(paths);
    vi.stubEnv("ARGENT_TOOLS_URL", first.url);
    const appPath = makeApp();

    const result = await client.callTool({
      name: "reinstall-app",
      arguments: { udid: "u", bundleId: "x", appPath },
    });

    expect(result.isError).toBeFalsy();
    expect(postsTo(first, "/upload")).toHaveLength(0);
    const sent = JSON.parse(postsTo(first, "/tools/reinstall-app")[0]!.body) as {
      appPath: Record<string, unknown>;
    };
    expect(sent.appPath.path).toBe(appPath);
    expect(sent.appPath).not.toHaveProperty("uploadId");
  });

  it("sends a call to the tool-server that replaced a dead one, with its new token", async () => {
    const first = await startRecordedStub("tok-1");
    client = await connect(paths);
    // The local tool-server dies and a new one takes its place on another port.
    const second = await startRecordedStub("tok-2");
    await first.close();

    const result = await client.callTool({ name: "noted", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('"ok":true');
    const calls = postsTo(second, "/tools/noted");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.authorization).toBe("Bearer tok-2");
  });
});
