import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const callTool = vi.fn();
const materializeArtifacts = vi.fn();
const createToolsClient = vi.fn();
const killToolServer = vi.fn();
const fetchDeviceUsage = vi.fn();

vi.mock("@argent/tools-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@argent/tools-client")>();
  return {
    ...actual,
    createToolsClient,
    materializeArtifacts,
    killToolServer,
    fetchDeviceUsage,
  };
});

vi.mock("@argent/configuration-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@argent/configuration-core")>();
  return {
    ...actual,
    FLAG_REGISTRY: [
      { name: "on-flag", description: "a" },
      { name: "off-flag", description: "b" },
    ],
    isFeatureEnabled: (name: string) => name === "on-flag",
  };
});

const { ToolInvocationError } = await import("@argent/tools-client");
const { createArgentClient, ArgentToolError, getDeviceUsage, listFlags } =
  await import("../src/client.js");

const servers: Server[] = [];
const homes: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((server) => new Promise((r) => server.close(r))));
});

interface ToolCall {
  path?: string;
  headers: IncomingHttpHeaders;
}

/** A tool-server with `list-devices` that records each tool call. */
async function fakeToolServer(): Promise<{ url: string; port: number; calls: ToolCall[] }> {
  const calls: ToolCall[] = [];
  const server = createServer((req, res) => {
    if (req.method === "POST") calls.push({ path: req.url, headers: req.headers });
    const tools = [{ name: "list-devices", description: "", inputSchema: {} }];
    req.resume().on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.method === "POST" ? { data: { devices: [] } } : { tools }));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, calls };
}

async function useRealToolsClient(): Promise<void> {
  const actual =
    await vi.importActual<typeof import("@argent/tools-client")>("@argent/tools-client");
  createToolsClient.mockImplementation(actual.createToolsClient);
  materializeArtifacts.mockImplementation(async (data: unknown) => ({ result: data, images: [] }));
}

function sent(calls: ToolCall[]): Array<[string | undefined, unknown, unknown]> {
  return calls.map((c) => [c.path, c.headers.authorization, c.headers["x-argent-session"]]);
}

beforeEach(() => {
  callTool.mockReset();
  materializeArtifacts.mockReset();
  killToolServer.mockReset();
  createToolsClient.mockReset().mockImplementation(() => ({
    fetchTools: async () => [
      { name: "describe", description: "d", inputSchema: {}, fileInputs: [], alwaysLoad: true },
    ],
    callTool,
    baseUrl: async () => ({ url: "http://127.0.0.1:1", token: "t" }),
  }));
});

describe("createArgentClient", () => {
  it("lists only the public tool fields", async () => {
    expect(await createArgentClient().listTools()).toEqual([
      { name: "describe", description: "d", inputSchema: {} },
    ]);
  });

  it("passes on the failure the result reports", async () => {
    callTool.mockResolvedValue({ data: { ok: false }, failure: 'e2e test "a" failed' });
    materializeArtifacts.mockResolvedValue({ result: { ok: false }, images: [] });

    const result = await createArgentClient().callTool("e2e-execute", { project_root: "/p" });

    expect(result).toEqual({
      data: { ok: false },
      note: undefined,
      failure: 'e2e test "a" failed',
    });
  });

  it("returns the materialized result and forwards the device id", async () => {
    callTool.mockResolvedValue({ data: { image: "handle" }, note: "n" });
    materializeArtifacts.mockResolvedValue({ result: { image: "/tmp/shot.png" }, images: [] });

    const result = await createArgentClient().callTool("screenshot", { udid: "U1" });

    expect(result).toEqual({ data: { image: "/tmp/shot.png" }, note: "n" });
    expect(result).not.toHaveProperty("failure");
    expect(materializeArtifacts).toHaveBeenCalledWith(
      { image: "handle" },
      { toolsUrl: "http://127.0.0.1:1", authToken: "t", deviceId: "U1", signal: undefined }
    );
  });

  it("forwards the signal to the artifact download and throws when it aborts there", async () => {
    const controller = new AbortController();
    const reason = new Error("gave up");
    callTool.mockResolvedValue({ data: { video: "handle" } });
    // The abort lands mid-download, which reads the artifact as missing.
    materializeArtifacts.mockImplementation(async (_data, ctx: { signal?: AbortSignal }) => {
      expect(ctx.signal).toBe(controller.signal);
      controller.abort(reason);
      return { result: { video: null }, images: [] };
    });

    const error = await createArgentClient()
      .callTool("screen-recording-stop", { udid: "U1" }, { signal: controller.signal })
      .catch((e: unknown) => e);

    expect(error).toBe(reason);
  });

  it("rethrows a tool-server failure as ArgentToolError", async () => {
    callTool.mockRejectedValue(
      new ToolInvocationError("bad", { errorCode: "C", errorKind: "validation", issues: [1] })
    );

    const error = await createArgentClient()
      .callTool("list-devices")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ArgentToolError);
    expect(error).toMatchObject({ message: "bad", code: "C", kind: "validation", issues: [1] });
  });

  it("rejects both names of one param as ArgentToolError with issues, sending nothing", async () => {
    // The real tools client, which refuses the call before it is sent (#1794).
    const actual =
      await vi.importActual<typeof import("@argent/tools-client")>("@argent/tools-client");
    const fetchImpl = vi.fn(async () => Response.json({ tools: [] }));
    const baseUrl = vi.fn(async () => ({ url: "http://stub", token: "t", remote: false }));
    createToolsClient.mockImplementation(() => actual.createToolsClient({ baseUrl, fetchImpl }));

    const error = await createArgentClient()
      .callTool("e2e-execute", {
        project_root: "/p",
        device: "d",
        flow_path: "/p/.argent/e2e/a.yaml",
        e2e_test_path: "/p/.argent/e2e/a.yaml",
      })
      .catch((e: unknown) => e);

    const message = "Pass e2e_test_path or its former name flow_path, not both.";
    expect(error).toBeInstanceOf(ArgentToolError);
    expect(error).toMatchObject({
      message,
      kind: "validation",
      issues: [{ code: "custom", path: [], message }],
    });
    // Neither a tool-server is looked up (or started) nor a request sent.
    expect(baseUrl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("forwards the abort signal of listTools", async () => {
    const fetchTools = vi.fn(async () => []);
    createToolsClient.mockImplementation(() => ({ fetchTools, callTool }));
    const { signal } = new AbortController();

    await createArgentClient().listTools({ signal });

    expect(fetchTools).toHaveBeenCalledWith({ signal });
  });

  it("passes an abort through unwrapped and skips materialization", async () => {
    const controller = new AbortController();
    const reason = new Error("gave up");
    // The reply lands, then the caller aborts before the artifacts are read.
    callTool.mockImplementation(async () => {
      controller.abort(reason);
      return { data: { image: "handle" } };
    });

    const error = await createArgentClient()
      .callTool("screenshot", { udid: "U1" }, { signal: controller.signal })
      .catch((e: unknown) => e);

    expect(error).toBe(reason);
    expect(materializeArtifacts).not.toHaveBeenCalled();
  });

  it("stops its own tool-server and reconnects on the next call", async () => {
    killToolServer.mockResolvedValue(true);
    const argent = createArgentClient();

    const fetchTools = vi.fn(async () => []);
    createToolsClient.mockReturnValue({ fetchTools });
    expect(await argent.stopServer()).toBe(true);
    // The shared server: this process has no Argent Cloud credential.
    expect(killToolServer).toHaveBeenCalledWith(
      expect.stringMatching(/tool-server\.cjs$/),
      undefined
    );
    await argent.listTools();
    expect(fetchTools).toHaveBeenCalledOnce();

    killToolServer.mockResolvedValue(false);
    expect(await argent.stopServer()).toBe(false);
  });
});

describe("createArgentClient options", () => {
  it("calls the tool-server, token, and session it is given, and the session of each call", async () => {
    await useRealToolsClient();
    const server = await fakeToolServer();
    vi.stubEnv("ARGENT_TOOLS_URL", "http://127.0.0.1:9");
    vi.stubEnv("ARGENT_AUTH_TOKEN", "env-token");
    vi.stubEnv("ARGENT_SESSION", "env-session");

    const argent = createArgentClient({ toolsUrl: `${server.url}/`, authToken: "t", session: "a" });
    const result = await argent.callTool("list-devices");
    await argent.callTool("list-devices", {}, { session: "b" });

    expect(result.data).toEqual({ devices: [] });
    expect(sent(server.calls)).toEqual([
      ["/tools/list-devices", "Bearer t", "a"],
      ["/tools/list-devices", "Bearer t", "b"],
    ]);
  });

  it("calls the tool-server of the home it is given, also when ARGENT_TOOLS_URL is set", async () => {
    await useRealToolsClient();
    const server = await fakeToolServer();
    const home = mkdtempSync(join(tmpdir(), "argent-client-home-"));
    homes.push(home);
    const link = { url: server.url, host: "127.0.0.1", port: server.port, createdAt: "" };
    writeFileSync(join(home, "link.json"), JSON.stringify({ ...link, token: "home-token" }));
    vi.stubEnv("ARGENT_TOOLS_URL", "http://127.0.0.1:9");
    vi.stubEnv("ARGENT_AUTH_TOKEN", "env-token");

    await createArgentClient({ homeDir: home }).callTool("list-devices");

    expect(sent(server.calls)).toEqual([["/tools/list-devices", "Bearer home-token", undefined]]);
  });

  it("stops the tool-server and reads the device usage of the home it is given", async () => {
    killToolServer.mockResolvedValue(true);
    fetchDeviceUsage.mockResolvedValue([]);

    await createArgentClient({ homeDir: "argent-home" }).stopServer();
    await getDeviceUsage({ homeDir: "argent-home" });

    const home = resolve("argent-home");
    expect(killToolServer).toHaveBeenCalledWith(
      expect.stringMatching(/tool-server\.cjs$/),
      undefined,
      home
    );
    expect(fetchDeviceUsage).toHaveBeenCalledWith(home);
  });

  it("refuses to stop the tool-server of a home other users can write", async () => {
    const home = mkdtempSync(join(tmpdir(), "argent-client-home-"));
    homes.push(home);
    chmodSync(home, 0o777);

    await expect(createArgentClient({ homeDir: home }).stopServer()).rejects.toThrow(
      `The Argent home ${home} is writable by other users.`
    );
    expect(killToolServer).not.toHaveBeenCalled();
  });
});

describe("getDeviceUsage", () => {
  it("returns the usage the tool-servers report and passes on a failure to read one", async () => {
    const usage = [{ id: "U1", lastUsedAt: 5, busy: true }];
    fetchDeviceUsage.mockResolvedValueOnce(usage).mockRejectedValueOnce(new Error("unknown"));

    expect(await getDeviceUsage()).toEqual(usage);
    await expect(getDeviceUsage()).rejects.toThrow("unknown");
  });
});

describe("listFlags", () => {
  it("reports every registry flag with its effective state", () => {
    expect(listFlags()).toEqual([
      { name: "on-flag", description: "a", enabled: true },
      { name: "off-flag", description: "b", enabled: false },
    ]);
  });
});
