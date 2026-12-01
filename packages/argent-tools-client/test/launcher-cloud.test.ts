import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

// A client with Argent Cloud Android credentials gets a tool-server of its own
// for them, joined by every client with the same two variables and by no one
// else. The shared tool-server never sees them, and no state file holds them.
let launcher: typeof import("../src/launcher.js");
let TEST_HOME: string;
let CLOUD_DIR: string;
let restoreHome: () => void;

const FAKE_BUNDLE = resolve(__dirname, "fixtures/fake-tool-server.cjs");
const paths = (): import("../src/launcher.js").ToolsServerPaths => ({
  bundlePath: FAKE_BUNDLE,
  simulatorServerDir: "/unused/sim",
  nativeDevtoolsDir: "/unused/dylibs",
});
const invited = { ARGENT_CLOUD_URL: "https://cloud.example.test", ARGENT_CLOUD_API_KEY: "key-a" };

beforeAll(async () => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-cloud-launch-"));
  restoreHome = redirectHomeTo(TEST_HOME);
  vi.resetModules();
  launcher = await import("../src/launcher.js");
  expect(launcher.STATE_PATHS.STATE_DIR.startsWith(TEST_HOME)).toBe(true);
});

afterAll(() => {
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.FAKE_TTL_MS = "60000";
  CLOUD_DIR = join(TEST_HOME, "cloud-env");
  mkdirSync(CLOUD_DIR, { recursive: true });
  process.env.FAKE_CLOUD_DIR = CLOUD_DIR;
});

afterEach(async () => {
  await launcher.killToolServer(FAKE_BUNDLE);
  delete process.env.FAKE_TTL_MS;
  delete process.env.FAKE_CLOUD_DIR;
  rmSync(launcher.STATE_PATHS.STATE_DIR, { recursive: true, force: true });
});

const portOf = (url: string) => Number(new URL(url).port);
async function serverEnv(url: string) {
  const states = await launcher.readAllToolsServerStates();
  const pid = states.find(({ state }) => state.port === portOf(url))!.state.pid;
  return JSON.parse(readFileSync(join(CLOUD_DIR, `${pid}.json`), "utf8"));
}

describe("ensureToolsServer with Argent Cloud Android credentials", () => {
  it(
    "starts a server of their own and keeps them from the shared one",
    { timeout: 30_000 },
    async () => {
      const shared = await launcher.ensureToolsServer(paths(), {});
      const cloud = await launcher.ensureToolsServer(paths(), invited);

      expect(cloud.url).not.toBe(shared.url);
      expect(cloud.token).not.toBe(shared.token);
      expect(cloud.token).not.toBe("");
      expect(await serverEnv(shared.url)).toEqual({ url: null, key: null });
      expect(await serverEnv(cloud.url)).toEqual({ url: invited.ARGENT_CLOUD_URL, key: "key-a" });
    }
  );

  it(
    "is joined by a client with the same credentials, and only by it",
    { timeout: 30_000 },
    async () => {
      const first = await launcher.ensureToolsServer(paths(), invited);

      expect(await launcher.ensureToolsServer(paths(), { ...invited })).toEqual(first);
      const other = await launcher.ensureToolsServer(paths(), {
        ...invited,
        ARGENT_CLOUD_API_KEY: "key-b",
      });
      expect(other.url).not.toBe(first.url);
      expect((await launcher.ensureToolsServer(paths(), {})).url).not.toBe(first.url);
    }
  );

  it("writes no credential to any state file", { timeout: 30_000 }, async () => {
    await launcher.ensureToolsServer(paths(), invited);

    const records = readdirSync(launcher.STATE_PATHS.STATE_DIR).filter((n) => n.endsWith(".json"));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatch(/^tool-server-[0-9a-f]{12}-cloud-[0-9a-f]{12}\.json$/);
    const raw = readFileSync(join(launcher.STATE_PATHS.STATE_DIR, records[0]!), "utf8");
    expect(raw).not.toContain("key-a");
    expect(raw).not.toContain("cloud.example.test");
  });

  it("is stopped with the install's server and swept once dead", { timeout: 30_000 }, async () => {
    await launcher.ensureToolsServer(paths(), {});
    await launcher.ensureToolsServer(paths(), invited);
    const pids = (await launcher.readAllToolsServerStates()).map(({ state }) => state.pid);
    expect(pids).toHaveLength(2);

    expect(await launcher.killToolServer(FAKE_BUNDLE)).toBe(true);

    for (const pid of pids) expect(launcher.isToolsServerProcessAlive(pid)).toBe(false);
    expect(await launcher.readAllToolsServerStates()).toEqual([]);
  });
});

describe("cloudProfileId", () => {
  it("names a credential without revealing it", () => {
    const a = launcher.cloudProfileId({ url: invited.ARGENT_CLOUD_URL, apiKey: "key-a" });

    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(launcher.cloudProfileId({ url: invited.ARGENT_CLOUD_URL, apiKey: "key-a" })).toBe(a);
    expect(launcher.cloudProfileId({ url: invited.ARGENT_CLOUD_URL, apiKey: "key-b" })).not.toBe(a);
    expect(
      launcher.cloudCredential({ ARGENT_CLOUD_URL: " ", ARGENT_CLOUD_API_KEY: "k" })
    ).toBeNull();
  });
});
