import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { redirectHomeTo } from "./helpers/home-redirect.js";

let TEST_HOME: string;
let RELOCATED: string;
let restoreHome: () => void;

async function importFresh() {
  vi.resetModules();
  return {
    launcher: await import("../src/launcher.js"),
    link: await import("../src/link-config.js"),
  };
}

beforeAll(() => {
  TEST_HOME = mkdtempSync(join(tmpdir(), "argent-home-test-"));
  RELOCATED = join(TEST_HOME, "relocated");
  restoreHome = redirectHomeTo(TEST_HOME);
});

afterAll(() => {
  vi.unstubAllEnvs();
  restoreHome();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

const BUNDLE = "/some/path/tool-server.cjs";
const state = {
  port: 49502,
  pid: 12345,
  startedAt: "2026-05-11T17:00:00.000Z",
  bundlePath: BUNDLE,
  host: "127.0.0.1",
};

describe("ARGENT_HOME_DIR", () => {
  it("keeps the server records, lock, log and link apart from ~/.argent", async () => {
    vi.stubEnv("ARGENT_HOME_DIR", "");
    const defaultHome = await importFresh();
    await defaultHome.launcher.writeToolsServerState(state);
    await defaultHome.link.writeLinkConfig({
      url: "http://10.0.0.5:3001",
      host: "10.0.0.5",
      port: 3001,
      createdAt: state.startedAt,
    });

    vi.stubEnv("ARGENT_HOME_DIR", RELOCATED);
    const relocated = await importFresh();

    expect(relocated.launcher.STATE_PATHS).toEqual({
      STATE_DIR: RELOCATED,
      STATE_FILE: join(RELOCATED, "tool-server.json"),
      LOG_FILE: join(RELOCATED, "tool-server.log"),
      LOCK_FILE: join(RELOCATED, "tool-server.lock"),
    });
    expect(await relocated.launcher.readToolsServerState(BUNDLE)).toBeNull();
    expect(await relocated.launcher.readAllToolsServerStates()).toEqual([]);
    expect(await relocated.link.readLinkConfig()).toBeNull();
    expect(await defaultHome.launcher.readToolsServerState(BUNDLE)).toEqual(state);
  });

  it(
    "starts and stops the tool-server of a home passed in, leaving the default home's",
    { timeout: 30_000 },
    async () => {
      vi.stubEnv("ARGENT_HOME_DIR", "");
      vi.stubEnv("FAKE_TTL_MS", "60000");
      const { launcher } = await importFresh();
      const other = join(TEST_HOME, "other-home");
      const paths = {
        bundlePath: resolve(__dirname, "fixtures/fake-tool-server.cjs"),
        simulatorServerDir: "/unused/sim",
        nativeDevtoolsDir: "/unused/dylibs",
      };
      await launcher.writeToolsServerState({ ...state, bundlePath: paths.bundlePath });

      const handle = await launcher.ensureToolsServer(paths, process.env, other);
      const started = await launcher.readToolsServerState(paths.bundlePath, undefined, other);

      expect(handle.url).toBe(launcher.formatToolsServerUrl("127.0.0.1", started!.port));
      expect(existsSync(join(other, "tool-server.log"))).toBe(true);
      expect(await launcher.killToolServer(paths.bundlePath, undefined, other)).toBe(true);
      expect(launcher.isToolsServerProcessAlive(started!.pid)).toBe(false);
      expect(await launcher.readToolsServerState(paths.bundlePath, undefined, other)).toBeNull();
      expect(await launcher.readToolsServerState(paths.bundlePath)).toEqual({
        ...state,
        bundlePath: paths.bundlePath,
      });
    }
  );
});
