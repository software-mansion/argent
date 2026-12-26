import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  killToolServer,
  readToolsServerState,
  spawnToolsServer,
  writeToolsServerState,
  type ToolsServerPaths,
} from "../src/launcher.js";
import { createToolsClient } from "../src/tools-client.js";

const PATHS: ToolsServerPaths = {
  bundlePath: resolve(__dirname, "fixtures/fake-tool-server.cjs"),
  simulatorServerDir: "/unused/sim",
  nativeDevtoolsDir: "/unused/dylibs",
};

let home: string;

const stopServer = () => killToolServer(PATHS.bundlePath, undefined, home);
const trackedServer = () => readToolsServerState(PATHS.bundlePath, undefined, home);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "argent-stopped-server-test-"));
  // Ends a server that a failed test leaves running.
  vi.stubEnv("FAKE_TTL_MS", "60000");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await stopServer();
  rmSync(home, { recursive: true, force: true });
});

describe("a client whose tool-server stopped", () => {
  it("starts a new one for the calls that follow", { timeout: 30_000 }, async () => {
    const client = createToolsClient({ paths: PATHS, homeDir: home });
    const first = await client.callTool("list-devices", {});
    expect(await stopServer()).toBe(true);

    const calls = await Promise.all([1, 2, 3].map(() => client.callTool("list-devices", {})));

    const { pid, port } = (await trackedServer())!;
    expect(first.data).not.toEqual({ pid });
    expect(calls.map((call) => call.data)).toEqual([{ pid }, { pid }, { pid }]);
    expect((await client.baseUrl()).url).toBe(`http://127.0.0.1:${port}`);
  });

  it("uses the one that took its port with a new token", { timeout: 30_000 }, async () => {
    vi.stubEnv("FAKE_REQUIRE_TOKEN", "1");
    const client = createToolsClient({ paths: PATHS, homeDir: home });
    await client.callTool("list-devices", {});
    const { port } = (await trackedServer())!;
    await stopServer();
    const { pid } = await spawnToolsServer(PATHS, port, { token: "new-token", homeDir: home });
    await writeToolsServerState(
      { port, pid, startedAt: "", bundlePath: PATHS.bundlePath, token: "new-token" },
      home
    );

    const { data } = await client.callTool("list-devices", {});

    expect(data).toEqual({ pid });
  });

  it("keeps a tool-server that answers with a server error", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 500 }));
    const client = createToolsClient({ paths: PATHS, homeDir: home, fetchImpl });

    await expect(client.fetchTools()).rejects.toThrow("GET /tools failed: 500");

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it.each([
    ["is unreachable", async () => Promise.reject(new TypeError("fetch failed")), "fetch failed"],
    [
      "refuses the token",
      async () => new Response("{}", { status: 401 }),
      "GET /tools failed: 401",
    ],
  ])("asks a linked tool-server that %s once and starts none", async (_, answer, message) => {
    const link = { url: "http://127.0.0.1:1", host: "127.0.0.1", port: 1, createdAt: "" };
    writeFileSync(join(home, "link.json"), JSON.stringify(link));
    const fetchImpl = vi.fn(answer);
    const client = createToolsClient({ paths: PATHS, homeDir: home, fetchImpl });

    await expect(client.fetchTools()).rejects.toThrow(message);

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(await trackedServer()).toBeNull();
  });

  it("asks the tool-server of a baseUrl override once, as its caller retries", async () => {
    const baseUrl = async () => ({ url: "http://127.0.0.1:1", token: "", remote: false });
    const fetchImpl = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));

    await expect(createToolsClient({ baseUrl, fetchImpl }).fetchTools()).rejects.toThrow();

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not look for a new one when the caller aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("gave up");
    const fetchImpl = vi.fn(async () => {
      controller.abort(reason);
      throw reason;
    });
    const client = createToolsClient({ paths: PATHS, homeDir: home, fetchImpl });

    await expect(client.fetchTools({ signal: controller.signal })).rejects.toBe(reason);

    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
