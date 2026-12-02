import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const client = vi.hoisted(() => ({
  readToolsServerState: vi.fn(),
  readAllToolsServerStates: vi.fn(async () => []),
  killToolServer: vi.fn(async () => true),
  isToolsServerProcessAlive: vi.fn(() => true),
  isToolsServerHealthy: vi.fn(async () => true),
  spawnToolsServer: vi.fn(async () => ({ port: 51234, pid: 777 })),
  writeToolsServerState: vi.fn(async () => {}),
  writeToolsServerStateSync: vi.fn(),
  otherToolServersOfBundle: vi.fn(async () => [] as unknown[]),
}));

vi.mock("@argent/tools-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@argent/tools-client")>()),
  ...client,
}));

const childProcess = vi.hoisted(() => ({ spawn: vi.fn(() => ({ on: vi.fn() })) }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  ...childProcess,
}));

// LOG_FILE reads the Argent home at import, so HOME is set first.
let server: typeof import("../src/server.js").server;
let home: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "argent-server-cmd-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  ({ server } = await import("../src/server.js"));
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  client.readToolsServerState.mockResolvedValue({
    port: 3001,
    pid: 4242,
    startedAt: "2026-01-01T00:00:00.000Z",
    bundlePath: "/bundle/tool-server.cjs",
    host: "127.0.0.1",
  });
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`process.exit:${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const output = () => (logSpy.mock.calls as unknown[][]).map((c) => c.join(" ")).join("\n");
const errors = () => (errSpy.mock.calls as unknown[][]).map((c) => c.join(" ")).join("\n");

function expectNoAction(): void {
  expect(client.killToolServer).not.toHaveBeenCalled();
  expect(client.readToolsServerState).not.toHaveBeenCalled();
  expect(output()).not.toContain("No log file at");
}

describe("argent server status / stop / logs", () => {
  it.each([
    [["stop", "--help"], "Usage: argent server stop"],
    [["stop", "-h"], "Usage: argent server stop"],
    [["stop", "--anything", "--help"], "Usage: argent server stop"],
    [["status", "--help"], "Usage: argent server status [--json]"],
    [["status", "--json", "-h"], "Usage: argent server status [--json]"],
    [["logs", "--help"], "Usage: argent server logs [-f]"],
    [["logs", "-f", "--help"], "Usage: argent server logs [-f]"],
  ])("prints the help for %j without acting", async (argv, usage) => {
    await server(argv);

    expect(output()).toContain(usage);
    expect(output()).toContain("--help, -h");
    expectNoAction();
  });

  it.each([
    [["stop", "--anything"], "Unknown flag: --anything"],
    [["stop", "now"], 'Unexpected argument "now"'],
    [["stop", "--json"], "Unknown flag: --json"],
    [["stop", "-f"], "Unknown flag: -f"],
    [["status", "--bogus"], "Unknown flag: --bogus"],
    [["status", "-f"], "Unknown flag: -f"],
    [["logs", "--json"], "Unknown flag: --json"],
  ])("rejects %j with exit 2 without acting", async (argv, message) => {
    await expect(server(argv)).rejects.toThrow("process.exit:2");

    expect(errors()).toContain(`Error: ${message}`);
    expect(output()).toContain(`Usage: argent server ${argv[0]}`);
    expectNoAction();
  });

  it.each([[[]], [["--help"]], [["-h"]]])("prints the server usage for %j", async (argv) => {
    await server(argv);

    expect(output()).toContain("argent server stop              Terminate the running tool-server");
    expect(output()).toContain("Run `argent server <subcommand> --help` for its flags.");
    expectNoAction();
  });

  it("rejects an unknown subcommand with exit 2", async () => {
    await expect(server(["restart"])).rejects.toThrow("process.exit:2");

    expect(errors()).toContain("Error: Unknown subcommand: server restart");
    expect(output()).toContain("Run `argent server <subcommand> --help` for its flags.");
    expectNoAction();
  });

  it("stops the tool-server", async () => {
    await server(["stop"]);

    expect(client.killToolServer).toHaveBeenCalledTimes(1);
    expect(output()).toContain("tool-server stopped (pid 4242).");
  });

  it("reports the status as JSON", async () => {
    await server(["status", "--json"]);

    expect(JSON.parse(output())).toMatchObject({ running: true, pid: 4242, port: 3001 });
  });

  it("reports the status as text without --json", async () => {
    await server(["status"]);

    expect(output()).toContain("  pid:        4242");
  });

  it("reports a missing log", async () => {
    await server(["logs"]);

    expect(output()).toBe(`No log file at ${path.join(home, ".argent", "tool-server.log")}`);
  });

  it("prints the log once without -f", async () => {
    const logFile = path.join(home, ".argent", "tool-server.log");
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, "line\n");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await server(["logs"]);
    } finally {
      fs.rmSync(logFile);
    }

    expect(write).toHaveBeenCalledWith("line\n");
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it.each(["-f", "--follow"])("follows the log with %s", async (flag) => {
    const logFile = path.join(home, ".argent", "tool-server.log");
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, "line\n");
    try {
      await server(["logs", flag]);
    } finally {
      fs.rmSync(logFile);
    }

    expect(childProcess.spawn).toHaveBeenCalledWith("tail", ["-f", logFile], { stdio: "inherit" });
  });
});

describe("argent server start --json", () => {
  const paths = {
    bundlePath: "/bundle/tool-server.cjs",
    simulatorServerDir: "/bin",
    nativeDevtoolsDir: "/bin",
  };
  const BANNER = "Tools server listening on http://127.0.0.1:51234";

  function fakeChild(): EventEmitter & { pid: number; stdout: PassThrough; kill: () => void } {
    return Object.assign(new EventEmitter(), { pid: 777, stdout: new PassThrough(), kill() {} });
  }

  beforeEach(() => {
    client.readToolsServerState.mockResolvedValue(null);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("prints one JSON line with url, port, pid and token for --detach", async () => {
    await server(["start", "--detach", "--port", "0", "--json"], { paths });

    const ready = JSON.parse(output());
    expect(ready).toMatchObject({ url: "http://127.0.0.1:51234", port: 51234, pid: 777 });
    expect(ready.token).toMatch(/^[0-9a-f]+$/);
  });

  it.each([
    ["0.0.0.0", "http://127.0.0.1:51234"],
    ["::", "http://[::1]:51234"],
  ])("gives a loopback url for the wildcard host %s", async (host, url) => {
    await server(["start", "--detach", "--json", "--host", host], { paths });

    expect(JSON.parse(output()).url).toBe(url);
  });

  it("leaves the token out with --no-auth", async () => {
    await server(["start", "--detach", "--json", "--no-auth"], { paths });

    expect(JSON.parse(output())).toEqual({ url: "http://127.0.0.1:51234", port: 51234, pid: 777 });
  });

  it("prints the ready line in the foreground once the server is listening", async () => {
    const child = fakeChild();
    childProcess.spawn.mockReturnValueOnce(child as never);
    void server(["start", "--json", "--port", "51234"], { paths });
    await vi.waitFor(() => expect(childProcess.spawn).toHaveBeenCalled());

    expect(output()).toBe("");
    child.stdout.write(`${BANNER}\n`);

    await vi.waitFor(() =>
      expect(JSON.parse(output())).toMatchObject({ url: "http://127.0.0.1:51234", pid: 777 })
    );
    expect(process.stderr.write).toHaveBeenCalledWith(`${BANNER}\n`);

    vi.mocked(process.exit).mockImplementation((() => {}) as never);
    child.emit("exit", 0, null);
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it("exits 1 when the foreground server exits before it is listening", async () => {
    const exits: unknown[] = [];
    vi.mocked(process.exit).mockImplementation(((code?: number) => {
      exits.push(code);
    }) as never);
    const child = fakeChild();
    childProcess.spawn.mockReturnValueOnce(child as never);
    void server(["start", "--json"], { paths });
    await vi.waitFor(() => expect(childProcess.spawn).toHaveBeenCalled());

    child.emit("exit", 0, null);

    expect(exits).toEqual([1]);
    expect(output()).toBe("");
    expect(errors()).toContain("exited before it was listening");
  });
});

// A client with Argent Cloud Android credentials gets a tool-server of its own.
// `stop` and `status` reach the one their environment names, and point at the rest.
describe("server stop and status with another client's server", () => {
  const paths = {
    bundlePath: "/bundle/tool-server.cjs",
    simulatorServerDir: "/sim",
    nativeDevtoolsDir: "/dylibs",
  };
  const invited = { ARGENT_CLOUD_URL: "https://cloud.example.test", ARGENT_CLOUD_API_KEY: "k" };
  let savedCloud: Record<string, string | undefined>;
  beforeEach(() => {
    savedCloud = { url: process.env.ARGENT_CLOUD_URL, key: process.env.ARGENT_CLOUD_API_KEY };
  });
  afterEach(() => {
    for (const [name, value] of [
      ["ARGENT_CLOUD_URL", savedCloud.url],
      ["ARGENT_CLOUD_API_KEY", savedCloud.key],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("stops the server of a client with the same credentials", async () => {
    Object.assign(process.env, invited);
    const { clientCloudProfile } = await import("@argent/tools-client");
    const profile = clientCloudProfile(invited);

    await server(["stop"], { paths });

    expect(client.readToolsServerState).toHaveBeenCalledWith(paths.bundlePath, profile);
    expect(client.killToolServer).toHaveBeenCalledWith(paths.bundlePath, profile);
    expect(output()).toContain("tool-server stopped (pid 4242)");
  });

  it("names the other servers when this environment's is not running", async () => {
    delete process.env.ARGENT_CLOUD_URL;
    delete process.env.ARGENT_CLOUD_API_KEY;
    client.readToolsServerState.mockResolvedValue(null);
    client.otherToolServersOfBundle.mockResolvedValue([
      { port: 4100, pid: 5151, host: "127.0.0.1", bundlePath: paths.bundlePath },
    ]);

    await server(["stop"], { paths });
    await server(["status"], { paths });

    expect(client.killToolServer).not.toHaveBeenCalled();
    expect(output()).toContain("tool-server(s) for clients with another environment: pid 5151");
    expect(output()).not.toMatch(/cloud/i);
  });

  it("replaces only the shared server with start --force", async () => {
    client.otherToolServersOfBundle.mockResolvedValue([]);
    await server(["start", "--force", "--detach"], { paths }).catch(() => {});

    for (const call of client.killToolServer.mock.calls as unknown[][]) {
      expect(call[1]).toBeUndefined();
    }
  });

  it("says that start does not pass the credentials on", async () => {
    Object.assign(process.env, invited);
    await server(["start", "--detach"], { paths }).catch(() => {});

    expect(errors()).toContain("are not passed to this server");
  });
});
