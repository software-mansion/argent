import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

// A client with Argent Cloud Android credentials gets a tool-server of its own
// for them, joined by every client with the same two variables and by no one
// else. The shared tool-server never sees them, and no state file holds them.
let launcher: typeof import("../src/launcher.js");
let configurationCore: typeof import("@argent/configuration-core");
let TEST_HOME: string;
let CLOUD_DIR: string;
let restoreHome: () => void;

const FIXTURE_BUNDLE = resolve(__dirname, "fixtures/fake-tool-server.cjs");
/** A staged install, so the launcher's version gate reads a package.json above it. */
let FAKE_BUNDLE: string;
let PKG_DIR: string;
const stageDiskVersion = (version: string) =>
  writeFileSync(join(PKG_DIR, "package.json"), JSON.stringify({ name: "fake-argent", version }));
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
  // The instance the launcher reads, after the module reset.
  configurationCore = await import("@argent/configuration-core");
  expect(launcher.STATE_PATHS.STATE_DIR.startsWith(TEST_HOME)).toBe(true);
  PKG_DIR = join(TEST_HOME, "pkg");
  mkdirSync(join(PKG_DIR, "dist"), { recursive: true });
  FAKE_BUNDLE = join(PKG_DIR, "dist", "tool-server.cjs");
  copyFileSync(FIXTURE_BUNDLE, FAKE_BUNDLE);
});

afterAll(() => {
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.FAKE_TTL_MS = "60000";
  stageDiskVersion("1.0.0");
  // Lease markers live in the account's directory: keep them in the sandbox.
  const markersRoot = join(TEST_HOME, "markers");
  mkdirSync(markersRoot, { recursive: true, mode: 0o700 });
  configurationCore.__setCloudAndroidMarkersDirForTesting(
    join(markersRoot, ".argent", "cloud-android-leases")
  );
  CLOUD_DIR = join(TEST_HOME, "cloud-env");
  mkdirSync(CLOUD_DIR, { recursive: true });
  process.env.FAKE_CLOUD_DIR = CLOUD_DIR;
});

afterEach(async () => {
  await launcher.killToolServerForInstallDir(PKG_DIR);
  configurationCore.__setCloudAndroidMarkersDirForTesting(null);
  rmSync(join(TEST_HOME, "markers"), { recursive: true, force: true });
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
  it("keeps named logins separate and resolves the legacy session alias to the same server", async () => {
    const a = await launcher.ensureToolsServer(paths(), { ARGENT_CLOUD_SESSION: "team" });
    const alias = await launcher.ensureToolsServer(paths(), { SIM_REMOTE_SESSION: "team" });
    const b = await launcher.ensureToolsServer(paths(), { ARGENT_CLOUD_SESSION: "other" });
    expect(a.url).toBe(alias.url);
    expect(a.url).not.toBe(b.url);
    expect(launcher.clientCloudProfile({ ARGENT_CLOUD_API_KEY: "incomplete" })).not.toBe(
      launcher.clientCloudProfile({})
    );
  }, 30_000);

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

  it("is reached by a client whose URL is spelled another way", { timeout: 30_000 }, async () => {
    const plain = await launcher.ensureToolsServer(paths(), invited);
    const slash = await launcher.ensureToolsServer(paths(), {
      ...invited,
      ARGENT_CLOUD_URL: `${invited.ARGENT_CLOUD_URL}/`,
    });

    expect(slash).toEqual(plain);
  });

  it("is stopped only by a stop that names it", { timeout: 30_000 }, async () => {
    const shared = await launcher.ensureToolsServer(paths(), {});
    const cloud = await launcher.ensureToolsServer(paths(), invited);
    const pidOf = async (url: string) =>
      (await launcher.readAllToolsServerStates()).find(({ state }) => state.port === portOf(url))!
        .state.pid;
    const sharedPid = await pidOf(shared.url);
    const cloudPid = await pidOf(cloud.url);

    // `argent server start --force` and the Node client's stopServer() stop the shared one only.
    expect(await launcher.killToolServer(FAKE_BUNDLE)).toBe(true);
    expect(launcher.isToolsServerProcessAlive(sharedPid)).toBe(false);
    expect(launcher.isToolsServerProcessAlive(cloudPid)).toBe(true);
    expect(await launcher.otherToolServersOfBundle(FAKE_BUNDLE, undefined)).toHaveLength(1);

    expect(await launcher.killToolServer(FAKE_BUNDLE, launcher.clientCloudProfile(invited))).toBe(
      true
    );
    expect(launcher.isToolsServerProcessAlive(cloudPid)).toBe(false);
    expect(await launcher.readAllToolsServerStates()).toEqual([]);
  });

  it(
    "is stopped with every other server when the install is replaced",
    { timeout: 30_000 },
    async () => {
      await launcher.ensureToolsServer(paths(), {});
      await launcher.ensureToolsServer(paths(), invited);

      expect(await launcher.killToolServerForInstallDir(PKG_DIR)).toBe(2);
      expect(await launcher.readAllToolsServerStates()).toEqual([]);
    }
  );

  it(
    "keeps serving its billed emulator after the package changed on disk",
    { timeout: 30_000 },
    async () => {
      const { cloudAndroidMarkerFile, prepareCloudAndroidMarkersDir } = configurationCore;
      const first = await launcher.ensureToolsServer(paths(), invited);
      const { pid } = (await launcher.readAllToolsServerStates()).find(
        ({ state }) => state.port === portOf(first.url)
      )!.state;
      prepareCloudAndroidMarkersDir();
      const marker = cloudAndroidMarkerFile("127.0.0.1:10005");
      writeFileSync(marker, JSON.stringify({ serial: "127.0.0.1:10005", pid, lease: "lease-1" }));

      stageDiskVersion("1.0.1");
      expect(await launcher.ensureToolsServer(paths(), invited)).toEqual(first);

      // Once the lease is gone, the next client gets the new version.
      rmSync(marker);
      const next = await launcher.ensureToolsServer(paths(), invited);
      expect(next.url).not.toBe(first.url);
    }
  );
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
