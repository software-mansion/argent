import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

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

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise((r) => server.close(r))));
});

interface ToolRequest {
  tool: string;
  args: Record<string, unknown>;
  headers: IncomingHttpHeaders;
}

type ToolAnswer = { status: number; body: unknown };

/** A tool-server that lists `tools` and answers each call with `answer`. */
async function fakeToolServer(
  tools: string[],
  answer: (request: ToolRequest) => ToolAnswer
): Promise<{ url: string; requests: ToolRequest[] }> {
  const requests: ToolRequest[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const tool = req.url?.startsWith("/tools/") ? req.url.slice("/tools/".length) : "";
      const request = { tool, args: body ? JSON.parse(body) : {}, headers: req.headers };
      requests.push(request);
      const { status, body: reply } = tool
        ? answer(request)
        : {
            status: 200,
            body: { tools: tools.map((name) => ({ name, description: "", inputSchema: {} })) },
          };
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

async function useRealToolsClient(): Promise<void> {
  const actual =
    await vi.importActual<typeof import("@argent/tools-client")>("@argent/tools-client");
  createToolsClient.mockImplementation(actual.createToolsClient);
  materializeArtifacts.mockImplementation(async (data: unknown) => ({ result: data, images: [] }));
}

/** Claims held until release, one session per device, as claim-device and release-device keep them. */
function claimsByDevice(): (request: ToolRequest) => ToolAnswer {
  const holders = new Map<string, string>();
  return ({ tool, args, headers }) => {
    const session = String(headers["x-argent-session"]);
    const udid = String(args.udid);
    if (tool === "release-device") {
      const released = holders.get(udid) === session && holders.delete(udid);
      return { status: 200, body: { data: { released: released ? [udid] : [] } } };
    }
    const holder = holders.get(udid);
    if (holder !== undefined && holder !== session) {
      return { status: 409, body: { error: `held by ${holder}`, error_code: "DEVICE_IN_USE" } };
    }
    holders.set(udid, session);
    return { status: 200, body: { data: { claimed: udid, hold: true } } };
  };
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
      undefined,
      undefined
    );
    await argent.listTools();
    expect(fetchTools).toHaveBeenCalledOnce();

    killToolServer.mockResolvedValue(false);
    expect(await argent.stopServer()).toBe(false);
  });
});

describe("createArgentClient options", () => {
  it("calls the tool-server, token, and session it is given in place of the environment", async () => {
    await useRealToolsClient();
    const server = await fakeToolServer(["list-devices"], () => ({
      status: 200,
      body: { data: { devices: [] } },
    }));
    vi.stubEnv("ARGENT_TOOLS_URL", "http://127.0.0.1:9");
    vi.stubEnv("ARGENT_AUTH_TOKEN", "env-token");
    vi.stubEnv("ARGENT_SESSION", "env-session");

    const argent = createArgentClient({ toolsUrl: `${server.url}/`, authToken: "t", session: "s" });
    const result = await argent.callTool("list-devices");

    expect(result.data).toEqual({ devices: [] });
    expect(server.requests.map((r) => [r.tool, r.headers.authorization])).toEqual([
      ["", "Bearer t"],
      ["list-devices", "Bearer t"],
    ]);
    expect(server.requests[1]!.headers["x-argent-session"]).toBe("s");
  });

  it("claims and releases a device for each session of its calls apart", async () => {
    await useRealToolsClient();
    const server = await fakeToolServer(["claim-device", "release-device"], claimsByDevice());
    const argent = createArgentClient({ toolsUrl: server.url, session: "a" });
    const claimAs = (session?: string) =>
      argent.callTool("claim-device", { udid: "U1", hold: true }, { session });

    await claimAs();
    const refused = await claimAs("b").catch((e: unknown) => e);
    const notHeld = await argent.callTool("release-device", { udid: "U1" }, { session: "b" });
    const released = await argent.callTool("release-device", { udid: "U1" });
    const claimed = await claimAs("b");

    expect(refused).toBeInstanceOf(ArgentToolError);
    expect(refused).toMatchObject({ code: "DEVICE_IN_USE", message: "held by a" });
    expect(notHeld.data).toEqual({ released: [] });
    expect(released.data).toEqual({ released: ["U1"] });
    expect(claimed.data).toEqual({ claimed: "U1", hold: true });
  });

  it("stops the tool-server and reads the device usage of the home it is given", async () => {
    killToolServer.mockResolvedValue(true);
    fetchDeviceUsage.mockResolvedValue([]);

    await createArgentClient({ homeDir: "/host/argent-home" }).stopServer();
    await getDeviceUsage({ homeDir: "/host/argent-home" });

    expect(killToolServer).toHaveBeenCalledWith(
      expect.stringMatching(/tool-server\.cjs$/),
      undefined,
      "/host/argent-home"
    );
    expect(fetchDeviceUsage).toHaveBeenCalledWith("/host/argent-home");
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
